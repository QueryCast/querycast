import { Hono, type Context } from "hono";
import { BIGQUERY_FRESHNESS_CHOICES, isBigQueryFreshnessChoice } from "../../src/data/bigquery";
import { isPostgresIdentifier, parsePostgresUrl, validatePostgresConnection, type PostgresConnectionInput, type PostgresConnectionValidation } from "../../src/data/postgres";
import { isBrokenReason, type BrokenReason } from "../../src/data/refreshRules";
import { postgresDialect, postgresTablePath } from "../../src/query/dialect";
import { allows } from "../access";
import type { AppBindings, AppDeps } from "../app";
import { admitsEmail } from "../auth";
import { createBigQueryRateLimiter } from "../bigquery/rateLimit";
import { dataSourceIdsOf } from "../bindings/store";
import { credentialStillEdits, type EditAccessDeps } from "../bindings/editAccess";
import type { Cipher } from "../google/credentials";
import { describeRelation, listRelations, PostgresError, PREVIEW_ROWS, type PostgresPools, type PostgresSession } from "../postgres/client";
import { bindingConnection, POSTGRES_OWNER_CANNOT_EDIT_MESSAGE } from "../postgres/service";
import {
  connectionViewOf,
  createPostgresConnection,
  deletePostgresBinding,
  deletePostgresConnection,
  getPostgresBinding,
  getPostgresConnection,
  listPostgresBindings,
  listPostgresConnections,
  recordPostgresBindingError,
  refreshPostgresBindingRevision,
  setPostgresBindingFreshness,
  updatePostgresConnection,
  upsertPostgresBinding,
  type PostgresBinding,
  type StoredPostgresConnection,
} from "../postgres/store";
import { ownerNames } from "./bindings";
import { createGuard, FORBIDDEN } from "./guard";
import { credentialOwner, CROSS_SITE, crossSite } from "./google";

export type PostgresDeps = { cipher: Cipher; pools: PostgresPools };

const NOT_SET_UP = { error: "PostgreSQL sources are not set up on this server" } as const;
const NOT_FOUND = { error: "Report not found" } as const;
const NO_CONNECTION = { error: "That connection doesn't exist, or isn't yours.", code: "not_found" } as const;
const NOT_BOUND = { error: "This PostgreSQL data source is not connected on the server.", code: "not_bound" } as const;
const REBIND_FORBIDDEN =
  "Only the person whose connection this PostgreSQL source uses can change its table or switch it to Live.";
const DATA_SOURCE_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** Each setup call opens a connection to a host the caller chose: few enough that the server isn't a port scanner. */
const SETUP_LIMITS = { bindingPerMin: 30, bindingPerHour: 300, bindingMaxInFlight: 3, viewLinkPerMin: 30, viewLinkPerHour: 300 };

export type PostgresBindingView = {
  freshnessSeconds: number;
  revision: number;
  lastSyncedAt: string | null;
  canRebind?: boolean;
  owner?: string;
  /** The connection's label, for its owner only. */
  connection?: string;
  failure?: { kind: "broken"; reason: BrokenReason | "not_editor"; failedAt: string | null };
};

function bindingViewOf(
  binding: PostgresBinding,
  opts: { isEditor: boolean; viewerOwner: string | null; ownerEmail?: string; connectionLabel?: string },
): PostgresBindingView {
  const base = { freshnessSeconds: binding.freshnessSeconds, revision: binding.revision, lastSyncedAt: binding.lastSyncedAt };
  if (!opts.isEditor) return base;
  const canRebind = Boolean(opts.viewerOwner && binding.credentialOwner === opts.viewerOwner);
  const reason = binding.lastErrorReason;
  return {
    ...base,
    canRebind,
    ...(!canRebind && opts.ownerEmail && { owner: opts.ownerEmail }),
    ...(canRebind && opts.connectionLabel && { connection: opts.connectionLabel }),
    ...((isBrokenReason(reason) || reason === "not_editor") && { failure: { kind: "broken" as const, reason, failedAt: binding.lastErrorAt } }),
  };
}

function readConnection(body: Record<string, unknown>, stored?: PostgresConnectionInput): PostgresConnectionValidation {
  if (typeof body.url === "string" && body.url.trim()) return parsePostgresUrl(body.url, stored?.sslmode);
  const password = typeof body.password === "string" && body.password !== "" ? body.password : (stored?.password ?? "");
  return validatePostgresConnection({ ...(stored && { sslmode: stored.sslmode }), ...body, password } as Record<string, unknown>);
}

export function postgresRoutes(deps: AppDeps): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  const { db, settings, log } = deps;
  const prefixes = ["/api/postgres/*", "/api/reports/:reportId/postgres/*"];
  if (!deps.postgres) {
    for (const prefix of prefixes) app.all(prefix, (c) => c.json(NOT_SET_UP, 404));
    return app;
  }
  const { cipher, pools } = deps.postgres;
  const nowFn = deps.now ?? (() => new Date());
  const guard = createGuard(deps);
  const admits = admitsEmail(settings);
  const editAccess: EditAccessDeps = { auth: settings.auth, ...(admits && { admits }), now: nowFn };
  const setupLimiter = createBigQueryRateLimiter(SETUP_LIMITS, () => nowFn().getTime());

  // Viewers (share links too) may read a report's bindings; everything else needs someone who can own a connection.
  for (const prefix of prefixes) {
    app.use(prefix, async (c, next) => {
      const principal = c.get("principal");
      const readsBindings = c.req.method === "GET" && prefix !== "/api/postgres/*";
      if (readsBindings ? !principal : !credentialOwner(principal)) return c.json({ error: "Unauthorized" }, 401);
      if (c.req.method !== "GET" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
      return next();
    });
  }

  function failure(c: Context<AppBindings>, error: unknown, what: string) {
    if (!(error instanceof PostgresError)) throw error;
    log.warn(`PostgreSQL ${what} failed (${error.kind}): ${error.detail ?? error.message}`);
    const status = error.kind === "not_found" ? 404 : error.kind === "no_access" ? 403 : error.kind === "busy" ? 429 : error.kind === "invalid_query" || error.kind === "too_large" ? 400 : 502;
    // oxlint-disable-next-line querycast/no-raw-error-to-client -- PostgresError messages are ours; the server's text stays in the log
    return c.json({ error: error.message, code: error.kind }, status);
  }

  /** Runs `use` on the owner's connection, at most a few at a time and a few dozen a minute per owner. */
  async function setupSession<T>(
    c: Context<AppBindings>,
    owner: string,
    stored: StoredPostgresConnection,
    use: (session: PostgresSession) => Promise<T>,
  ): Promise<T | Response> {
    const slot = setupLimiter.acquire({ bindingKey: `owner:${owner}` });
    if (!slot.ok) {
      c.header("retry-after", String(slot.retryAfterSeconds));
      return c.json({ error: "Too many connection attempts. Wait a moment and try again.", code: "rate_limited" }, 429);
    }
    try {
      return await pools.withSession(stored.poolKey, stored.connection, use);
    } finally {
      slot.release();
    }
  }

  async function ownConnection(c: Context<AppBindings>, id: string): Promise<{ owner: string; stored: StoredPostgresConnection } | Response> {
    const owner = credentialOwner(c.get("principal"))!;
    const stored = await getPostgresConnection(db, cipher, id);
    if (!stored || stored.owner !== owner) return c.json(NO_CONNECTION, 404);
    return { owner, stored };
  }

  app.get("/api/postgres/connections", async (c) => {
    c.header("cache-control", "no-store");
    const owner = credentialOwner(c.get("principal"))!;
    const connections = await listPostgresConnections(db, cipher, owner);
    return c.json({ connections: connections.map(connectionViewOf), privateNetworks: pools.privateNetworks });
  });

  /** Saved only once it connects, and answers with the tables it can read so the picker needs no second trip. */
  app.post("/api/postgres/connections", async (c) => {
    c.header("cache-control", "no-store");
    const owner = credentialOwner(c.get("principal"))!;
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "Expected JSON body" }, 400);
    const parsed = readConnection(body);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const trial: StoredPostgresConnection = { id: "", owner, connection: parsed.connection, poolKey: `trial:${owner}:${crypto.randomUUID()}`, createdAt: "" };
    try {
      const tables = await setupSession(c, owner, trial, listRelations);
      if (tables instanceof Response) return tables;
      const stored = await createPostgresConnection(db, cipher, owner, parsed.connection, nowFn());
      return c.json({ connection: connectionViewOf(stored), tables }, 201);
    } catch (error) {
      return failure(c, error, "connect");
    } finally {
      await pools.discard(trial.poolKey);
    }
  });

  /** A blank password or a missing SSL mode keeps the stored one. */
  app.put("/api/postgres/connections/:id", async (c) => {
    c.header("cache-control", "no-store");
    const own = await ownConnection(c, c.req.param("id"));
    if (own instanceof Response) return own;
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "Expected JSON body" }, 400);
    const parsed = readConnection(body, own.stored.connection);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const trial: StoredPostgresConnection = { ...own.stored, connection: parsed.connection, poolKey: `trial:${own.owner}:${crypto.randomUUID()}` };
    try {
      const tables = await setupSession(c, own.owner, trial, listRelations);
      if (tables instanceof Response) return tables;
      const stored = await updatePostgresConnection(db, cipher, own.stored, parsed.connection, nowFn());
      void pools.discard(own.stored.poolKey);
      return c.json({ connection: connectionViewOf(stored), tables });
    } catch (error) {
      return failure(c, error, "connect");
    } finally {
      await pools.discard(trial.poolKey);
    }
  });

  app.delete("/api/postgres/connections/:id", async (c) => {
    const own = await ownConnection(c, c.req.param("id"));
    if (own instanceof Response) return own;
    await deletePostgresConnection(db, own.stored.id);
    void pools.discard(own.stored.poolKey);
    return c.body(null, 204);
  });

  app.get("/api/postgres/connections/:id/tables", async (c) => {
    c.header("cache-control", "no-store");
    const own = await ownConnection(c, c.req.param("id"));
    if (own instanceof Response) return own;
    try {
      const tables = await setupSession(c, own.owner, own.stored, listRelations);
      if (tables instanceof Response) return tables;
      return c.json({ tables });
    } catch (error) {
      return failure(c, error, "list tables");
    }
  });

  async function requireEditor(c: Context<AppBindings>, reportId: string, dataSourceId: string) {
    if (!DATA_SOURCE_ID.test(dataSourceId)) return c.json({ error: "Not a data source id" }, 400);
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const owner = credentialOwner(c.get("principal"));
    if (!allows(scope.access, "edit") || !owner) return c.json(FORBIDDEN, 403);
    return { scope, owner };
  }

  /** Refresh and preview reach the database on the binding owner's connection: only while they still edit. */
  async function ownerCannotEdit(c: Context<AppBindings>, binding: PostgresBinding, workspaceId: string): Promise<Response | null> {
    if (await credentialStillEdits(db, editAccess, { credentialOwner: binding.credentialOwner, reportId: binding.reportId, workspaceId })) {
      return null;
    }
    await recordPostgresBindingError(db, binding.reportId, binding.dataSourceId, "not_editor", nowFn());
    return c.json({ error: POSTGRES_OWNER_CANNOT_EDIT_MESSAGE, code: "not_editor" }, 409);
  }

  async function editorView(binding: PostgresBinding, viewerOwner: string) {
    const foreign = binding.credentialOwner !== viewerOwner;
    const owners = foreign ? await ownerNames(db, [binding.credentialOwner]) : new Map<string, string>();
    const stored = foreign ? null : await getPostgresConnection(db, cipher, binding.connectionId);
    return bindingViewOf(binding, {
      isEditor: true,
      viewerOwner,
      ownerEmail: owners.get(binding.credentialOwner),
      ...(stored && { connectionLabel: connectionViewOf(stored).label }),
    });
  }

  app.post("/api/reports/:reportId/postgres/bind", async (c) => {
    c.header("cache-control", "no-store");
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "Expected JSON body" }, 400);
    const reportId = c.req.param("reportId");
    const dataSourceId = typeof body.dataSourceId === "string" ? body.dataSourceId : "";
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;
    if (!isPostgresIdentifier(body.schema) || !isPostgresIdentifier(body.table)) {
      return c.json({ error: "Pick a schema and a table or view." }, 400);
    }
    const { schema, table } = body;
    let freshnessSeconds: number | undefined;
    if (body.freshnessSeconds !== undefined) {
      if (!isBigQueryFreshnessChoice(body.freshnessSeconds)) {
        return c.json({ error: `freshnessSeconds must be one of ${BIGQUERY_FRESHNESS_CHOICES.join(", ")}` }, 400);
      }
      freshnessSeconds = body.freshnessSeconds;
    }
    const own = await ownConnection(c, typeof body.connectionId === "string" ? body.connectionId : "");
    if (own instanceof Response) return own;

    const existing = await getPostgresBinding(db, reportId, dataSourceId);
    // Another editor may take the source over only once its owner can no longer edit the report.
    if (
      existing &&
      existing.credentialOwner !== auth.owner &&
      (await credentialStillEdits(db, editAccess, { credentialOwner: existing.credentialOwner, reportId, workspaceId: auth.scope.workspaceId }))
    ) {
      return c.json({ error: REBIND_FORBIDDEN, code: "rebind_forbidden" }, 403);
    }

    try {
      const described = await setupSession(c, auth.owner, own.stored, (session) => describeRelation(session, schema, table));
      if (described instanceof Response) return described;
      if (described.fields.length === 0) return c.json({ error: "That table has no columns QueryCast can chart.", code: "no_columns" }, 400);
      const binding = await upsertPostgresBinding(
        db,
        { reportId, dataSourceId, connectionId: own.stored.id, credentialOwner: auth.owner, schema, table, ...(freshnessSeconds !== undefined && { freshnessSeconds }) },
        nowFn(),
      );
      return c.json({
        binding: bindingViewOf(binding, { isEditor: true, viewerOwner: auth.owner, connectionLabel: connectionViewOf(own.stored).label }),
        fields: described.fields,
        rowCount: described.rowEstimate,
        skipped: described.skipped,
      });
    } catch (error) {
      return failure(c, error, "bind");
    }
  });

  app.get("/api/reports/:reportId/postgres/bindings", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const principal = c.get("principal")!;
    const isEditor = allows(scope.access, "edit") && principal.kind !== "share-link";
    const viewerOwner = credentialOwner(principal);

    let bindings = await listPostgresBindings(db, reportId);
    if (!isEditor) {
      const reportRow = await db.selectFrom("reports").select("json").where("id", "=", reportId).executeTakeFirst();
      const ids = reportRow ? dataSourceIdsOf(reportRow.json) : new Set<string>();
      bindings = bindings.filter((b) => ids.has(b.dataSourceId));
    }
    const out: Record<string, PostgresBindingView> = {};
    for (const binding of bindings) {
      out[binding.dataSourceId] = isEditor && viewerOwner ? await editorView(binding, viewerOwner) : bindingViewOf(binding, { isEditor: false, viewerOwner });
    }
    return c.json({ bindings: out });
  });

  app.patch("/api/reports/:reportId/postgres/bindings/:dataSourceId", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const dataSourceId = c.req.param("dataSourceId");
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object" || !isBigQueryFreshnessChoice(body.freshnessSeconds)) {
      return c.json({ error: `freshnessSeconds must be one of ${BIGQUERY_FRESHNESS_CHOICES.join(", ")}` }, 400);
    }
    const existing = await getPostgresBinding(db, reportId, dataSourceId);
    if (!existing) return c.json(NOT_BOUND, 404);
    // Live sends every view's statements to the owner's database: only they may switch it on.
    if (body.freshnessSeconds === 0 && existing.freshnessSeconds !== 0 && existing.credentialOwner !== auth.owner) {
      return c.json({ error: REBIND_FORBIDDEN, code: "rebind_forbidden" }, 403);
    }
    const updated = await setPostgresBindingFreshness(db, reportId, dataSourceId, body.freshnessSeconds, nowFn());
    if (!updated) return c.json(NOT_BOUND, 404);
    return c.json({ binding: await editorView(updated, auth.owner) });
  });

  async function boundForOwner(c: Context<AppBindings>, auth: { scope: { workspaceId: string } }, reportId: string, dataSourceId: string) {
    const existing = await getPostgresBinding(db, reportId, dataSourceId);
    if (!existing) return c.json(NOT_BOUND, 404);
    const refused = await ownerCannotEdit(c, existing, auth.scope.workspaceId);
    if (refused) return refused;
    try {
      return { binding: existing, stored: await bindingConnection(db, cipher, existing) };
    } catch (error) {
      return failure(c, error, "connection");
    }
  }

  app.post("/api/reports/:reportId/postgres/bindings/:dataSourceId/refresh", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const dataSourceId = c.req.param("dataSourceId");
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;
    const bound = await boundForOwner(c, auth, reportId, dataSourceId);
    if (bound instanceof Response) return bound;
    try {
      const described = await setupSession(c, bound.binding.credentialOwner, bound.stored, (session) =>
        describeRelation(session, bound.binding.schema, bound.binding.table),
      );
      if (described instanceof Response) return described;
      const updated = await refreshPostgresBindingRevision(db, reportId, dataSourceId, nowFn());
      if (!updated) return c.json(NOT_BOUND, 404);
      return c.json({ binding: await editorView(updated, auth.owner), fields: described.fields, rowCount: described.rowEstimate, skipped: described.skipped });
    } catch (error) {
      if (error instanceof PostgresError && (error.kind === "no_access" || error.kind === "not_found")) {
        await recordPostgresBindingError(db, reportId, dataSourceId, error.kind, nowFn()).catch(() => undefined);
      }
      return failure(c, error, "refresh");
    }
  });

  app.delete("/api/reports/:reportId/postgres/bindings/:dataSourceId", async (c) => {
    const reportId = c.req.param("reportId");
    const dataSourceId = c.req.param("dataSourceId");
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;
    const existing = await getPostgresBinding(db, reportId, dataSourceId);
    if (
      existing &&
      existing.credentialOwner !== auth.owner &&
      (await credentialStillEdits(db, editAccess, { credentialOwner: existing.credentialOwner, reportId, workspaceId: auth.scope.workspaceId }))
    ) {
      return c.json({ error: REBIND_FORBIDDEN, code: "rebind_forbidden" }, 403);
    }
    await deletePostgresBinding(db, reportId, dataSourceId);
    return c.body(null, 204);
  });

  app.post("/api/reports/:reportId/postgres/bindings/:dataSourceId/preview", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const dataSourceId = c.req.param("dataSourceId");
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;
    const bound = await boundForOwner(c, auth, reportId, dataSourceId);
    if (bound instanceof Response) return bound;
    const { schema, table } = bound.binding;
    try {
      const preview = await setupSession(c, bound.binding.credentialOwner, bound.stored, async (session) => {
        const { fields } = await describeRelation(session, schema, table);
        if (fields.length === 0) return { columns: [], rows: [] };
        const columns = fields.map((f) => postgresDialect.quoteIdent(f.sourceName)).join(", ");
        return session.query(`SELECT ${columns} FROM ${postgresTablePath(schema, table)} LIMIT ${PREVIEW_ROWS}`);
      });
      if (preview instanceof Response) return preview;
      return c.json(preview);
    } catch (error) {
      return failure(c, error, "preview");
    }
  });

  return app;
}
