import { Hono } from "hono";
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
import { createLiveService, type LiveBackend, type LiveCaller } from "../live/service";
import { postgresBackend } from "../postgres/service";
import { createGuard } from "./guard";
import { CROSS_SITE, crossSite, googleConnectEnabled } from "./google";

const NOT_FOUND = { error: "Report not found" } as const;
const PREFIX = "/api/reports/:reportId/live/*";

export function callerOf(principal: Principal, canEdit: boolean, reportId: string): LiveCaller {
  const isEditor = canEdit && principal.kind !== "share-link";
  const callerKey = (() => {
    switch (principal.kind) {
      case "share-link":
        return `share:${principal.linkId}`;
      case "user":
        return `user:${principal.userId}`;
      case "implicit":
        return "implicit";
    }
  })();
  if (isEditor) return { callerKey, isEditor };
  // The implicit viewer has no identity of its own: share one bucket per report.
  const viewLinkKey = principal.kind === "implicit" ? `${callerKey}:${reportId}` : callerKey;
  return { callerKey, isEditor, viewLinkKey };
}

/** Every query the server answers: live sources' for everyone, and local sources' for view links. */
export function liveRoutes(deps: AppDeps): Hono<AppBindings> {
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
    if (!c.get("principal")) return c.json({ error: "Unauthorized" }, 401);
    if (c.req.method !== "GET" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
    return next();
  });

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
    const result = await service.executeQuery(reportId, body, caller);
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
