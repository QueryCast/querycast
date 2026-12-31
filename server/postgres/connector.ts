/** PostgreSQL's setup: saved connections, their tables and errors. It reads with the owner's own connection. */
import { Hono, type Context } from "hono";
import { isPostgresIdentifier, parsePostgresUrl, postgresConnectionLabel, validatePostgresConnection, type PostgresConnectionInput, type PostgresConnectionValidation } from "../../src/data/postgres";
import type { PostgresTableRef } from "../../src/document/types";
import { postgresDialect, postgresTablePath } from "../../src/query/dialect";
import type { AppBindings, AppDeps } from "../app";
import { createBigQueryRateLimiter } from "../bigquery/rateLimit";
import type { Cipher } from "../google/credentials";
import { createConnectionStore, type LiveConnection } from "../live/connections";
import type { BoundTo, LiveConnector } from "../live/connector";
import { credentialOwner, CROSS_SITE, crossSite } from "../routes/google";
import { describeRelation, listRelations, PostgresError, PREVIEW_ROWS, type PostgresPools, type PostgresSession } from "./client";
import { boundConnection, postgresBackend } from "./service";

export type PostgresDeps = { cipher: Cipher; pools: PostgresPools };

type Connection = LiveConnection<PostgresConnectionInput>;

const NO_CONNECTION = { error: "That connection doesn't exist, or isn't yours.", code: "not_found" } as const;
/** Each setup call opens a connection to a host the caller chose: few enough that the server isn't a port scanner. */
const SETUP_LIMITS = { bindingPerMin: 30, bindingPerHour: 300, bindingMaxInFlight: 3, viewLinkPerMin: 30, viewLinkPerHour: 300 };

class SetupLimited extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("Too many connection attempts. Wait a moment and try again.");
    this.name = "SetupLimited";
  }
}

/** What the owner's browser sees: never the password. */
function connectionView({ id, details }: Connection) {
  const { host, port, database, user, sslmode } = details;
  return { id, label: postgresConnectionLabel(details), host, port, database, user, sslmode };
}

/** `stored`: a blank password or a missing SSL mode keeps the stored one. */
function readConnection(body: Record<string, unknown>, stored?: PostgresConnectionInput): PostgresConnectionValidation {
  if (typeof body.url === "string" && body.url.trim()) return parsePostgresUrl(body.url, stored?.sslmode);
  const password = typeof body.password === "string" && body.password !== "" ? body.password : (stored?.password ?? "");
  return validatePostgresConnection({ ...(stored && { sslmode: stored.sslmode }), ...body, password });
}

/** Null without a credentials key, which seals the connections. */
export function postgresConnector(deps: AppDeps): LiveConnector<PostgresTableRef> | null {
  if (!deps.postgres) return null;
  const { db, settings, log } = deps;
  const { cipher, pools } = deps.postgres;
  const nowFn = deps.now ?? (() => new Date());
  const connections = createConnectionStore<PostgresConnectionInput>(db, cipher, "postgres", (raw) => {
    const parsed = validatePostgresConnection(raw as Record<string, unknown>);
    return parsed.ok ? parsed.connection : null;
  });
  const setupLimiter = createBigQueryRateLimiter(SETUP_LIMITS, () => nowFn().getTime());

  /** Runs `use` on the owner's connection, at most a few at a time and a few dozen a minute per owner. */
  async function setupSession<T>(stored: Connection, use: (session: PostgresSession) => Promise<T>): Promise<T> {
    const slot = setupLimiter.acquire({ bindingKey: `owner:${stored.owner}` });
    if (!slot.ok) throw new SetupLimited(slot.retryAfterSeconds);
    try {
      return await pools.withSession(stored.poolKey, stored.details, use);
    } finally {
      slot.release();
    }
  }
  const onBound = async <T>(bound: BoundTo<PostgresTableRef>, use: (session: PostgresSession) => Promise<T>) =>
    setupSession(await boundConnection(connections, bound), use);

  function failure(c: Context<AppBindings>, error: unknown, what: string): Response {
    if (error instanceof SetupLimited) {
      c.header("retry-after", String(error.retryAfterSeconds));
      // oxlint-disable-next-line querycast/no-raw-error-to-client -- the one message SetupLimited has
      return c.json({ error: error.message, code: "rate_limited" }, 429);
    }
    if (!(error instanceof PostgresError)) throw error;
    log.warn(`PostgreSQL ${what} failed (${error.kind}): ${error.detail ?? error.message}`);
    const status = error.kind === "not_found" ? 404 : error.kind === "no_access" ? 403 : error.kind === "busy" ? 429 : error.kind === "invalid_query" || error.kind === "too_large" ? 400 : 502;
    // oxlint-disable-next-line querycast/no-raw-error-to-client -- PostgresError messages are ours; the server's text stays in the log
    return c.json({ error: error.message, code: error.kind }, status);
  }

  function connectionRoutes(): Hono<AppBindings> {
    const app = new Hono<AppBindings>();
    app.use("/api/postgres/*", async (c, next) => {
      if (!credentialOwner(c.get("principal"))) return c.json({ error: "Unauthorized" }, 401);
      if (c.req.method !== "GET" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
      c.header("cache-control", "no-store");
      return next();
    });
    const ownerOf = (c: Context<AppBindings>) => credentialOwner(c.get("principal"))!;

    async function ownConnection(c: Context<AppBindings>): Promise<Connection | Response> {
      const stored = await connections.get(c.req.param("id")!);
      return stored?.owner === ownerOf(c) ? stored : c.json(NO_CONNECTION, 404);
    }

    /** Saves only details that connect, and answers with the tables they can read so the picker needs no second trip. */
    async function saveConnection(c: Context<AppBindings>, existing: Connection | null) {
      const body = await c.req.json<Record<string, unknown>>().catch(() => null);
      if (!body || typeof body !== "object") return c.json({ error: "Expected JSON body" }, 400);
      const parsed = readConnection(body, existing?.details);
      if (!parsed.ok) return c.json({ error: parsed.error }, 400);
      const owner = ownerOf(c);
      const trial: Connection = { id: "", owner, details: parsed.connection, poolKey: `trial:${owner}:${crypto.randomUUID()}` };
      try {
        const tables = await setupSession(trial, listRelations);
        const stored = existing ? await connections.update(existing, parsed.connection, nowFn()) : await connections.create(owner, parsed.connection, nowFn());
        if (existing) void pools.discard(existing.poolKey);
        return c.json({ connection: connectionView(stored), tables }, existing ? 200 : 201);
      } catch (error) {
        return failure(c, error, "connect");
      } finally {
        await pools.discard(trial.poolKey);
      }
    }

    app.get("/api/postgres/connections", async (c) =>
      c.json({ connections: (await connections.list(ownerOf(c))).map(connectionView), privateNetworks: pools.privateNetworks }),
    );
    app.post("/api/postgres/connections", (c) => saveConnection(c, null));
    app.put("/api/postgres/connections/:id", async (c) => {
      const stored = await ownConnection(c);
      return stored instanceof Response ? stored : saveConnection(c, stored);
    });
    app.delete("/api/postgres/connections/:id", async (c) => {
      const stored = await ownConnection(c);
      if (stored instanceof Response) return stored;
      await connections.delete(stored.id);
      void pools.discard(stored.poolKey);
      return c.body(null, 204);
    });
    app.get("/api/postgres/connections/:id/tables", async (c) => {
      const stored = await ownConnection(c);
      if (stored instanceof Response) return stored;
      try {
        return c.json({ tables: await setupSession(stored, listRelations) });
      } catch (error) {
        return failure(c, error, "list tables");
      }
    });
    return app;
  }

  return {
    id: "postgres",
    backend: postgresBackend({ db, connections, pools }),
    rebindForbiddenMessage: "Only the person whose connection this PostgreSQL source uses can change its table or switch it to Live.",

    async readTarget(body, owner) {
      const { schema, table, connectionId } = body;
      if (!isPostgresIdentifier(schema) || !isPostgresIdentifier(table)) return { refusal: { status: 400, error: "Pick a schema and a table or view." } };
      const stored = typeof connectionId === "string" ? await connections.get(connectionId) : null;
      if (stored?.owner !== owner) return { refusal: { status: 404, ...NO_CONNECTION } };
      return { connectionId: stored.id, target: { schema, table } };
    },

    async describe(bound) {
      const { schema, table } = bound.target;
      const { fields, rowEstimate, skipped } = await onBound(bound, (session) => describeRelation(session, schema, table));
      return { fields, rowCount: rowEstimate, skipped };
    },

    preview: (bound) =>
      onBound(bound, async (session) => {
        const { schema, table } = bound.target;
        const { fields } = await describeRelation(session, schema, table);
        if (fields.length === 0) return { columns: [], rows: [] };
        const columns = fields.map((f) => postgresDialect.quoteIdent(f.sourceName)).join(", ");
        return session.query(`SELECT ${columns} FROM ${postgresTablePath(schema, table)} LIMIT ${PREVIEW_ROWS}`);
      }),

    /** The connection's label names its host, so only its owner sees it. */
    async details({ connectionId }, isOwner) {
      const stored = isOwner && connectionId ? await connections.get(connectionId) : null;
      return stored ? { connection: postgresConnectionLabel(stored.details) } : {};
    },

    failure,
    routes: connectionRoutes(),
  };
}
