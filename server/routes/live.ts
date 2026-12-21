import { Hono, type MiddlewareHandler } from "hono";
import { promisify } from "node:util";
import { constants, createGzip, gzip } from "node:zlib";
import {
  decodeLiveBatch,
  type LiveBatchItemResponse,
  type LiveQueryRequest,
} from "../../src/query/liveProtocol";
import { allows, type Principal } from "../access";
import type { AppBindings, AppDeps } from "../app";
import { admitsEmail, sessionCookieName } from "../auth";
import { createBigQueryApi } from "../bigquery/client";
import { createBigQueryRateLimiter } from "../bigquery/rateLimit";
import { bigqueryBackend } from "../bigquery/service";
import type { EditAccessDeps } from "../bindings/editAccess";
import { createCredentials } from "../google/credentials";
import { createTokenMinter } from "../google/tokenCache";
import { snapshotBackend } from "../duckdb/service";
import { SHARE_TOKEN_HEADER } from "../links/store";
import { createQueryRequestLimiter, type QueryRequestLimiter } from "../live/requestLimit";
import { createLiveService, type LiveBackend, type LiveCaller } from "../live/service";
import { postgresBackend } from "../postgres/service";
import { parseAcceptEncoding } from "./assets";
import { createGuard } from "./guard";
import { CROSS_SITE, crossSite, googleConnectEnabled } from "./google";

const NOT_FOUND = { error: "Report not found" } as const;
const PREFIX = "/api/reports/:reportId/live/*";
const QUERY_RATE_LIMITED = {
  status: "error",
  error: "Too many queries right now. Please wait a moment and try again.",
  code: "rate_limited",
} as const;

/** Hono dispatches HEAD to GET handlers, so HEAD must share the poll rate limit while DELETE cancels stay open. */
const isLimitedMethod = (method: string) => method === "POST" || method === "GET" || method === "HEAD";

function decodeCookieValue(raw: string): string {
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function sessionCookieValue(header: string, cookieName: string): string | undefined {
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== cookieName) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) continue;
    return decodeCookieValue(raw);
  }
  return undefined;
}

export function queryCredentialOf(header: (name: string) => string | undefined, cookieName: string): string | undefined {
  const shareToken = header(SHARE_TOKEN_HEADER);
  if (shareToken !== undefined) {
    const trimmed = shareToken.trim();
    return trimmed ? `share:${trimmed}` : undefined;
  }
  const cookie = header("cookie");
  const session = cookie ? sessionCookieValue(cookie, cookieName) : undefined;
  return session ? `session:${session}` : undefined;
}

export function queryCooldownMiddleware(limiter: QueryRequestLimiter, cookieName: string) {
  return async (c: import("hono").Context<AppBindings>, next: import("hono").Next) => {
    if (!limiter.hasBlocked() || !isLimitedMethod(c.req.method)) return next();
    const credential = queryCredentialOf((name) => c.req.header(name), cookieName);
    const retryAfter = credential ? limiter.checkBlocked(credential) : null;
    if (retryAfter !== null) {
      c.header("cache-control", "no-store");
      c.header("retry-after", String(retryAfter));
      return c.json(QUERY_RATE_LIMITED, 429);
    }
    return next();
  };
}

export function callerKeyOf(principal: Principal): string {
  switch (principal.kind) {
    case "share-link":
      return `share:${principal.linkId}`;
    case "user":
      return `user:${principal.userId}`;
    case "implicit":
      return "implicit";
  }
}

const GZIP_MIN_BYTES = 16 * 1024;
const compressJson = promisify(gzip);

export function callerOf(principal: Principal, canEdit: boolean, reportId: string): LiveCaller {
  const isEditor = canEdit && principal.kind !== "share-link";
  const callerKey = callerKeyOf(principal);
  const identity = principal.kind === "user" ? { userId: principal.userId, email: principal.email } : {};
  if (isEditor) return { callerKey, isEditor, ...identity };
  // The implicit viewer has no identity of its own: share one bucket per report.
  const viewLinkKey = principal.kind === "implicit" ? `${callerKey}:${reportId}` : callerKey;
  return { callerKey, isEditor, viewLinkKey, ...identity };
}

/** Every chart and control query, for live and local sources alike. */
export function liveRoutes(
  deps: AppDeps,
  requestLimiter: QueryRequestLimiter = createQueryRequestLimiter(deps.queryRequestLimits, () => (deps.now ?? (() => new Date()))().getTime()),
  bodySizeLimit?: MiddlewareHandler,
): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  const { db, settings, log, googleConnect } = deps;
  const nowFn = deps.now ?? (() => new Date());

  const backends: LiveBackend[] = [];
  if (googleConnect && googleConnectEnabled(deps)) {
    const { api, cipher, tokenCache } = googleConnect;
    const credentials = createCredentials(db, cipher, nowFn, (owner) => tokenCache?.invalidate(owner));
    const minter = createTokenMinter({ credentials, api, cache: tokenCache, log });
    backends.push(bigqueryBackend({ db, bq: googleConnect.bigqueryApi ?? createBigQueryApi(), minter }));
  }
  if (deps.postgres) backends.push(postgresBackend({ db, cipher: deps.postgres.cipher, pools: deps.postgres.pools }));
  if (deps.snapshots) backends.push(snapshotBackend({ db, blobs: deps.blobs, engine: deps.snapshots, now: nowFn }));
  if (backends.length === 0) {
    app.all(PREFIX, (c) => c.json({ error: "Live data sources are not set up on this server" }, 404));
    return app;
  }

  const rateLimiter =
    googleConnect?.bigqueryRateLimiter ??
    createBigQueryRateLimiter(
      {
        ...(settings.bigqueryViewLinkPerMin !== undefined && { viewLinkPerMin: settings.bigqueryViewLinkPerMin }),
        ...(settings.bigqueryViewLinkPerHour !== undefined && { viewLinkPerHour: settings.bigqueryViewLinkPerHour }),
        ...(settings.bigqueryBindingPerMin !== undefined && { bindingPerMin: settings.bigqueryBindingPerMin }),
        ...(settings.bigqueryBindingPerHour !== undefined && { bindingPerHour: settings.bigqueryBindingPerHour }),
        ...(settings.bigqueryBindingMaxInFlight !== undefined && { bindingMaxInFlight: settings.bigqueryBindingMaxInFlight }),
        ...(settings.bigqueryViewLinkMaxInFlight != null && { viewLinkMaxInFlight: settings.bigqueryViewLinkMaxInFlight }),
      },
      () => nowFn().getTime(),
    );
  const admits = admitsEmail(settings);
  const editAccess: EditAccessDeps = { auth: settings.auth, ...(admits && { admits }), now: nowFn };
  const cookieName = sessionCookieName(settings.baseUrl);
  const service = createLiveService({
    db,
    backends,
    rateLimiter,
    log,
    now: nowFn,
    editAccess,
    ...(deps.liveCacheWrites && { liveCacheWrites: deps.liveCacheWrites }),
  });
  const guard = createGuard(deps);

  const limiterHandles = new WeakMap<object, { takeRelease: () => () => void; credential: string | undefined }>();

  app.use(PREFIX, async (c, next) => {
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Unauthorized" }, 401);
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
    if (principal.kind !== "implicit" && isLimitedMethod(c.req.method)) {
      const credential = queryCredentialOf((name) => c.req.header(name), cookieName);
      const acquired = requestLimiter.acquire(callerKeyOf(principal), credential);
      if (!acquired.ok) {
        c.header("cache-control", "no-store");
        c.header("retry-after", String(acquired.retryAfterSeconds));
        return c.json(QUERY_RATE_LIMITED, 429);
      }
      let ownedByStream = false;
      // Keyed by Hono Context because `bodyLimit` replaces `c.req.raw` downstream.
      limiterHandles.set(c, {
        credential,
        takeRelease: () => {
          ownedByStream = true;
          return acquired.release;
        },
      });
      try {
        return await next();
      } finally {
        limiterHandles.delete(c);
        if (!ownedByStream) acquired.release();
      }
    }
    return next();
  });
  if (bodySizeLimit) {
    app.use("/api/reports/:reportId/live/query", bodySizeLimit);
    app.use("/api/reports/:reportId/live/batch", bodySizeLimit);
  }

  app.post("/api/reports/:reportId/live/query", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const scope = await guard.reportDocument(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const body = await c.req.json<LiveQueryRequest>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ status: "error", error: "Expected JSON query spec.", code: "invalid_spec" }, 400);
    }
    const caller = callerOf(c.get("principal")!, allows(scope.access, "edit"), reportId);
    const result = await service.executeQuery(reportId, body, caller, c.req.raw.signal, {
      workspaceId: scope.workspaceId,
      json: scope.json,
    });
    if (result.retryAfterSeconds !== undefined) c.header("retry-after", String(result.retryAfterSeconds));
    const encodings = parseAcceptEncoding(c.req.header("accept-encoding"));
    const useGzip = encodings.includes("gzip") && encodings.indexOf("gzip") < encodings.indexOf("identity");
    if (useGzip) {
      const json = JSON.stringify(result.body);
      if (json.length >= GZIP_MIN_BYTES) {
        const compressed = await compressJson(json, { level: 1 });
        return c.body(new Uint8Array(compressed), result.status, {
          "content-type": "application/json; charset=UTF-8",
          "content-encoding": "gzip",
          vary: "accept-encoding",
        });
      }
    }
    return c.json(result.body, result.status);
  });

  app.post("/api/reports/:reportId/live/batch", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const scope = await guard.reportDocument(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const raw = await c.req.json<unknown>().catch(() => null);
    const decoded = decodeLiveBatch(raw);
    if (!decoded.ok) {
      return c.json({ status: "error", error: decoded.error, code: "invalid_spec" }, 400);
    }
    const items = decoded.items;

    const principal = c.get("principal")!;
    const limiterHandle = limiterHandles.get(c);
    if (principal.kind !== "implicit" && items.length > 1) {
      const charged = requestLimiter.consume(callerKeyOf(principal), items.length - 1, limiterHandle?.credential);
      if (!charged.ok) {
        c.header("retry-after", String(charged.retryAfterSeconds));
        return c.json(QUERY_RATE_LIMITED, 429);
      }
    }

    const caller = callerOf(principal, allows(scope.access, "edit"), reportId);
    const encodings = parseAcceptEncoding(c.req.header("accept-encoding"));
    const useGzip = encodings.includes("gzip") && encodings.indexOf("gzip") < encodings.indexOf("identity");
    const encoder = new TextEncoder();
    const ac = new AbortController();
    const onReqAbort = () => ac.abort();
    if (c.req.raw.signal.aborted) ac.abort();
    else c.req.raw.signal.addEventListener("abort", onReqAbort, { once: true });

    const releaseLimiter = limiterHandle?.takeRelease() ?? (() => undefined);
    // Sync-flush gzip per NDJSON line so large results stay small on the wire without proxies buffering fast items.
    const gz = useGzip ? createGzip({ level: 1, flush: constants.Z_SYNC_FLUSH }) : null;
    let closed = false;
    let batchDone = false;
    let streamDone = false;
    let released = false;
    const maybeRelease = () => {
      if (released || !batchDone || !streamDone) return;
      released = true;
      releaseLimiter();
    };
    const unflushedJobs = new Set<string>();
    const reclaimUnflushed = () => {
      for (const jobId of unflushedJobs) {
        void service.cancelJob(reportId, jobId, caller);
      }
      unflushedJobs.clear();
    };
    const abortStream = () => {
      closed = true;
      reclaimUnflushed();
      gz?.destroy();
      ac.abort();
      streamDone = true;
      maybeRelease();
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (gz) {
          gz.on("data", (chunk: Buffer) => {
            if (closed) return;
            try {
              controller.enqueue(new Uint8Array(chunk));
            } catch {
              abortStream();
            }
          });
          gz.on("end", () => {
            if (!closed) {
              closed = true;
              try {
                controller.close();
              } catch {
              }
            }
            streamDone = true;
            maybeRelease();
          });
          gz.on("error", (err) => {
            const wasClosed = closed;
            abortStream();
            if (!wasClosed) {
              try {
                controller.error(err);
              } catch {
              }
            }
          });
          gz.on("close", () => {
            streamDone = true;
            maybeRelease();
          });
        }
        const pendingJobIdOf = (res: Awaited<ReturnType<typeof service.executeQuery>>) =>
          res.status === 202 && res.body.status === "pending" && "jobId" in res.body ? res.body.jobId : null;
        const push = (id: string, res: Awaited<ReturnType<typeof service.executeQuery>>) => {
          const pendingJobId = pendingJobIdOf(res);
          if (closed) {
            if (pendingJobId) void service.cancelJob(reportId, pendingJobId, caller);
            return;
          }
          const line: LiveBatchItemResponse = {
            id,
            status: res.status,
            body: res.body as LiveBatchItemResponse["body"],
            ...(res.retryAfterSeconds !== undefined && { retryAfterSeconds: res.retryAfterSeconds }),
          };
          const bytes = encoder.encode(`${JSON.stringify(line)}\n`);
          try {
            if (gz) {
              if (pendingJobId) unflushedJobs.add(pendingJobId);
              gz.write(bytes, (err) => {
                if (!pendingJobId) return;
                if (!err && !closed) unflushedJobs.delete(pendingJobId);
                else if (unflushedJobs.delete(pendingJobId)) void service.cancelJob(reportId, pendingJobId, caller);
              });
            } else {
              controller.enqueue(bytes);
            }
          } catch {
            if (pendingJobId && !gz) void service.cancelJob(reportId, pendingJobId, caller);
            abortStream();
          }
        };
        void service
          .executeBatch(reportId, items, caller, push, ac.signal, { workspaceId: scope.workspaceId, json: scope.json })
          .catch((err) => {
            log.error(`Live batch unexpected error: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => {
            c.req.raw.signal.removeEventListener("abort", onReqAbort);
            batchDone = true;
            if (gz) {
              if (!closed) {
                try {
                  gz.end();
                } catch {
                  abortStream();
                }
              } else {
                gz.destroy();
                streamDone = true;
              }
            } else {
              if (!closed) {
                closed = true;
                try {
                  controller.close();
                } catch {
                }
              }
              streamDone = true;
            }
            maybeRelease();
          });
      },
      cancel() {
        abortStream();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-store, no-transform",
        vary: "accept-encoding",
        "x-content-type-options": "nosniff",
        "x-accel-buffering": "no",
        ...(useGzip && { "content-encoding": "gzip" }),
      },
    });
  });

  app.get("/api/reports/:reportId/live/jobs/:jobId", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const caller = callerOf(c.get("principal")!, allows(scope.access, "edit"), reportId);
    const result = await service.pollJob(reportId, c.req.param("jobId"), caller);
    if (result.retryAfterSeconds !== undefined) c.header("retry-after", String(result.retryAfterSeconds));
    return c.json(result.body, result.status);
  });

  app.delete("/api/reports/:reportId/live/jobs/:jobId", async (c) => {
    const reportId = c.req.param("reportId");
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const caller = callerOf(c.get("principal")!, allows(scope.access, "edit"), reportId);
    await service.cancelJob(reportId, c.req.param("jobId"), caller);
    return c.body(null, 204);
  });

  return app;
}
