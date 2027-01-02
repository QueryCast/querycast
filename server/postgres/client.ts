/**
 * Talks to an editor's Postgres server. Every statement runs in a READ ONLY transaction with a statement timeout and the
 * UTC time zone, through the extended protocol (one statement, never a `;`-joined list), and only through a cursor that
 * stops after `MAX_ROWS`. Connections go to the address `live/network.ts` allowed. The server at that address may be
 * hostile and ignore all of it, so this side also closes a connection that takes too long or sends too much.
 */
import { connect, isIP } from "node:net";
import { connect as connectTls } from "node:tls";
import pg from "pg";
import type { Field, FieldType } from "../../src/document/types";
import type { LiveRelation, SkippedColumn } from "../../src/data/liveSources";
import type { PostgresConnectionInput } from "../../src/data/postgres";
import { LIVE_RESULT_ROWS, finiteOrNull, isoDateTime, type QueryResult } from "../../src/query/result";
import { blockedHostError, ConnectionError } from "../live/connectionError";
import { BlockedHost, resolveAllowedAddress, type PrivateNetworks, type Resolve } from "../live/network";
import { createReceiver } from "../live/receiveBudget";
import { closeOnMalformed } from "./protocol";

/** How long a statement told to stop may take over it, on a server that isn't known to honour a cancel. */
const STOP_GRACE_MS = 5_000;
export const STATEMENT_TIMEOUT_MS = 60_000;
export const MAX_ROWS = LIVE_RESULT_ROWS;
export const PREVIEW_ROWS = 20;
const CONNECT_TIMEOUT_MS = 10_000;
/** A server that enforces the statement timeout answers before this. */
const ANSWER_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + CONNECT_TIMEOUT_MS;
/** Per connection: the most statements one Postgres server sees from this instance at once. The rest queue. */
const POOL_MAX = 5;
/** A queued statement waits for a free connection at most this long: long enough for a running one to time out. */
const QUEUE_WAIT_MS = STATEMENT_TIMEOUT_MS + CONNECT_TIMEOUT_MS;
const POOL_IDLE_MS = 30_000;
/** A pool connects to the address its host resolved to when it was made; a newer one resolves again (failovers move it). */
const POOL_TTL_MS = 5 * 60_000;
const MAX_POOLS = 50;
const MIN_SERVER_VERSION = 160_000;

const TIMED_OUT = `The query took longer than ${STATEMENT_TIMEOUT_MS / 1000} seconds. Narrow your filters or show fewer rows.`;
const TOO_LARGE = "This result is too large to show. Narrow your filters, or show fewer rows, or fewer or shorter fields.";

/** SQLSTATE classes and codes we tell apart; everything else is a generic failure. */
function mapPostgresError(error: unknown): ConnectionError {
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e?.code === "string" ? e.code : "";
  const detail = typeof e?.message === "string" ? e.message : String(error);
  if (code === "28P01" || code === "28000" || /client password must be a non-empty string/i.test(detail)) {
    return new ConnectionError("auth_failed", "The server refused the user name or password.", detail);
  }
  if (code === "3D000") return new ConnectionError("not_found", "That database doesn't exist on the server.", detail);
  if (code === "42P01" || code === "3F000") return new ConnectionError("not_found", "The table or view could not be found.", detail);
  if (code === "42501") return new ConnectionError("no_access", "The connected user isn't allowed to read this table.", detail);
  if (code === "57014") {
    return /statement timeout/i.test(detail)
      ? new ConnectionError("timeout", TIMED_OUT, detail)
      : new ConnectionError("cancelled", "The query was cancelled.", detail);
  }
  if (code === "53300" || code === "53400") return new ConnectionError("busy", "The database has no free connections. Try again in a moment.", detail);
  if (code === "57P03") return new ConnectionError("unreachable", "The database is starting up or shutting down. Try again in a moment.", detail);
  if (/timeout exceeded when trying to connect/i.test(detail)) {
    return new ConnectionError("busy", "The database is busy with other queries from this report. Try again in a moment.", detail);
  }
  if (code.startsWith("42") || code.startsWith("22")) return new ConnectionError("invalid_query", "The database couldn't run this query.", detail);
  if (/does not support SSL/i.test(detail)) {
    return new ConnectionError("ssl", "This server doesn't accept encrypted connections. Only if the database is on a network you trust, set SSL to Disable, or end the connection URL with ?sslmode=disable.", detail);
  }
  if (/self[-_ ]signed|unable[_ ]to[_ ](?:verify|get)|cert(?:ificate)?[_ ]has[_ ]expired|altname/i.test(`${code} ${detail}`)) {
    return new ConnectionError("ssl", "The server's certificate couldn't be verified. Check the host name. If your host signs its own certificates, add the right CA certificate. If you can't get it, set SSL to Encrypt only, or end the connection URL with ?sslmode=require.", detail);
  }
  if (/ssl|certificate/i.test(detail)) {
    return new ConnectionError("ssl", "The encrypted connection failed. Check the SSL setting (sslmode in a connection URL), or the server's certificate.", detail);
  }
  if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|timeout|terminated|Connection terminated/i.test(detail) || code === "08006" || code === "08001") {
    return new ConnectionError("unreachable", "Couldn't reach the database server. Check the host and port, and that it accepts connections from QueryCast.", detail);
  }
  return new ConnectionError("error", "The database couldn't complete this request.", detail);
}

const NUMERIC_TYPES = new Set([20, 21, 23, 26, 700, 701, 1700]);

/** Values in the shapes DuckDB results have, so charts can't tell the engines apart (`src/data/duckdb.ts`). */
export function decodePgValue(text: unknown, typeId: number): unknown {
  if (text === null || text === undefined) return null;
  if (typeof text !== "string") return text;
  if (NUMERIC_TYPES.has(typeId)) return finiteOrNull(Number(text));
  if (typeId === 16) return text === "t" || text === "true";
  // timestamp, timestamptz (the session is in UTC, so its offset is +00).
  if (typeId === 1114 || typeId === 1184) return isoDateTime(text);
  return text;
}

const RAW_TEXT: pg.CustomTypesConfig = { getTypeParser: () => (value: string) => value };

/** Fetched with one row over `MAX_ROWS`, which only says the result was cut. `timestampType`: one the server has besides PostgreSQL's own. */
export function decodeRows(res: pg.QueryArrayResult, timestampType?: number): QueryResult {
  const types = res.fields.map((f) => (f.dataTypeID === timestampType ? 1114 : f.dataTypeID));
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

/** What differs between databases that speak PostgreSQL's protocol. */
export type PgServer<Connection> = {
  host(connection: Connection): string;
  /** Without the host: connections go to its checked address. */
  config(connection: Connection): Omit<ClientConfig, "host">;
  /** Opens the read-only transaction each statement runs in. */
  begin(client: pg.PoolClient): Promise<void>;
  /** Runs one planner-built statement for at most `MAX_ROWS + 1` rows. */
  read(client: pg.PoolClient, sql: string): Promise<QueryResult>;
  mapError(error: unknown): ConnectionError;
  /**
   * True when the server has no statement timeout: this side cancels at the limit, over TLS as the server takes nothing
   * else, and closes a connection whose statement doesn't stop.
   */
  stopsHere?: boolean;
  /** The server's number for a timestamp type PostgreSQL lacks. */
  timestampType?: number;
};

/** One statement through the extended protocol, which refuses `a; b`. */
const single = (text: string, extra: Partial<pg.QueryArrayConfig> = {}) =>
  ({ text, queryMode: "extended", ...extra }) as pg.QueryConfig & { rowMode?: "array" };

export async function readRows(client: pg.PoolClient, text: string, { values, timestampType }: { values?: unknown[]; timestampType?: number } = {}): Promise<QueryResult> {
  const res = await client.query(single(text, { rowMode: "array", types: RAW_TEXT, ...(values && { values }) }));
  return decodeRows(res as unknown as pg.QueryArrayResult, timestampType);
}

export type RunningQuery = {
  result: Promise<QueryResult>;
  /** Asks the server to stop the statement; its connection is freed only once it has stopped. */
  cancel(): void;
};

export type PgPools<Connection> = {
  readonly privateNetworks: PrivateNetworks;
  /** Runs `sql` read-only; the rows are capped at `MAX_ROWS`. */
  run(key: string, connection: Connection, sql: string): RunningQuery;
  /** A short read-only session for setup: listing tables, reading a table's columns. */
  withSession<T>(key: string, connection: Connection, use: (session: PostgresSession) => Promise<T>): Promise<T>;
  /** Closes the pool for `key` once its running statements finish. */
  discard(key: string): Promise<void>;
  close(): Promise<void>;
};

export type PostgresPools = PgPools<PostgresConnectionInput>;

export type PostgresSession = {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
};

const MESSAGE_OVERHEAD_BYTES = 256;
const FIELD_OVERHEAD_BYTES = 16;

class ConnectingClient extends pg.Client {
  private closedFor: ConnectionError | null = null;
  private readonly receiver = createReceiver((reason) =>
    this.close(reason === "too_large" ? new ConnectionError("too_large", TOO_LARGE) : new ConnectionError("busy", "The server is busy with other large results. Try again in a moment.")),
  );

  constructor(config?: pg.ClientConfig) {
    // pg-pool hides the password from spreads (it isn't enumerable). A function, because pg replaces an empty password
    // with this server's own PGPASSWORD or ~/.pgpass entry, which must never go to a host an editor chose.
    const password = config?.password;
    super({ ...config, password: () => (typeof password === "string" ? password : ""), connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
    // The statement's own promise reports it. Unhandled, a connection lost while in use would end the process.
    this.on("error", () => undefined);
    const { connection } = this;
    closeOnMalformed(connection);
    const count = () => connection.stream.on("data", (chunk: Buffer) => this.receiver.receive(chunk.byteLength));
    if (config?.ssl) connection.once("sslconnect", count);
    else count();
    // Tiny rows take far more memory here than on the wire.
    connection.on("message", ({ fields }: { fields?: unknown[] }) => this.receiver.receive(MESSAGE_OVERHEAD_BYTES + (fields?.length ?? 0) * FIELD_OVERHEAD_BYTES));
    connection.once("end", () => this.receiver.end());
  }

  close(reason: ConnectionError): void {
    this.closedFor ??= reason;
    this.receiver.end();
    this.connection.stream.destroy();
  }

  /** Runs `use` on this connection, and closes it if the server doesn't answer in time. */
  async limited<T>(use: () => Promise<T>, timeoutMs = ANSWER_TIMEOUT_MS): Promise<T> {
    // A closed connection still gets a ROLLBACK; its receiver has ended, so that isn't counted.
    this.receiver.reset();
    const timer = setTimeout(() => this.close(new ConnectionError("timeout", TIMED_OUT)), timeoutMs);
    try {
      const result = await use();
      // The last of what was too much can arrive with the end of the answer.
      if (this.closedFor) throw this.closedFor;
      return result;
    } catch (error) {
      throw this.closedFor ?? error;
    } finally {
      clearTimeout(timer);
      this.receiver.reset();
    }
  }
}

/** The protocol's CancelRequest, keyed by the backend's id and secret, on a connection of its own. Best effort. */
function sendCancelRequest(config: ClientConfig, client: pg.PoolClient, encrypted: boolean): void {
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
  if (!encrypted) {
    socket.end(packet);
    return;
  }
  const sslRequest = Buffer.alloc(8);
  sslRequest.writeInt32BE(8, 0);
  sslRequest.writeInt32BE(80877103, 4);
  socket.write(sslRequest);
  socket.once("data", (answer: Buffer) => {
    if (answer.toString() !== "S") return void socket.destroy();
    const secure = connectTls({ socket, ...(config.ssl as object) }, () => secure.end(packet));
    secure.on("error", () => socket.destroy());
  });
}

/** `stopMs`: for tests of a server that has no statement timeout. */
export type PoolOptions = { privateNetworks: PrivateNetworks; resolve?: Resolve; stopMs?: { statement: number; grace: number } };

async function beginPostgres(client: pg.PoolClient): Promise<void> {
  await client.query(READ_ONLY_TRANSACTION);
  const version = await client.query<{ v: string }>("SELECT current_setting('server_version_num') AS v");
  if (Number(version.rows[0]?.v) < MIN_SERVER_VERSION) {
    throw new ConnectionError("version", "QueryCast needs PostgreSQL 16 or later.");
  }
}

const POSTGRES: PgServer<PostgresConnectionInput> = {
  host: (connection) => connection.host,
  config: ({ host, port, database, user, password, sslmode, caCert }) => ({
    port,
    database,
    user,
    password,
    // The address is pinned, so the certificate is checked against the name the owner typed.
    ssl: sslmode === "disable" ? false : { rejectUnauthorized: sslmode === "verify-full", ...(caCert && { ca: caCert }), ...(isIP(host) === 0 && { servername: host }) },
  }),
  begin: beginPostgres,
  async read(client, sql) {
    await client.query(single(`DECLARE querycast_rows NO SCROLL CURSOR FOR ${sql}`));
    return readRows(client, `FETCH FORWARD ${MAX_ROWS + 1} FROM querycast_rows`);
  },
  mapError: mapPostgresError,
};

export const createPostgresPools = (options: PoolOptions): PostgresPools => createPgPools(options, POSTGRES);

/** One pool per stored connection (its key changes whenever the connection's details do), least recently used closed first. */
export function createPgPools<Connection>(options: PoolOptions, server: PgServer<Connection>): PgPools<Connection> {
  const stopsHere = server.stopsHere === true;
  const stopMs = options.stopMs ?? { statement: STATEMENT_TIMEOUT_MS, grace: STOP_GRACE_MS };
  function mapError(error: unknown): ConnectionError {
    if (error instanceof ConnectionError) return error;
    return error instanceof BlockedHost ? blockedHostError(error) : server.mapError(error);
  }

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

  function poolFor(key: string, connection: Connection): Promise<Entry> {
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

  async function openPool(key: string, connection: Connection): Promise<Entry> {
    const address = await resolveAllowedAddress(server.host(connection), options.privateNetworks, options.resolve);
    const config: ClientConfig = { ...server.config(connection), host: address, application_name: "querycast" };
    const pool = new pg.Pool({ ...config, Client: ConnectingClient, connectionTimeoutMillis: QUEUE_WAIT_MS, max: POOL_MAX, idleTimeoutMillis: POOL_IDLE_MS });
    // An idle client whose server went away must not take the process with it.
    pool.on("error", () => undefined);
    const entry: Entry = { pool, config, madeAtMs: Date.now(), connecting: 0, whenIdle: null };
    pools.set(key, entry);
    while (pools.size > MAX_POOLS) void retire(pools.keys().next().value!);
    return entry;
  }

  /** A pool that couldn't connect is dropped, so the next attempt resolves the host again. */
  async function checkout(key: string, connection: Connection) {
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

  /** Rolls back and returns the client; one that failed mid-conversation is closed instead. */
  async function finish(client: LimitedClient, broken = false): Promise<void> {
    // A server that answers is quick to roll back, and the statement has already had its time.
    await client.limited(() => client.query("ROLLBACK"), CONNECT_TIMEOUT_MS).catch(() => {
      broken = true;
    });
    client.release(broken || undefined);
  }

  return {
    privateNetworks: options.privateNetworks,

    run(key, connection, sql) {
      let stopped = null as ConnectionError | null;
      let limit: NodeJS.Timeout | undefined;
      let grace: NodeJS.Timeout | undefined;
      let active: { client: LimitedClient; config: ClientConfig } | null = null;
      const stop = (reason: ConnectionError) => {
        stopped ??= reason;
        if (!active) return;
        const { client, config } = active;
        sendCancelRequest(config, client, stopsHere);
        if (stopsHere) grace ??= setTimeout(() => client.close(reason), stopMs.grace);
      };
      const result = (async () => {
        if (!/^\s*(SELECT|WITH)\b/i.test(sql)) throw new ConnectionError("invalid_query", "Only queries QueryCast builds can run.");
        const checkedOut = await checkout(key, connection).catch((e: unknown) => {
          throw mapError(e);
        });
        const { client } = checkedOut;
        try {
          return await client.limited(async () => {
            await server.begin(client);
            if (stopped) throw stopped;
            active = checkedOut;
            if (stopsHere) limit = setTimeout(() => stop(new ConnectionError("timeout", TIMED_OUT)), stopMs.statement);
            return server.read(client, sql);
          });
        } catch (e) {
          const error = mapError(e);
          throw stopsHere && stopped ? new ConnectionError(stopped.kind, stopped.message, error.detail) : error;
        } finally {
          active = null;
          clearTimeout(limit);
          clearTimeout(grace);
          // A cancel that arrives late would stop the connection's next statement.
          await finish(client, stopsHere && stopped !== null);
        }
      })();
      return {
        result,
        cancel: () => stop(new ConnectionError("cancelled", "The query was cancelled.")),
      };
    },

    async withSession(key, connection, use) {
      const { client } = await checkout(key, connection).catch((e: unknown) => {
        throw mapError(e);
      });
      try {
        return await client.limited(async () => {
          await server.begin(client);
          return use({ query: (text, values) => readRows(client, text, { values, timestampType: server.timestampType }) });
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

const RELATION_KINDS: Readonly<Record<string, LiveRelation["kind"]>> = { r: "table", p: "table", f: "table", v: "view", m: "view" };

/** Tables and views the user may read, outside the system schemas. */
export async function listRelations(session: PostgresSession): Promise<LiveRelation[]> {
  const res = await session.query(
    "SELECT n.nspname, c.relname, c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
      "WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm') AND NOT c.relispartition " +
      "AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%' " +
      "AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT') " +
      "ORDER BY n.nspname = 'public' DESC, n.nspname, c.relname LIMIT 2000",
  );
  return res.rows.map(([schema, name, kind]) => ({ schema: String(schema), name: String(name), kind: RELATION_KINDS[String(kind)] ?? "table" }));
}

/** By the base type's category (`pg_type.typcategory`); a domain counts as its base type. */
function fieldTypeOf(category: string, typeName: string): FieldType | null {
  if (typeName === "money") return "text";
  if (category === "N") return "number";
  if (category === "B") return "boolean";
  if (typeName === "date" || typeName === "timestamp without time zone" || typeName === "timestamp with time zone") return "date";
  if (category === "A" || category === "C" || category === "G" || category === "R" || category === "P" || category === "X") return null;
  return "text";
}

export type PostgresTableColumns = { fields: Field[]; skipped: SkippedColumn[]; rowEstimate: number | null; kind: LiveRelation["kind"] };

export async function describeRelation(session: PostgresSession, schema: string, table: string): Promise<PostgresTableColumns> {
  const relation = await session.query(
    "SELECT c.oid, c.relkind, c.reltuples FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
      "WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'f', 'v', 'm')",
    [schema, table],
  );
  const row = relation.rows[0];
  if (!row) throw new ConnectionError("not_found", "The table or view could not be found.");
  const [oid, relkind, reltuples] = row;
  const columns = await session.query(
    "SELECT a.attname, format_type(b.oid, NULL), b.typcategory, col_description(a.attrelid, a.attnum) " +
      "FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid = a.atttypid " +
      "JOIN pg_catalog.pg_type b ON b.oid = CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END " +
      "WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
    [oid],
  );
  const fields: Field[] = [];
  const skipped: SkippedColumn[] = [];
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
