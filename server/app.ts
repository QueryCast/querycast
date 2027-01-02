/** Self-host and hosted run this same app; configuration in `AppDeps` decides the difference. */

import { createAuthorise, workspaceOf, type Authorise, type Principal } from "./access";
import { admitsEmail, AUTH_BASE_PATH, authRoutes, sessionCookieName, type Auth } from "./auth";
import { createHash } from "node:crypto";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { EARLY_BOOT_SCRIPT } from "../src/persistence/earlyBootScript";
import type { BlobStore } from "./blobs/blobStore";
import { lookupToken } from "./links/store";
import type { Database } from "./db";
import { createLimits } from "./limits";
import type { Logger } from "./log";
import { blobRoutes } from "./routes/blobs";
import { assetRoutes, type AssetSource } from "./routes/assets";
import { configRoutes } from "./routes/config";
import { healthRoutes } from "./routes/health";
import { linkRoutes } from "./routes/links";
import { googleRoutes, googleConnectEnabled, type GoogleConnectDeps } from "./routes/google";
import { bindingRoutes } from "./routes/bindings";
import { liveRoutes, liveServiceFor, queryCooldownMiddleware } from "./routes/live";
import { liveBindingRoutes } from "./routes/liveBindings";
import { liveConnectors } from "./live/connectors";
import type { ClickHouseDeps } from "./clickhouse/connector";
import type { MysqlDeps } from "./mysql/connector";
import type { MotherduckDeps } from "./motherduck/connector";
import type { PostgresDeps } from "./postgres/connector";
import { createRefresher, type Refresher } from "./bindings/refresh";
import { createCredentials } from "./google/credentials";
import { createAccessTokenCache } from "./google/tokenCache";
import type { SnapshotEngine } from "./duckdb/engine";
import { createImporter, type Importer } from "./duckdb/importer";
import { createPublicSheetReader, type SheetFetch } from "./google/publicSheet";
import type { ServerExtensions } from "./extensions";
import { createQueryRequestLimiter, type QueryRequestLimits } from "./live/requestLimit";
import { createReportReadCache } from "./reports/readCache";
import { aiRoutes } from "./routes/ai";
import { mcpRoutes } from "./routes/mcp";
import { meRoutes } from "./routes/me";
import { reportRoutes } from "./routes/reports";
import { sourceRoutes } from "./routes/sources";
import { savedSourceRoutes } from "./routes/savedSources";
import type { Settings } from "./settings";

/** Facts about the connection that a `Request` does not carry. */
export type AppEnv = {
  clientAddress?: string;
};

/** Unset on routes that need no sign-in (`/healthz`, `/api/config`, signed `/blobs/*` links). */
export type AppVariables = {
  principal?: Principal;
  workspaceId?: string;
};

export type AppBindings = { Bindings: AppEnv; Variables: AppVariables };

export type AppDeps = {
  db: Database["db"];
  settings: Pick<Settings, "auth" | "maxSnapshotMb"> &
    Partial<
      Pick<
        Settings,
        | "googleClientId"
        | "googleClientSecret"
        | "googleApiKey"
        | "baseUrl"
        | "clientIpHeader"
        | "maxShareLinksPerReport"
        | "maxRefreshMb"
        | "bigqueryViewLinkPerMin"
        | "bigqueryViewLinkPerHour"
        | "bigqueryBindingPerMin"
        | "bigqueryBindingPerHour"
        | "bigqueryBindingMaxInFlight"
        | "bigqueryViewLinkMaxInFlight"
        | "passwordSignIn"
        | "googleSignIn"
        | "microsoftClientId"
        | "oidcIssuer"
        | "allowedEmails"
        | "allowedDomains"
        | "workspaces"
        | "abuseEmail"
        | "embedOrigins"
      >
    >;
  /** Present with `accounts`. */
  auth?: Auth;
  authorise: Authorise;
  blobs: BlobStore;
  log: Logger;
  now?: () => Date;
  /** Absent: Google connection is hidden and its routes answer 404. */
  googleConnect?: GoogleConnectDeps;
  /** Absent (no credentials key): PostgreSQL sources are not offered. */
  postgres?: PostgresDeps;
  /** Absent, as above. */
  clickhouse?: ClickHouseDeps;
  /** Absent, as above. */
  mysql?: MysqlDeps;
  motherduck?: MotherduckDeps;
  /** Answers queries on local sources. Absent only in tests that don't need it. */
  snapshots?: SnapshotEngine;
  /** One per app, so its limits on files read at once are the instance's. */
  importer?: Importer;
  /** Reads public Google Sheets; tests answer for Google. */
  sheetFetch?: SheetFetch;
  /** `null` serves the API alone. */
  assets: AssetSource | null;
  /** One per app, so its row-lock bookkeeping and concurrency limit are the instance's. */
  refresher?: Refresher | null;
  refreshLimits?: { concurrency?: number; maxQueued?: number };
  /** Tests override the per-caller query request limits. */
  queryRequestLimits?: Partial<QueryRequestLimits>;
  /** Tests override the per-caller report document request limits. */
  reportRequestLimits?: Partial<QueryRequestLimits>;
  /** Tracks detached DB cache writes so tests and shutdown can await them cleanly. */
  liveCacheWrites?: Set<Promise<unknown>>;
  /** Absent on a self-hosted server. */
  extensions?: ServerExtensions;
};

/** Cap on JSON API request bodies (report saves/creates and query payloads). */
export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

/** One signed-in person's report reads and saves: several tabs autosaving about once a second each stay under it. */
export const DEFAULT_REPORT_REQUEST_LIMITS: QueryRequestLimits = {
  capacity: 60,
  refillPerSecond: 5,
  maxInFlight: 6,
};

/** Callers known only by address, through a view link or on a server without sign-in: a whole office can share one. */
export const DEFAULT_SHARE_REQUEST_LIMITS: QueryRequestLimits = {
  capacity: 240,
  refillPerSecond: 20,
  maxInFlight: 32,
};

/** Tests swap in a stand-in `authorise` to prove every route asks it. */
export type AppOptions = Omit<AppDeps, "authorise"> & { authorise?: Authorise };

export function createApp(options: AppOptions): Hono<AppBindings> {
  const now = options.now ?? (() => new Date());
  const googleConnect = options.googleConnect
    ? { ...options.googleConnect, tokenCache: options.googleConnect.tokenCache ?? createAccessTokenCache(now) }
    : undefined;
  const deps: AppDeps = { ...options, googleConnect, authorise: options.authorise ?? createAuthorise(options.db, now) };
  deps.importer ??= deps.snapshots && createImporter(deps.snapshots);
  deps.refresher = options.refresher ?? refresherFor(deps);
  const app = new Hono<AppBindings>();
  app.onError((err, c) => {
    const detail = !err.message && "cause" in err ? String(err.cause) : (err.stack ?? err.message);
    // A share link's page has its secret token in the path.
    deps.log.error(`${c.req.method} ${c.req.path.replace(/^\/([se])\/[^/]+/, "/$1/…")}: ${detail}`);
    return c.json({ error: "Internal server error" }, 500);
  });
  app.use("*", securityHeaders(deps));
  // Bun accepts bodies as large as a data snapshot, which only the signed blob routes and file
  // uploads need; JSON is read whole.
  app.use(`${AUTH_BASE_PATH}/*`, bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }));
  const queryRequestLimiter = createQueryRequestLimiter(deps.queryRequestLimits, () => now().getTime());
  const reportRequestLimiter = createQueryRequestLimiter(
    { ...DEFAULT_REPORT_REQUEST_LIMITS, ...deps.reportRequestLimits },
    () => now().getTime(),
  );
  const shareRequestLimiter = createQueryRequestLimiter(
    { ...DEFAULT_SHARE_REQUEST_LIMITS, ...deps.reportRequestLimits },
    () => now().getTime(),
  );
  // Cooldown runs before body buffering and auth so blocked retries never consume chunked bodies or hit the database.
  app.use("/api/reports/:reportId/live/*", queryCooldownMiddleware(queryRequestLimiter, sessionCookieName(deps.settings.baseUrl)));
  const jsonLimit = bodyLimit({ maxSize: MAX_JSON_BODY_BYTES, onError: tooLarge });
  // Query routes apply `jsonLimit` after admission so over-limit requests never buffer bodies either.
  app.use("/api/*", (c, next) =>
    /^\/api\/reports\/[^/]+\/(?:sources\/[^/]+\/upload|live\/(?:query|batch))$/.test(c.req.path) ? next() : jsonLimit(c, next),
  );
  app.route("/", authRoutes(deps));
  app.use("*", async (c, next) => {
    const principal = c.get("principal");
    if (principal) c.set("workspaceId", workspaceOf(principal, deps.settings.workspaces));
    return next();
  });
  app.route("/", healthRoutes(deps));
  const connectors = liveConnectors(deps);
  app.route("/", configRoutes(deps, connectors));
  app.route("/", meRoutes(deps));
  app.route("/", googleRoutes(deps));
  app.route("/", bindingRoutes(deps, deps.refresher ?? null));
  app.route("/", liveBindingRoutes(deps, connectors));
  for (const connector of connectors) if (connector.routes) app.route("/", connector.routes);
  const live = liveServiceFor(deps, connectors);
  app.route("/", liveRoutes(deps, live, queryRequestLimiter, jsonLimit));
  const reportReadCache = createReportReadCache();
  app.route("/", sourceRoutes(deps));
  app.route("/", savedSourceRoutes(deps));
  app.route("/", reportRoutes(deps, { report: reportRequestLimiter, share: shareRequestLimiter }, reportReadCache));
  app.route("/", aiRoutes(deps));
  app.route("/", mcpRoutes(deps, live, jsonLimit));
  app.route("/", linkRoutes(deps, shareRequestLimiter, reportReadCache));
  app.route("/", blobRoutes(deps));
  // These authorise by signature, not by sign-in.
  if (deps.blobs.routes) app.route("/", deps.blobs.routes);
  deps.extensions?.routes?.(app, deps);
  // Last: the catch-all.
  app.route("/", assetRoutes(deps));
  return app;
}

// The save route's shape, so the editor shows the reason rather than a status code.
const tooLarge = (c: Context) => c.json({ ok: false, reason: "error", error: "This is larger than the server accepts." }, 413);

const EARLY_BOOT_CSP_HASH = `'sha256-${createHash("sha256").update(EARLY_BOOT_SCRIPT, "utf8").digest("base64")}'`;
const EMBED_PATH = /^\/e\/([^/]+)\/?$/;

/**
 * The page may load scripts only from here and from Google sign-in and the Picker. Only the embed page of a view link
 * that allows it may be framed by the operator's embed origins; every other page, the view link's own included, only by
 * QueryCast itself.
 */
function securityHeaders({ db, settings, now }: AppDeps): MiddlewareHandler {
  const https = Boolean(settings.baseUrl?.startsWith("https:"));
  const embedOrigins = settings.embedOrigins ?? [];
  const frameAncestors = async (path: string) => {
    const token = embedOrigins.length > 0 ? EMBED_PATH.exec(path)?.[1] : undefined;
    if (!token) return "'self'";
    const found = await lookupToken(db, token, now?.() ?? new Date());
    const embeddable = found.kind === "active" && found.link.role === "view" && found.link.embed;
    return embeddable ? ["'self'", ...embedOrigins].join(" ") : "'self'";
  };
  return async (c, next) => {
    await next();
    const headers = c.res.headers;
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "strict-origin-when-cross-origin");
    if (https) headers.set("strict-transport-security", "max-age=31536000");
    if (c.req.path.startsWith("/api/") && c.req.path !== "/api/config" && !headers.has("cache-control")) {
      headers.set("cache-control", "private, no-store");
    }
    if (!headers.get("content-type")?.startsWith("text/html")) return;
    const policy = [
      `script-src 'self' ${EARLY_BOOT_CSP_HASH} https://accounts.google.com https://apis.google.com`,
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      // The raw path, as the page routes on it: `c.req.path` is decoded, so `/%65/<token>` would pass for `/e/<token>`
      // while the page there shows sign-in.
      `frame-ancestors ${await frameAncestors(new URL(c.req.url).pathname)}`,
    ];
    headers.set("content-security-policy", policy.join("; "));
  };
}

export function refresherFor(
  deps: Pick<AppDeps, "db" | "settings" | "blobs" | "log" | "googleConnect" | "importer" | "sheetFetch" | "extensions" | "refreshLimits" | "now">,
): Refresher | null {
  const googleConnect = googleConnectEnabled(deps) ? deps.googleConnect : undefined;
  if (!googleConnect && !deps.importer) return null;
  const now = deps.now ?? (() => new Date());
  const tokenCache = googleConnect?.tokenCache;
  const admits = admitsEmail(deps.settings);
  return createRefresher({
    db: deps.db,
    ...(googleConnect && {
      google: { api: googleConnect.api, credentials: createCredentials(deps.db, googleConnect.cipher, now, (owner) => tokenCache?.invalidate(owner)), tokenCache },
    }),
    ...(deps.importer && { publicSheets: { read: createPublicSheetReader(deps.sheetFetch ?? fetch, now), importer: deps.importer } }),
    blobs: deps.blobs,
    limits: createLimits(deps.db, deps.settings, deps.extensions, now),
    log: deps.log,
    auth: deps.settings.auth,
    now,
    maxRefreshBytes: Math.floor((deps.settings.maxRefreshMb ?? 50) * 1024 * 1024),
    ...(admits && { admits }),
    ...deps.refreshLimits,
  });
}
