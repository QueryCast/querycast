/**
 * Talks to an editor's Postgres server. Every statement runs in a READ ONLY transaction with a statement timeout and the
 * UTC time zone, through the extended protocol (one statement, never a `;`-joined list), and only through a cursor that
 * stops after `MAX_ROWS`. Connections go to the address `network.ts` allowed. The server at that address may be hostile
 * and ignore all of it, so this side also closes a connection that takes too long or sends too much.
 */
import { connect, isIP } from "node:net";
import pg from "pg";
import type { Field, FieldType } from "../../src/document/types";
import type { PostgresConnectionInput } from "../../src/data/postgres";
import { LIVE_RESULT_ROWS, finiteOrNull, type QueryResult } from "../../src/query/result";
import { BlockedHost, resolveAllowedAddress, type PrivateNetworks, type Resolve } from "./network";

export const STATEMENT_TIMEOUT_MS = 60_000;
export const MAX_ROWS = LIVE_RESULT_ROWS;
export const PREVIEW_ROWS = 20;
const CONNECT_TIMEOUT_MS = 10_000;
/** A server that enforces the statement timeout answers before this. */
const ANSWER_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + CONNECT_TIMEOUT_MS;
const MB = 1024 * 1024;
const MAX_RESULT_BYTES = 32 * MB;
/** Over every connection at once. Past it, the one that has sent the most is closed. */
const MAX_RECEIVING_BYTES = 256 * MB;
/** Per connection: the most statements one Postgres server sees from this instance at once. The rest queue. */
const POOL_MAX = 5;
/** A queued statement waits for a free connection at most this long: long enough for a running one to time out. */
const QUEUE_WAIT_MS = STATEMENT_TIMEOUT_MS + CONNECT_TIMEOUT_MS;
const POOL_IDLE_MS = 30_000;
/** A pool connects to the address its host resolved to when it was made; a newer one resolves again (failovers move it). */
const POOL_TTL_MS = 5 * 60_000;
const MAX_POOLS = 50;
const MIN_SERVER_VERSION = 160_000;

export type PostgresErrorKind =
  | "blocked_host"
  | "unreachable"
  | "auth_failed"
  | "ssl"
  | "version"
  | "no_access"
  | "not_found"
  | "timeout"
  | "too_large"
  | "cancelled"
  | "busy"
  | "unavailable"
  | "invalid_query"
  | "error";

/** `message` is ours, never the server's: the server's own text goes to the log only. */
export class PostgresError extends Error {
  constructor(
    readonly kind: PostgresErrorKind,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "PostgresError";
  }
}

const BLOCKED_MESSAGES: Readonly<Record<BlockedHost["reason"], string>> = {
  unresolved: "That host name couldn't be found.",
  blocked: "QueryCast can't connect to that address.",
  private: "This server doesn't allow connections to private network addresses. Use the database's public address.",
};

const TIMED_OUT = `The query took longer than ${STATEMENT_TIMEOUT_MS / 1000} seconds. Narrow your filters or show fewer rows.`;
const TOO_LARGE = "This result is too large to show. Narrow your filters, or show fewer rows, or fewer or shorter fields.";

/** SQLSTATE classes and codes we tell apart; everything else is a generic failure. */
function mapError(error: unknown): PostgresError {
  if (error instanceof PostgresError) return error;
  if (error instanceof BlockedHost) return new PostgresError("blocked_host", BLOCKED_MESSAGES[error.reason]);
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e?.code === "string" ? e.code : "";
  const detail = typeof e?.message === "string" ? e.message : String(error);
  if (code === "28P01" || code === "28000" || /client password must be a non-empty string/i.test(detail)) {
    return new PostgresError("auth_failed", "The server refused the user name or password.", detail);
  }
  if (code === "3D000") return new PostgresError("not_found", "That database doesn't exist on the server.", detail);
  if (code === "42P01" || code === "3F000") return new PostgresError("not_found", "The table or view could not be found.", detail);
  if (code === "42501") return new PostgresError("no_access", "The connected user isn't allowed to read this table.", detail);
  if (code === "57014") {
    return /statement timeout/i.test(detail)
      ? new PostgresError("timeout", TIMED_OUT, detail)
      : new PostgresError("cancelled", "The query was cancelled.", detail);
  }
  if (code === "53300" || code === "53400") return new PostgresError("busy", "The database has no free connections. Try again in a moment.", detail);
  if (code === "57P03") return new PostgresError("unreachable", "The database is starting up or shutting down. Try again in a moment.", detail);
  if (/timeout exceeded when trying to connect/i.test(detail)) {
    return new PostgresError("busy", "The database is busy with other queries from this report. Try again in a moment.", detail);
  }
  if (code.startsWith("42") || code.startsWith("22")) return new PostgresError("invalid_query", "The database couldn't run this query.", detail);
  if (/does not support SSL/i.test(detail)) {
    return new PostgresError("ssl", "This server doesn't accept encrypted connections. Only if the database is on a network you trust, set SSL to Disable, or end the connection URL with ?sslmode=disable.", detail);
  }
  if (/self[-_ ]signed|unable[_ ]to[_ ](?:verify|get)|cert(?:ificate)?[_ ]has[_ ]expired|altname/i.test(`${code} ${detail}`)) {
    return new PostgresError("ssl", "The server's certificate couldn't be verified. Check the host name. If your host signs its own certificates, set SSL to Encrypt only, or end the connection URL with ?sslmode=require.", detail);
  }
  if (/ssl|certificate/i.test(detail)) {
    return new PostgresError("ssl", "The encrypted connection failed. Check the SSL setting (sslmode in a connection URL), or the server's certificate.", detail);
  }
  if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|timeout|terminated|Connection terminated/i.test(detail) || code === "08006" || code === "08001") {
    return new PostgresError("unreachable", "Couldn't reach the database server. Check the host and port, and that it accepts connections from QueryCast.", detail);
  }
  return new PostgresError("error", "The database couldn't complete this request.", detail);
}

const NUMERIC_TYPES = new Set([20, 21, 23, 26, 700, 701, 1700]);

/** `2026-01-02 03:04:05.123456` -> `2026-01-02T03:04:05.123`, the DuckDB result convention. */
function isoDateTime(text: string): string {
  const [base, fraction] = text.replace(/([+-]\d{2}(?::?\d{2}){0,2})$/, "").replace(" ", "T").split(".");
  if (!fraction) return base!;
  const ms = fraction.slice(0, 3).padEnd(3, "0");
  return ms === "000" ? base! : `${base}.${ms}`;
}

/** Values in the shapes DuckDB results have, so charts can't tell the engines apart (`src/data/duckdb.ts`). */
export function decodePgValue(text: unknown, typeId: number): unknown {
  if (text === null || text === undefined) return null;
  if (typeof text !== "string") return text;
  if (NUMERIC_TYPES.has(typeId)) return finiteOrNull(Number(text));
  if (typeId === 16) return text === "t";
  // timestamp, timestamptz (the session is in UTC, so its offset is +00).
  if (typeId === 1114 || typeId === 1184) return isoDateTime(text);
  return text;
}

const RAW_TEXT: pg.CustomTypesConfig = { getTypeParser: () => (value: string) => value };

/** Fetched with one row over `MAX_ROWS`, which only says the result was cut. */
function decodeRows(res: pg.QueryArrayResult): QueryResult {
  const types = res.fields.map((f) => f.dataTypeID);
  const truncated = res.rows.length > MAX_ROWS;
  const rows = res.rows.slice(0, MAX_ROWS).map((row) => row.map((v, i) => decodePgValue(v, types[i]!)));
  return { columns: res.fields.map((f) => f.name), rows, ...(truncated && { truncated }) };
}

const READ_ONLY_TRANSACTION =
  "BEGIN TRANSACTION READ ONLY; " +
  `SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; ` +
  "SET LOCAL TIME ZONE 'UTC'; " +
  // Doubles as text in their shortest exact form, which `round` and `text` read, whatever the role's default.
  "SET LOCAL extra_float_digits = 1; " +
  "SET LOCAL standard_conforming_strings = on";

type LimitedClient = pg.PoolClient & ConnectingClient;
type ClientConfig = pg.ClientConfig & { host: string; port: number };

/** One statement through the extended protocol, which refuses `a; b`. */
const single = (text: string, extra: Partial<pg.QueryArrayConfig> = {}) =>
  ({ text, queryMode: "extended", ...extra }) as pg.QueryConfig & { rowMode?: "array" };

export type RunningQuery = {
  result: Promise<QueryResult>;
  /** Asks the server to stop the statement; its connection is freed only once it has stopped. */
  cancel(): void;
};

export type PostgresPools = {
  readonly privateNetworks: PrivateNetworks;
  /** Runs `sql` read-only; the rows are capped at `MAX_ROWS`. */
  run(key: string, connection: PostgresConnectionInput, sql: string): RunningQuery;
  /** A short read-only session for setup: listing tables, reading a table's columns. */
  withSession<T>(key: string, connection: PostgresConnectionInput, use: (session: PostgresSession) => Promise<T>): Promise<T>;
  /** Closes the pool for `key` once its running statements finish. */
  discard(key: string): Promise<void>;
  close(): Promise<void>;
};

export type PostgresSession = {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
};

/** What each connection has sent for its current statement, or while connecting, and their running sum. */
const received = new Map<ConnectingClient, number>();
let totalReceived = 0;

function forget(client: ConnectingClient): void {
  const sent = received.get(client);
  if (sent === undefined) return;
  received.delete(client);
  totalReceived -= sent;
}

function reset(client: ConnectingClient): void {
  const sent = received.get(client);
  if (sent === undefined) return;
  totalReceived -= sent;
  received.set(client, 0);
}

const MESSAGE_OVERHEAD_BYTES = 256;
const FIELD_OVERHEAD_BYTES = 16;

class ConnectingClient extends pg.Client {
  private closedFor: PostgresError | null = null;

  constructor(config?: pg.ClientConfig) {
    // pg-pool hides the password from spreads (it isn't enumerable). A function, because pg replaces an empty password
    // with this server's own PGPASSWORD or ~/.pgpass entry, which must never go to a host an editor chose.
    const password = config?.password;
    super({ ...config, password: () => (typeof password === "string" ? password : ""), connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
    // The statement's own promise reports it. Unhandled, a connection lost while in use would end the process.
    this.on("error", () => undefined);
    received.set(this, 0);
    const { connection } = this;
    const count = () => connection.stream.on("data", (chunk: Buffer) => this.receive(chunk.byteLength));
    if (config?.ssl) connection.once("sslconnect", count);
    else count();
    // Tiny rows take far more memory here than on the wire.
    connection.on("message", ({ fields }: { fields?: unknown[] }) => this.receive(MESSAGE_OVERHEAD_BYTES + (fields?.length ?? 0) * FIELD_OVERHEAD_BYTES));
    connection.once("end", () => forget(this));
  }

  private receive(bytes: number): void {
    const before = received.get(this);
    if (before === undefined) return;
    const total = before + bytes;
    received.set(this, total);
    totalReceived += bytes;
    if (total > MAX_RESULT_BYTES) return this.close(new PostgresError("too_large", TOO_LARGE));
    if (totalReceived <= MAX_RECEIVING_BYTES) return;
    let largest: ConnectingClient | undefined;
    let most = -1;
    for (const [client, sent] of received) {
      if (sent > most) {
        most = sent;
        largest = client;
      }
    }
    largest?.close(new PostgresError("busy", "The server is busy with other large results. Try again in a moment."));
  }

  private close(reason: PostgresError): void {
    this.closedFor ??= reason;
    forget(this);
    this.connection.stream.destroy();
  }

  /** Runs `use` on this connection, and closes it if the server doesn't answer in time. */
  async limited<T>(use: () => Promise<T>, timeoutMs = ANSWER_TIMEOUT_MS): Promise<T> {
    // A closed connection still gets a ROLLBACK; `reset` ignores it so its buffers aren't held for good.
    reset(this);
    const timer = setTimeout(() => this.close(new PostgresError("timeout", TIMED_OUT)), timeoutMs);
    try {
      const result = await use();
      // The last of what was too much can arrive with the end of the answer.
      if (this.closedFor) throw this.closedFor;
      return result;
    } catch (error) {
      throw this.closedFor ?? error;
    } finally {
      clearTimeout(timer);
      reset(this);
    }
  }
}

/** The protocol's CancelRequest, keyed by the backend's id and secret, on a connection of its own. Best effort. */
function sendCancelRequest(config: ClientConfig, client: pg.PoolClient): void {
  const { processID, secretKey } = client as unknown as { processID: number | null; secretKey: number | null };
  if (processID === null || secretKey === null) return;
  const packet = Buffer.alloc(16);
  packet.writeInt32BE(16, 0);
  packet.writeInt32BE(80877102, 4);
  packet.writeInt32BE(processID, 8);
  packet.writeInt32BE(secretKey, 12);
  const socket = connect({ host: config.host, port: config.port });
  socket.on("error", () => undefined);
  socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy());
  socket.end(packet);
}

export type PoolOptions = { privateNetworks: PrivateNetworks; resolve?: Resolve };

/** One pool per stored connection (its key changes whenever the connection's details do), least recently used closed first. */
export function createPostgresPools(options: PoolOptions): PostgresPools {
  /** `connecting`: statements between finding this pool and getting one of its clients (or failing to). */
  type Entry = { pool: pg.Pool; config: ClientConfig; madeAtMs: number; connecting: number; whenIdle: (() => void) | null };
  const pools = new Map<string, Entry>();
  const opening = new Map<string, Promise<Entry>>();

  /** New statements get a new pool; this one ends once no statement is still connecting, since pg-pool's end() strands them. */
  function retire(key: string): Promise<void> {
    const entry = pools.get(key);
    if (!entry) return Promise.resolve();
    pools.delete(key);
    return new Promise((resolve) => {
      entry.whenIdle = () => {
        entry.whenIdle = null;
        entry.pool.end().then(
          () => resolve(),
          () => resolve(),
        );
      };
      if (entry.connecting === 0) entry.whenIdle();
    });
  }

  function poolFor(key: string, connection: PostgresConnectionInput): Promise<Entry> {
    const existing = pools.get(key);
    if (existing && Date.now() - existing.madeAtMs < POOL_TTL_MS) {
      pools.delete(key);
      pools.set(key, existing);
      return Promise.resolve(existing);
    }
    // Statements that arrive while the host resolves share the one pool it makes, so POOL_MAX holds.
    let pending = opening.get(key);
    if (!pending) {
      if (existing) void retire(key);
      pending = openPool(key, connection).finally(() => opening.delete(key));
      opening.set(key, pending);
    }
    return pending;
  }

  async function openPool(key: string, connection: PostgresConnectionInput): Promise<Entry> {
    const address = await resolveAllowedAddress(connection.host, options.privateNetworks, options.resolve);
    const config: ClientConfig = {
      host: address,
      port: connection.port,
      database: connection.database,
      user: connection.user,
      password: connection.password,
      // The address is pinned, so the certificate is checked against the name the owner typed.
      ssl:
        connection.sslmode === "disable"
          ? false
          : { rejectUnauthorized: connection.sslmode === "verify-full", ...(isIP(connection.host) === 0 && { servername: connection.host }) },
      application_name: "querycast",
    };
    const pool = new pg.Pool({ ...config, Client: ConnectingClient, connectionTimeoutMillis: QUEUE_WAIT_MS, max: POOL_MAX, idleTimeoutMillis: POOL_IDLE_MS });
    // An idle client whose server went away must not take the process with it.
    pool.on("error", () => undefined);
    const entry: Entry = { pool, config, madeAtMs: Date.now(), connecting: 0, whenIdle: null };
    pools.set(key, entry);
    while (pools.size > MAX_POOLS) void retire(pools.keys().next().value!);
    return entry;
  }

  /** A pool that couldn't connect is dropped, so the next attempt resolves the host again. */
  async function checkout(key: string, connection: PostgresConnectionInput) {
    const entry = await poolFor(key, connection);
    entry.connecting += 1;
    try {
      return { client: (await entry.pool.connect()) as LimitedClient, config: entry.config };
    } catch (error) {
      if (pools.get(key) === entry && entry.pool.totalCount === 0) void retire(key);
      throw error;
    } finally {
      entry.connecting -= 1;
      if (entry.connecting === 0) entry.whenIdle?.();
    }
  }

  async function begin(client: pg.PoolClient): Promise<void> {
    await client.query(READ_ONLY_TRANSACTION);
    const version = await client.query<{ v: string }>("SELECT current_setting('server_version_num') AS v");
    if (Number(version.rows[0]?.v) < MIN_SERVER_VERSION) {
      throw new PostgresError("version", "QueryCast needs PostgreSQL 16 or later.");
    }
  }

  /** Rolls back and returns the client; one that failed mid-conversation is closed instead. */
  async function finish(client: LimitedClient): Promise<void> {
    let broken = false;
    // A server that answers is quick to roll back, and the statement has already had its time.
    await client.limited(() => client.query("ROLLBACK"), CONNECT_TIMEOUT_MS).catch(() => {
      broken = true;
    });
    client.release(broken || undefined);
  }

  return {
    privateNetworks: options.privateNetworks,

    run(key, connection, sql) {
      let cancelled = false;
      let active: { client: pg.PoolClient; config: ClientConfig } | null = null;
      const result = (async () => {
        if (!/^\s*(SELECT|WITH)\b/i.test(sql)) throw new PostgresError("invalid_query", "Only queries QueryCast builds can run.");
        const checkedOut = await checkout(key, connection).catch((e: unknown) => {
          throw mapError(e);
        });
        const { client } = checkedOut;
        try {
          return await client.limited(async () => {
            await begin(client);
            if (cancelled) throw new PostgresError("cancelled", "The query was cancelled.");
            active = checkedOut;
            await client.query(single(`DECLARE querycast_rows NO SCROLL CURSOR FOR ${sql}`));
            const res = await client.query(single(`FETCH FORWARD ${MAX_ROWS + 1} FROM querycast_rows`, { rowMode: "array", types: RAW_TEXT }));
            return decodeRows(res as unknown as pg.QueryArrayResult);
          });
        } catch (e) {
          throw mapError(e);
        } finally {
          active = null;
          await finish(client);
        }
      })();
      return {
        result,
        cancel() {
          cancelled = true;
          if (active) sendCancelRequest(active.config, active.client);
        },
      };
    },

    async withSession(key, connection, use) {
      const { client } = await checkout(key, connection).catch((e: unknown) => {
        throw mapError(e);
      });
      try {
        return await client.limited(async () => {
          await begin(client);
          return use({
            async query(text, values) {
              const res = await client.query(single(text, { rowMode: "array", types: RAW_TEXT, ...(values && { values }) }));
              return decodeRows(res as unknown as pg.QueryArrayResult);
            },
          });
        });
      } catch (e) {
        throw mapError(e);
      } finally {
        await finish(client);
      }
    },

    discard: retire,

    async close() {
      await Promise.allSettled(opening.values());
      await Promise.all([...pools.keys()].map(retire));
    },
  };
}

export type PostgresRelation = { schema: string; name: string; kind: "table" | "view" };

const RELATION_KINDS: Readonly<Record<string, PostgresRelation["kind"]>> = { r: "table", p: "table", f: "table", v: "view", m: "view" };

/** Tables and views the user may read, outside the system schemas. */
export async function listRelations(session: PostgresSession): Promise<PostgresRelation[]> {
  const res = await session.query(
    "SELECT n.nspname, c.relname, c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
      "WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm') AND NOT c.relispartition " +
      "AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%' " +
      "AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT') " +
      "ORDER BY n.nspname = 'public' DESC, n.nspname, c.relname LIMIT 2000",
  );
  return res.rows.map(([schema, name, kind]) => ({ schema: String(schema), name: String(name), kind: RELATION_KINDS[String(kind)] ?? "table" }));
}

export type SkippedPostgresColumn = { name: string; type: string };

/** By the base type's category (`pg_type.typcategory`); a domain counts as its base type. */
function fieldTypeOf(category: string, typeName: string): FieldType | null {
  if (typeName === "money") return "text";
  if (category === "N") return "number";
  if (category === "B") return "boolean";
  if (typeName === "date" || typeName === "timestamp without time zone" || typeName === "timestamp with time zone") return "date";
  if (category === "A" || category === "C" || category === "G" || category === "R" || category === "P" || category === "X") return null;
  return "text";
}

export type PostgresTableColumns = { fields: Field[]; skipped: SkippedPostgresColumn[]; rowEstimate: number | null; kind: PostgresRelation["kind"] };

export async function describeRelation(session: PostgresSession, schema: string, table: string): Promise<PostgresTableColumns> {
  const relation = await session.query(
    "SELECT c.oid, c.relkind, c.reltuples FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
      "WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'f', 'v', 'm')",
    [schema, table],
  );
  const row = relation.rows[0];
  if (!row) throw new PostgresError("not_found", "The table or view could not be found.");
  const [oid, relkind, reltuples] = row;
  const columns = await session.query(
    "SELECT a.attname, format_type(b.oid, NULL), b.typcategory, col_description(a.attrelid, a.attnum) " +
      "FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid = a.atttypid " +
      "JOIN pg_catalog.pg_type b ON b.oid = CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END " +
      "WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
    [oid],
  );
  const fields: Field[] = [];
  const skipped: SkippedPostgresColumn[] = [];
  for (const [rawName, rawType, rawCategory, rawDescription] of columns.rows) {
    const name = String(rawName);
    const nativeType = String(rawType);
    const type = fieldTypeOf(String(rawCategory), nativeType);
    if (!type) {
      skipped.push({ name, type: nativeType });
      continue;
    }
    fields.push({
      id: name,
      sourceName: name,
      name,
      type,
      role: type === "number" ? "metric" : "dimension",
      nativeType,
      ...(type === "number" && { defaultAgg: "sum" as const }),
      ...(typeof rawDescription === "string" && rawDescription && { description: rawDescription.slice(0, 500) }),
    });
  }
  const estimate = Number(reltuples);
  return {
    fields,
    skipped,
    rowEstimate: Number.isFinite(estimate) && estimate >= 0 ? Math.round(estimate) : null,
    kind: RELATION_KINDS[String(relkind)] ?? "table",
  };
}
