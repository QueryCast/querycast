import { Hono, type MiddlewareHandler } from "hono";
import type { LiveQueryRequest } from "../../src/query/liveProtocol";
import { allows, type Principal } from "../access";
import type { AppBindings, AppDeps } from "../app";
import { admitsEmail } from "../auth";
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
import { createGuard } from "./guard";
import { CROSS_SITE, crossSite, googleConnectEnabled } from "./google";

const NOT_FOUND = { error: "Report not found" } as const;
const PREFIX = "/api/reports/:reportId/live/*";
const QUERY_RATE_LIMITED = {
  status: "error",
  error: "Too many queries right now. Please wait a moment and try again.",
  code: "rate_limited",
} as const;
const SESSION_COOKIE_NAMES = new Set(["__Host-querycast.session_token", "querycast.session_token"]);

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

function sessionCookieValue(header: string): string | undefined {
  let fallback: string | undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!SESSION_COOKIE_NAMES.has(name)) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) continue;
    const value = decodeCookieValue(raw);
    if (name === "__Host-querycast.session_token") return value;
    fallback ??= value;
  }
  return fallback;
}

export function queryCredentialOf(header: (name: string) => string | undefined): string | undefined {
  const shareToken = header(SHARE_TOKEN_HEADER);
  if (shareToken !== undefined) {
    const trimmed = shareToken.trim();
    return trimmed ? `share:${trimmed}` : undefined;
  }
  const cookie = header("cookie");
  const session = cookie ? sessionCookieValue(cookie) : undefined;
  return session ? `session:${session}` : undefined;
}

export function queryCooldownMiddleware(limiter: QueryRequestLimiter) {
  return async (c: import("hono").Context<AppBindings>, next: import("hono").Next) => {
    if (!limiter.hasBlocked() || !isLimitedMethod(c.req.method)) return next();
    const credential = queryCredentialOf((name) => c.req.header(name));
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

export function callerOf(principal: Principal, canEdit: boolean, reportId: string): LiveCaller {
  const isEditor = canEdit && principal.kind !== "share-link";
  const callerKey = callerKeyOf(principal);
  if (isEditor) return { callerKey, isEditor };
  // The implicit viewer has no identity of its own: share one bucket per report.
  const viewLinkKey = principal.kind === "implicit" ? `${callerKey}:${reportId}` : callerKey;
  return { callerKey, isEditor, viewLinkKey };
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
  const service = createLiveService({ db, backends, rateLimiter, log, now: nowFn, editAccess });
  const guard = createGuard(deps);

  app.use(PREFIX, async (c, next) => {
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Unauthorized" }, 401);
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
    if (principal.kind !== "implicit" && isLimitedMethod(c.req.method)) {
      const credential = queryCredentialOf((name) => c.req.header(name));
      const acquired = requestLimiter.acquire(callerKeyOf(principal), credential);
      if (!acquired.ok) {
        c.header("cache-control", "no-store");
        c.header("retry-after", String(acquired.retryAfterSeconds));
        return c.json(QUERY_RATE_LIMITED, 429);
      }
      try {
        return await next();
      } finally {
        acquired.release();
      }
    }
    return next();
  });
  if (bodySizeLimit) app.use("/api/reports/:reportId/live/query", bodySizeLimit);

  app.post("/api/reports/:reportId/live/query", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const body = await c.req.json<LiveQueryRequest>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ status: "error", error: "Expected JSON query spec.", code: "invalid_spec" }, 400);
    }
    const caller = callerOf(c.get("principal")!, allows(scope.access, "edit"), reportId);
    const result = await service.executeQuery(reportId, body, caller, c.req.raw.signal);
    if (result.retryAfterSeconds !== undefined) c.header("retry-after", String(result.retryAfterSeconds));
    return c.json(result.body, result.status);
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
