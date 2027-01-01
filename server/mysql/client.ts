/**
 * Talks to an editor's MySQL server. Every statement runs in a READ ONLY transaction with a time limit and the UTC time
 * zone, one statement at a time, with multiple statements and LOCAL INFILE left out of the handshake. Connections go to
 * the address `live/network.ts` allowed. The server at that address may be hostile and ignore all of it, so this side
 * also closes a connection that takes too long or sends too much.
 */
import { connect } from "node:net";
import mysql from "mysql2";
import type { DatabaseLogin } from "../../src/data/databaseLogin";
import type { LiveRelation, SkippedColumn } from "../../src/data/liveSources";
import type { Field, FieldType } from "../../src/document/types";
import { mysqlDialect } from "../../src/query/mysqlDialect";
import { finiteOrNull, isoDateTime, LIVE_RESULT_ROWS, type QueryResult } from "../../src/query/result";
import { blockedHostError, ConnectionError } from "../live/connectionError";
import { BlockedHost, resolveAllowedAddress, type PrivateNetworks, type Resolve } from "../live/network";
import { createReceiver } from "../live/receiveBudget";

export const STATEMENT_TIMEOUT_MS = 60_000;
export const MAX_ROWS = LIVE_RESULT_ROWS;
export const PREVIEW_ROWS = 20;
const CONNECT_TIMEOUT_MS = 10_000;
/** A server that enforces the time limit answers before this. */
const ANSWER_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + CONNECT_TIMEOUT_MS;
/** Per saved connection: the most statements one MySQL server sees from this instance at once. The rest queue. */
const POOL_MAX = 5;
const QUEUE_WAIT_MS = STATEMENT_TIMEOUT_MS + CONNECT_TIMEOUT_MS;
const POOL_IDLE_MS = 30_000;
/** A pool connects to the address its host resolved to when it was made; a newer one resolves again (failovers move it). */
const POOL_TTL_MS = 5 * 60_000;
const MAX_POOLS = 50;
const MAX_PACKET_BYTES = 32 * 1024 * 1024;

const TIMED_OUT = `The query took longer than ${STATEMENT_TIMEOUT_MS / 1000} seconds. Narrow your filters or show fewer rows.`;
const TOO_LARGE = "This result is too large to show. Narrow your filters, or show fewer rows, or fewer or shorter fields.";
const BUSY = "The database is busy with other queries from this report. Try again in a moment.";

const NOT_FOUND = new Set([1051, 1146]);
const AUTH_FAILED = new Set([1045, 1698, 1820, 1862]);
const NO_ACCESS = new Set([1142, 1143, 1227, 1370]);
const TOO_MANY = new Set([1040, 1203, 1226]);
const TIMEOUT = 3024;
const INTERRUPTED = 1317;
const PACKET_TOO_LARGE = 1153;

function mapError(error: unknown): ConnectionError {
  if (error instanceof ConnectionError) return error;
  if (error instanceof BlockedHost) return blockedHostError(error);
  const e = error as { errno?: unknown; code?: unknown; sqlState?: unknown; message?: unknown };
  const errno = typeof e?.errno === "number" ? e.errno : 0;
  const code = typeof e?.code === "string" ? e.code : "";
  const state = typeof e?.sqlState === "string" ? e.sqlState : "";
  const detail = `${code} ${typeof e?.message === "string" ? e.message : String(error)}`.trim();
  if (AUTH_FAILED.has(errno)) return new ConnectionError("auth_failed", "The server refused the user name or password.", detail);
  if (code === "AUTH_SWITCH_PLUGIN_ERROR" || errno === 1251) {
    return new ConnectionError("auth_failed", "This user signs in with a method QueryCast doesn't support. Use a user with a MySQL password.", detail);
  }
  if (errno === 1044) return new ConnectionError("no_access", "The connected user isn't allowed to use this database.", detail);
  if (errno === 1049) return new ConnectionError("not_found", "That database doesn't exist on the server.", detail);
  if (NOT_FOUND.has(errno)) return new ConnectionError("not_found", "The table or view could not be found.", detail);
  if (NO_ACCESS.has(errno)) return new ConnectionError("no_access", "The connected user isn't allowed to read this table.", detail);
  if (errno === TIMEOUT) return new ConnectionError("timeout", TIMED_OUT, detail);
  if (errno === INTERRUPTED) return new ConnectionError("cancelled", "The query was cancelled.", detail);
  if (errno === PACKET_TOO_LARGE) return new ConnectionError("too_large", TOO_LARGE, detail);
  if (TOO_MANY.has(errno)) return new ConnectionError("busy", "The database has no free connections. Try again in a moment.", detail);
  if (code === "HANDSHAKE_NO_SSL_SUPPORT") {
    return new ConnectionError("ssl", "This server doesn't accept encrypted connections. Only if the database is on a network you trust, set SSL to Disable.", detail);
  }
  if (/self[-_ ]signed|unable[_ ]to[_ ](?:verify|get)|cert(?:ificate)?[_ ]has[_ ]expired|altname/i.test(detail)) {
    return new ConnectionError("ssl", "The server's certificate couldn't be verified. Check the host name. If your host signs its own certificates, set SSL to Encrypt only.", detail);
  }
  if (code === "HANDSHAKE_SSL_ERROR") {
    return new ConnectionError("ssl", "The encrypted connection failed. Check the SSL setting, or the server's certificate.", detail);
  }
  if (/^(?:ECONN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|PROTOCOL_)/.test(code) || [1053, 1129, 1130].includes(errno)) {
    return new ConnectionError("unreachable", "Couldn't reach the database server. Check the host and port, and that it accepts connections from QueryCast.", detail);
  }
  // 3685 to 3699 are bad regular expressions, which have no SQLSTATE of their own.
  if (/^(?:42|22)/.test(state) || (errno >= 3685 && errno <= 3699)) {
    return new ConnectionError("invalid_query", "The database couldn't run this query.", detail);
  }
  return new ConnectionError("error", "The database couldn't complete this request.", detail);
}

/** Protocol type numbers of whole, decimal and floating-point columns. */
const NUMERIC_TYPES = new Set([0, 1, 2, 3, 4, 5, 8, 9, 13, 246]);
const DATE = 10;
const DATE_TIME_TYPES = new Set([7, 12]);

/** Values in the shapes DuckDB results have. True and false arrive as 1 and 0, which only the planner can tell apart. */
export function decodeMysqlValue(text: string | null, type: number): unknown {
  if (text === null) return null;
  if (NUMERIC_TYPES.has(type)) return finiteOrNull(Number(text));
  // Old tables may hold 0000-00-00, which is no date.
  if ((type === DATE || DATE_TIME_TYPES.has(type)) && text.startsWith("0000-00-00")) return null;
  if (DATE_TIME_TYPES.has(type)) return isoDateTime(text);
  return text;
}

/**
 * Whatever the server's defaults. The `sql_mode` keeps backslash escapes, which `mysqlDialect.literal` writes.
 * MySQL divides whole and decimal numbers, as for an average, to only 4 more decimals unless told otherwise.
 * `sql_select_limit` stops a statement one row over `MAX_ROWS`, which only says the result was cut.
 */
const SESSION =
  "SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci, SESSION sql_mode = '', SESSION time_zone = '+00:00', " +
  `SESSION max_execution_time = ${STATEMENT_TIMEOUT_MS}, SESSION div_precision_increment = 30, SESSION group_concat_max_len = ${MAX_PACKET_BYTES}, SESSION sql_select_limit = ${MAX_ROWS + 1}`;

function checkVersion(version: string): void {
  if (/mariadb/i.test(version)) throw new ConnectionError("version", "This is a MariaDB server. QueryCast needs MySQL 8.0 or later.", version);
  const [major = 0, minor = 0, patch = 0] = version.split(/[.-]/).map(Number);
  // Reading a date with a time zone offset, as the `date` formula does, arrived in 8.0.19.
  if (major < 8 || (major === 8 && minor === 0 && patch < 19)) {
    throw new ConnectionError("version", "QueryCast needs MySQL 8.0 or later (8.0.19 or later of the 8.0 releases).", version);
  }
}

const MESSAGE_OVERHEAD_BYTES = 256;
const FIELD_OVERHEAD_BYTES = 16;

/** The parts of a mysql2 connection its types leave out. The dependency is pinned to one version for them. */
type Internals = {
  stream: NodeJS.ReadableStream;
  threadId: number | null;
  startTLS(onSecure: (error?: Error) => void): void;
  handlePacket(packet?: unknown): void;
  _warnPacketsOutOfOrder(): void;
};

type Session = {
  readonly threadId: number | null;
  query(sql: string): Promise<QueryResult>;
  /** Runs `use` on this connection, and closes it if the server doesn't answer in time. */
  limited<T>(use: () => Promise<T>, timeoutMs?: number): Promise<T>;
  readonly closed: boolean;
  onClosed(listener: () => void): void;
  close(): void;
};

function openSession(address: string, login: DatabaseLogin): Session {
  let closedFor: ConnectionError | null = null;
  let closed = false;
  let columns = 0;
  let whenClosed = () => {};
  let stopWaiting: (reason: ConnectionError) => void = () => {};
  const socket = connect({ host: address, port: login.port });
  const connection = mysql.createConnection({
    // The address is pinned, so the certificate is checked against the name the owner typed.
    host: login.host,
    port: login.port,
    stream: () => socket.setNoDelay(true),
    user: login.user,
    password: login.password,
    database: login.database,
    charset: "utf8mb4_0900_ai_ci",
    connectTimeout: CONNECT_TIMEOUT_MS,
    // mysql2 otherwise compiles a row parser from column names, which this server doesn't control.
    disableEval: true,
    rowsAsArray: true,
    typeCast: (field) => field.string("utf8"),
    flags: ["-LOCAL_FILES"],
    maxAllowedPacket: MAX_PACKET_BYTES,
    connectAttributes: { program_name: "querycast" },
    ...(login.sslmode === "disable"
      ? // Without TLS, MySQL's default sign-in first asks for the server's key to encrypt the password with.
        { allowPublicKeyRetrieval: true }
      : { ssl: { rejectUnauthorized: login.sslmode === "verify-full", verifyIdentity: login.sslmode === "verify-full" } }),
  } as mysql.ConnectionOptions);
  const internals = connection as unknown as Internals;

  const receiver = createReceiver((reason) =>
    close(reason === "too_large" ? new ConnectionError("too_large", TOO_LARGE) : new ConnectionError("busy", "The server is busy with other large results. Try again in a moment.")),
  );
  function ended() {
    if (closed) return;
    closed = true;
    receiver.end();
    whenClosed();
    // mysql2 may never settle what was running: not when this side closes, nor after some malformed packets. Its own
    // error, where it has one, comes first.
    setImmediate(() => stopWaiting(closedFor ?? mapError({ code: "PROTOCOL_CONNECTION_LOST" })));
  }
  function close(reason?: ConnectionError) {
    if (reason) closedFor ??= reason;
    connection.destroy();
    socket.destroy();
    ended();
  }

  const count = (chunk: Buffer) => receiver.receive(chunk.byteLength);
  socket.on("data", count);
  const { startTLS, handlePacket } = internals;
  // Once encrypted, only the TLS stream says what arrived.
  internals.startTLS = (onSecure) => {
    startTLS.call(connection, onSecure);
    internals.stream.on("data", count);
  };
  // Tiny rows take far more memory here than on the wire.
  internals.handlePacket = (packet) => {
    if (packet) receiver.receive(MESSAGE_OVERHEAD_BYTES + columns * FIELD_OVERHEAD_BYTES);
    if (closed && packet) return;
    try {
      handlePacket.call(connection, packet);
    } catch (error) {
      // A malformed packet no statement waits for. Left to the socket's event, this could end the process.
      close(mapError(error));
    }
  };
  // mysql2 only prints this, once per packet.
  internals._warnPacketsOutOfOrder = () => close(new ConnectionError("error", "The database couldn't complete this request.", "Packets out of order"));

  // The statement's own promise reports it. Unhandled, a connection lost while in use would end the process.
  connection.on("error", ended);
  connection.on("end", ended);
  socket.on("close", ended);

  return {
    get threadId() {
      return internals.threadId;
    },
    get closed() {
      return closed;
    },
    onClosed(listener) {
      whenClosed = listener;
    },
    close: () => close(),
    query: (sql) =>
      new Promise((resolve, reject) => {
        columns = 0;
        connection
          .query(sql, (error: unknown, rows: unknown, fields?: { name: string; columnType?: number }[]) => {
            if (error) return reject(error);
            if (!fields) return resolve({ columns: [], rows: [] });
            const all = rows as (string | null)[][];
            const types = fields.map((field) => field.columnType ?? -1);
            const truncated = all.length > MAX_ROWS;
            resolve({
              columns: fields.map((field) => field.name),
              rows: all.slice(0, MAX_ROWS).map((row) => row.map((value, i) => decodeMysqlValue(value, types[i]!))),
              ...(truncated && { truncated }),
            });
          })
          .on("fields", (fields: unknown[] | undefined) => {
            columns = fields?.length ?? 0;
          });
      }),
    async limited<T>(use: () => Promise<T>, timeoutMs = ANSWER_TIMEOUT_MS) {
      receiver.reset();
      const timer = setTimeout(() => close(new ConnectionError("timeout", TIMED_OUT)), timeoutMs);
      try {
        const result = await new Promise<T>((resolve, reject) => {
          stopWaiting = reject;
          use().then(resolve, reject);
        });
        // The last of what was too much can arrive with the end of the answer.
        if (closedFor) throw closedFor;
        return result;
      } catch (error) {
        throw closedFor ?? error;
      } finally {
        clearTimeout(timer);
        stopWaiting = () => {};
        receiver.reset();
      }
    },
  };
}

async function openReady(address: string, login: DatabaseLogin): Promise<Session> {
  const session = openSession(address, login);
  try {
    await session.limited(async () => {
      const version = await session.query("SELECT VERSION()");
      checkVersion(String(version.rows[0]?.[0]));
      await session.query(SESSION);
    }, CONNECT_TIMEOUT_MS);
    return session;
  } catch (error) {
    session.close();
    throw error;
  }
}

type Pool = {
  readonly address: string;
  acquire(): Promise<Session>;
  /** `broken`: closed instead of kept. */
  release(session: Session, broken: boolean): void;
  readonly unused: boolean;
  /** Statements already waiting still run. Resolves once every connection is closed. */
  retire(): Promise<void>;
};

function createPool(address: string, login: DatabaseLogin): Pool {
  type Waiter = { resolve(session: Session): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> };
  const idle = new Map<Session, ReturnType<typeof setTimeout>>();
  const waiting: Waiter[] = [];
  let open = 0;
  let whenEmpty: (() => void) | null = null;

  function drop(session: Session) {
    clearTimeout(idle.get(session));
    idle.delete(session);
    session.onClosed(() => {});
    session.close();
    freed();
  }

  /** A place is free: for whoever has waited longest. */
  function freed() {
    open -= 1;
    const next = waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      openOne().then(next.resolve, next.reject);
    } else if (open === 0) whenEmpty?.();
  }

  async function openOne(): Promise<Session> {
    open += 1;
    try {
      return await openReady(address, login);
    } catch (error) {
      freed();
      throw error;
    }
  }

  return {
    address,
    get unused() {
      return open === 0;
    },
    async acquire() {
      for (const [session, timer] of idle) {
        clearTimeout(timer);
        idle.delete(session);
        session.onClosed(() => {});
        return session;
      }
      if (open < POOL_MAX) return openOne();
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            waiting.splice(waiting.indexOf(waiter), 1);
            reject(new ConnectionError("busy", BUSY));
          }, QUEUE_WAIT_MS),
        };
        waiting.push(waiter);
      });
    },
    release(session, broken) {
      if (broken || session.closed) return drop(session);
      const next = waiting.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(session);
        return;
      }
      if (whenEmpty) return drop(session);
      idle.set(session, setTimeout(() => drop(session), POOL_IDLE_MS));
      session.onClosed(() => drop(session));
    },
    retire() {
      return new Promise((resolve) => {
        whenEmpty = resolve;
        if (open === 0) resolve();
        for (const session of [...idle.keys()]) drop(session);
      });
    },
  };
}

export type RunningQuery = {
  result: Promise<QueryResult>;
  /** Asks the server to stop the statement; its connection is freed only once it has stopped. */
  cancel(): void;
};

export type MysqlSession = { query(sql: string): Promise<QueryResult> };

export type MysqlPools = {
  readonly privateNetworks: PrivateNetworks;
  /** Runs `sql` read-only; the rows are capped at `MAX_ROWS`. */
  run(key: string, login: DatabaseLogin, sql: string): RunningQuery;
  /** A short read-only session for setup: listing tables, reading a table's columns. */
  withSession<T>(key: string, login: DatabaseLogin, use: (session: MysqlSession) => Promise<T>): Promise<T>;
  /** Closes the pool for `key` once its running statements finish. */
  discard(key: string): Promise<void>;
  close(): Promise<void>;
};

/** One pool per stored connection (its key changes whenever the login does), least recently used closed first. */
export function createMysqlPools(options: { privateNetworks: PrivateNetworks; resolve?: Resolve }): MysqlPools {
  const pools = new Map<string, { pool: Pool; madeAtMs: number }>();
  const opening = new Map<string, Promise<Pool>>();

  function retire(key: string): Promise<void> {
    const entry = pools.get(key);
    pools.delete(key);
    return entry ? entry.pool.retire() : Promise.resolve();
  }

  function poolFor(key: string, login: DatabaseLogin): Promise<Pool> {
    const existing = pools.get(key);
    if (existing && Date.now() - existing.madeAtMs < POOL_TTL_MS) {
      pools.delete(key);
      pools.set(key, existing);
      return Promise.resolve(existing.pool);
    }
    // Statements that arrive while the host resolves share the one pool it makes, so POOL_MAX holds.
    let pending = opening.get(key);
    if (!pending) {
      if (existing) void retire(key);
      pending = openPool(key, login).finally(() => opening.delete(key));
      opening.set(key, pending);
    }
    return pending;
  }

  async function openPool(key: string, login: DatabaseLogin): Promise<Pool> {
    const pool = createPool(await resolveAllowedAddress(login.host, options.privateNetworks, options.resolve), login);
    pools.set(key, { pool, madeAtMs: Date.now() });
    while (pools.size > MAX_POOLS) void retire(pools.keys().next().value!);
    return pool;
  }

  /** Runs `use` in a read-only transaction. `onReady` gets the connection once its statement can be stopped. */
  async function transact<T>(key: string, login: DatabaseLogin, use: (session: Session, pool: Pool) => Promise<T>, mustClose = () => false): Promise<T> {
    let pool: Pool | null = null;
    let session: Session | null = null;
    let finished = false;
    try {
      pool = await poolFor(key, login);
      session = await pool.acquire();
      const held = session;
      const from = pool;
      const result = await held.limited(async () => {
        await held.query("START TRANSACTION READ ONLY");
        return use(held, from);
      });
      finished = true;
      return result;
    } catch (error) {
      // A pool that couldn't connect is dropped, so the next attempt resolves the host again.
      if (pool && !session && pool.unused && pools.get(key)?.pool === pool) void retire(key);
      throw mapError(error);
    } finally {
      if (pool && session) {
        const held = session;
        const kept = finished && !mustClose() && (await held.limited(() => held.query("ROLLBACK"), CONNECT_TIMEOUT_MS).then(() => true, () => false));
        pool.release(held, !kept || mustClose());
      }
    }
  }

  /** On a connection of its own. Best effort. */
  async function kill(address: string, login: DatabaseLogin, threadId: number): Promise<void> {
    const session = openSession(address, login);
    await session.limited(() => session.query(`KILL QUERY ${threadId}`), CONNECT_TIMEOUT_MS).catch(() => undefined);
    session.close();
  }

  return {
    privateNetworks: options.privateNetworks,

    run(key, login, sql) {
      let cancelled = false;
      let stop: (() => void) | null = null;
      const result = (async () => {
        if (!/^\s*(SELECT|WITH)\b/i.test(sql)) throw new ConnectionError("invalid_query", "Only queries QueryCast builds can run.");
        return transact(
          key,
          login,
          async (session, pool) => {
            if (cancelled) throw new ConnectionError("cancelled", "The query was cancelled.");
            const { threadId } = session;
            if (typeof threadId === "number") stop = () => void kill(pool.address, login, threadId);
            try {
              return await session.query(sql);
            } finally {
              stop = null;
            }
          },
          // A KILL may arrive late, and must not stop whatever this connection would run next.
          () => cancelled,
        );
      })();
      return {
        result,
        cancel() {
          if (cancelled) return;
          cancelled = true;
          stop?.();
        },
      };
    },

    withSession: (key, login, use) => transact(key, login, (session) => use(session)),

    discard: retire,

    async close() {
      await Promise.allSettled(opening.values());
      await Promise.all([...pools.keys()].map(retire));
    },
  };
}

/** Tables and views the user may see, outside the system schemas, those of the connection's own database first. */
export async function listRelations(session: MysqlSession): Promise<LiveRelation[]> {
  const { rows } = await session.query(
    "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES " +
      "WHERE TABLE_SCHEMA NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys') AND TABLE_TYPE IN ('BASE TABLE', 'VIEW') " +
      "ORDER BY TABLE_SCHEMA = DATABASE() DESC, TABLE_SCHEMA, TABLE_NAME LIMIT 2000",
  );
  return rows.map(([schema, name, type]) => ({ schema: String(schema), name: String(name), kind: type === "VIEW" ? "view" : "table" }));
}

const FIELD_TYPES: Readonly<Record<string, FieldType>> = {
  tinyint: "number",
  smallint: "number",
  mediumint: "number",
  int: "number",
  bigint: "number",
  decimal: "number",
  float: "number",
  double: "number",
  year: "number",
  date: "date",
  datetime: "date",
  timestamp: "date",
  char: "text",
  varchar: "text",
  tinytext: "text",
  text: "text",
  mediumtext: "text",
  longtext: "text",
  enum: "text",
  set: "text",
  time: "text",
};

/** MySQL has no boolean type: BOOLEAN makes a `tinyint(1)`, and `bit(1)` is the other habit. */
const fieldTypeOf = (dataType: string, columnType: string): FieldType | undefined =>
  /^(?:tinyint|bit)\(1\)/.test(columnType) ? "boolean" : Object.hasOwn(FIELD_TYPES, dataType) ? FIELD_TYPES[dataType] : undefined;

export type MysqlTableColumns = { fields: Field[]; skipped: SkippedColumn[]; rowEstimate: number | null };

export async function describeRelation(session: MysqlSession, schema: string, table: string): Promise<MysqlTableColumns> {
  const where = `WHERE TABLE_SCHEMA = ${mysqlDialect.literal(schema)} AND TABLE_NAME = ${mysqlDialect.literal(table)}`;
  const relation = (await session.query(`SELECT TABLE_ROWS FROM information_schema.TABLES ${where}`)).rows[0];
  if (!relation) throw new ConnectionError("not_found", "The table or view could not be found.");
  const columns = await session.query(`SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, COLUMN_COMMENT FROM information_schema.COLUMNS ${where} ORDER BY ORDINAL_POSITION`);
  const fields: Field[] = [];
  const skipped: SkippedColumn[] = [];
  for (const [rawName, rawType, rawColumnType, comment] of columns.rows) {
    const name = String(rawName);
    const nativeType = String(rawType).toLowerCase();
    const type = fieldTypeOf(nativeType, String(rawColumnType).toLowerCase());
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
      ...(typeof comment === "string" && comment && { description: comment.slice(0, 500) }),
    });
  }
  const estimate = relation[0];
  return { fields, skipped, rowEstimate: typeof estimate === "number" ? estimate : null };
}
