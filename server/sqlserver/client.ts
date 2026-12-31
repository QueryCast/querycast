/**
 * Talks to an editor's SQL Server or Azure SQL database. SQL Server has no read-only transaction: only one SELECT the
 * planner wrote is sent (`statement.ts`), in a transaction that is always rolled back, and the docs ask for a login that
 * can only read. Connections go to the address `live/network.ts` allowed, also where the server sends a login on to
 * another. The server may be hostile, so this side also closes a connection that takes too long or sends too much.
 */
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { Connection } from "tedious";
import type { DatabaseLogin } from "../../src/data/databaseLogin";
import type { LiveRelation, SkippedColumn } from "../../src/data/liveSources";
import type { Field, FieldType } from "../../src/document/types";
import { finiteOrNull, isoDateTime, LIVE_RESULT_ROWS } from "../../src/query/result";
import { sqlserverDialect } from "../../src/query/sqlserverDialect";
import { blockedHostError, ConnectionError } from "../live/connectionError";
import { BlockedHost, resolveAllowedAddress, type PrivateNetworks, type Resolve } from "../live/network";
import { createReceiver } from "../live/receiveBudget";
import { CONNECT_TIMEOUT_MS, createSessionPools, RECEIVING_BUSY, STATEMENT_TIMEOUT_MS, TIMED_OUT, TOO_LARGE, type Session, type SessionPools } from "../live/sessionPools";
import { checkStatement } from "./statement";

export const MAX_ROWS = LIVE_RESULT_ROWS;
export const PREVIEW_ROWS = 20;
/** A server that enforces the time limit answers before this. */
const ANSWER_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + CONNECT_TIMEOUT_MS;
/** Azure SQL's gateway sends a login on once. */
const MAX_REDIRECTS = 2;

const NOT_FOUND = new Set([208]);
const NO_ACCESS = new Set([229, 230, 262, 297, 300, 916]);
const BUSY = new Set([1205, 1222, 8645, 8651, 10928, 10929, 40501, 40544, 49918, 49919, 49920]);
/** Azure SQL while a paused or moving database starts. */
const STARTING = new Set([40197, 40613]);
const AUTH_FAILED = new Set([18452, 18456, 18470, 18486, 18487, 18488]);
const NO_DATABASE = new Set([911, 4060]);
const FIREWALL = new Set([40615, 40914, 47073]);
const NOT_A_FUNCTION = 195;
const OVERFLOW = new Set([232, 517, 8115]);
const OUT_OF_DOMAIN = 3623;
const COLLATIONS = new Set([446, 447, 448, 449, 450, 451, 456, 457, 468]);

type TediousError = { message?: unknown; code?: unknown; number?: unknown; errors?: unknown; cause?: unknown };

function mapError(error: unknown): ConnectionError {
  if (error instanceof ConnectionError) return error;
  if (error instanceof BlockedHost) return blockedHostError(error);
  const e = (error ?? {}) as TediousError;
  // Several errors at once: the first is the cause.
  if (Array.isArray(e.errors) && e.errors.length > 0) return mapError(e.errors[0]);
  if (e.cause instanceof ConnectionError || e.cause instanceof BlockedHost) return mapError(e.cause);
  const number = typeof e.number === "number" ? e.number : 0;
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? e.message : String(error);
  const detail = `${number || code} ${message}`.trim();
  if (code === "ECANCEL") return new ConnectionError("cancelled", "The query was cancelled.", detail);
  if (code === "ETIMEOUT" && /Request failed to complete/.test(message)) return new ConnectionError("timeout", TIMED_OUT, detail);
  if (FIREWALL.has(number) || /is not allowed to access the server|Deny Public Network Access/i.test(message)) {
    return new ConnectionError("unreachable", "The server's firewall doesn't allow connections from QueryCast. Allow this server's address in its firewall rules.", detail);
  }
  if (NO_DATABASE.has(number) || /Cannot open database/i.test(message)) {
    return new ConnectionError("not_found", "That database doesn't exist on the server, or this user can't open it.", detail);
  }
  if (STARTING.has(number)) return new ConnectionError("busy", "The database is starting. Try again in a minute.", detail);
  if (AUTH_FAILED.has(number) || code === "ELOGIN") return new ConnectionError("auth_failed", "The server refused the user name or password.", detail);
  if (NOT_FOUND.has(number)) return new ConnectionError("not_found", "The table or view could not be found.", detail);
  if (NO_ACCESS.has(number)) return new ConnectionError("no_access", "The connected user isn't allowed to read this table.", detail);
  if (BUSY.has(number)) return new ConnectionError("busy", "The database is busy. Try again in a moment.", detail);
  if (number === NOT_A_FUNCTION && /REGEXP_/.test(message)) {
    return new ConnectionError("invalid_query", "Regular expressions need SQL Server 2025 or Azure SQL.", detail);
  }
  if (OVERFLOW.has(number)) return new ConnectionError("invalid_query", "A number or date in this chart goes past what SQL Server can hold.", detail);
  if (number === OUT_OF_DOMAIN) return new ConnectionError("invalid_query", "A formula takes the square root or logarithm of a number that has none.", detail);
  if (COLLATIONS.has(number)) return new ConnectionError("invalid_query", "A formula combines text columns that have different collations, which SQL Server can't compare.", detail);
  if (number > 0) return new ConnectionError("invalid_query", "The database couldn't run this query.", detail);
  if (code === "EENCRYPT" || /requires encryption|does not support encryption/i.test(message)) {
    return /does not support/i.test(message)
      ? new ConnectionError("ssl", "This server doesn't accept encrypted connections. Only if the database is on a network you trust, set SSL to Disable.", detail)
      : new ConnectionError("ssl", "This server only accepts encrypted connections. Set SSL to Verify certificate or Encrypt only.", detail);
  }
  if (/self[-_ ]signed|unable[_ ]to[_ ](?:verify|get)|cert(?:ificate)?[_ ]has[_ ]expired|altname/i.test(`${detail} ${(e.cause as TediousError | undefined)?.code ?? ""}`)) {
    return new ConnectionError("ssl", "The server's certificate couldn't be verified. Check the host name. If the server signs its own certificate, set SSL to Encrypt only.", detail);
  }
  if (/^(?:ESOCKET|ETIMEOUT|ECLOSE|ECONN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE)/.test(code)) {
    return new ConnectionError("unreachable", "Couldn't reach the database server. Check the host and port, and that it accepts connections from QueryCast.", detail);
  }
  return new ConnectionError("error", "The database couldn't complete this request.", detail);
}

const DATE_TIME_TYPES = new Set(["DateTime", "DateTimeN", "SmallDateTime", "DateTime2", "DateTimeOffset"]);
const NUMBER_TYPES = new Set(["TinyInt", "SmallInt", "Int", "BigInt", "IntN", "Decimal", "Numeric", "DecimalN", "NumericN", "Float", "Real", "FloatN", "Money", "SmallMoney", "MoneyN"]);

/** Values in the shapes DuckDB results have. True and false arrive as 1 and 0, which only the planner can tell apart. */
export function decodeSqlserverValue(value: unknown, type: string): unknown {
  if (value === null || value === undefined) return null;
  if (NUMBER_TYPES.has(type)) return finiteOrNull(Number(value));
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const text = value.toISOString().slice(0, -1);
    if (type === "Date") return text.slice(0, 10);
    if (DATE_TIME_TYPES.has(type)) return isoDateTime(text);
    return isoDateTime(text).slice(11);
  }
  return typeof value === "string" || typeof value === "boolean" ? value : String(value);
}

/** SQL Server 2022 is version 16. Azure SQL Database (5) and Managed Instance (8) keep an old number and are always newer. */
function checkVersion(major: unknown, edition: unknown): void {
  if (Number(major) >= 16 || edition === 5 || edition === 8) return;
  throw new ConnectionError("version", "QueryCast needs SQL Server 2022 or later, or Azure SQL.", `version ${String(major)}, edition ${String(edition)}`);
}

const ROW_OVERHEAD_BYTES = 256;
const FIELD_OVERHEAD_BYTES = 32;

/** The part of a tedious connection its types leave out. The dependency is pinned to one version for it. */
type Internals = { messageIo?: { securePair?: { cleartext: Duplex; encrypted: Duplex } } };

type SqlserverSession = Session & { cancel(): void };

async function openSession(address: string, login: DatabaseLogin, resolve: (host: string) => Promise<string>): Promise<SqlserverSession> {
  // Loaded with the first connection: with the Azure libraries it always brings, it takes tens of megabytes.
  const { Connection, Request } = await import("tedious");
  let closedFor: ConnectionError | null = null;
  let closed = false;
  let expectsAnswer = false;
  let connects = 0;
  let whenClosed = () => {};
  let stopWaiting: (reason: ConnectionError) => void = () => {};
  const securePairs = new Set<Duplex>();
  const sockets = new Set<Socket>();

  const receiver = createReceiver((reason) =>
    close(reason === "too_large" ? new ConnectionError("too_large", TOO_LARGE) : new ConnectionError("busy", RECEIVING_BUSY)),
  );

  const connection: Connection = new Connection({
    // The address is pinned below, so the certificate is checked against the name the owner typed, or the one the
    // server sent the login on to.
    server: login.host,
    authentication: { type: "default", options: { userName: login.user, password: login.password } },
    options: {
      port: login.port,
      database: login.database,
      encrypt: login.sslmode !== "disable",
      trustServerCertificate: login.sslmode !== "verify-full",
      connectTimeout: CONNECT_TIMEOUT_MS,
      requestTimeout: STATEMENT_TIMEOUT_MS,
      maxRetriesOnTransientErrors: 0,
      appName: "QueryCast",
      useUTC: true,
      connector: () => dial(),
    },
  });
  const internals = connection as unknown as Internals & { routingData?: { server: string; port: number } };

  async function dial(): Promise<Socket> {
    keepSecurePair();
    const { routingData } = internals;
    if (++connects > 1 + MAX_REDIRECTS) throw new ConnectionError("unreachable", "The server keeps sending this login on to other servers.");
    // The server picks where a login goes next, so that host passes the same check as one someone typed.
    const host = routingData ? await resolve(routingData.server) : address;
    const socket = connect({ host, port: routingData ? routingData.port : login.port });
    sockets.add(socket);
    try {
      await new Promise<void>((done, fail) => {
        socket.once("connect", done);
        socket.once("error", fail);
        socket.once("close", () => fail(new ConnectionError("unreachable", "Couldn't reach the database server.")));
      });
    } catch (error) {
      socket.destroy();
      throw error;
    }
    if (closed) {
      socket.destroy();
      throw closedFor ?? mapError({ code: "ECLOSE" });
    }
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      // Nothing was asked. The next statement would take it for its own answer.
      if (!expectsAnswer) return close();
      receiver.receive(chunk.byteLength);
    });
    return socket;
  }

  /**
   * tedious runs TLS over a pair of streams, and leaves it open when the connection closes. Bun never frees such a TLS
   * socket, nor anything it refers to, unless it is destroyed (oven-sh/bun, "TLSSocket created over a Duplex").
   */
  function keepSecurePair() {
    const pair = internals.messageIo?.securePair;
    if (pair) securePairs.add(pair.cleartext).add(pair.encrypted);
  }

  function ended() {
    if (!closed) {
      closed = true;
      receiver.end();
      whenClosed();
      setImmediate(() => stopWaiting(closedFor ?? mapError({ code: "ECLOSE" })));
    }
    keepSecurePair();
    for (const stream of [...securePairs, ...sockets]) stream.on("error", () => undefined).destroy();
    securePairs.clear();
    sockets.clear();
  }
  function close(reason?: ConnectionError) {
    if (reason) closedFor ??= reason;
    connection.close();
    ended();
  }

  // The statement's own callback reports it. Unhandled, a connection lost while idle would end the process.
  connection.on("error", ended);
  connection.on("end", ended);

  const session: SqlserverSession = {
    get closed() {
      return closed;
    },
    onClosed(listener) {
      whenClosed = listener;
    },
    close: () => close(),
    cancel: () => void connection.cancel(),
    query: (sql) =>
      new Promise((done, fail) => {
        let columns: string[] = [];
        let types: string[] = [];
        let rows: unknown[][] = [];
        const request = new Request(sql, (error) => {
          if (error) return fail(error);
          const truncated = rows.length > MAX_ROWS;
          done({ columns, rows: truncated ? rows.slice(0, MAX_ROWS) : rows, ...(truncated && { truncated }) });
        });
        // These run inside the driver's own parsing, where an error could end this process.
        const guarded = <T>(listener: (value: T) => void) => (value: T) => {
          try {
            listener(value);
          } catch (error) {
            close(mapError(error));
          }
        };
        request.on(
          "columnMetadata",
          guarded((metadata: { colName: string; type: { name: string } }[]) => {
            columns = metadata.map((column) => column.colName);
            types = metadata.map((column) => column.type.name);
            rows = [];
          }) as never,
        );
        request.on(
          "row",
          guarded((row: { value: unknown }[]) => {
            // Tiny rows take far more memory here than on the wire.
            receiver.receive(ROW_OVERHEAD_BYTES + row.length * FIELD_OVERHEAD_BYTES);
            if (!closed) rows.push(row.map((cell, i) => decodeSqlserverValue(cell.value, types[i] ?? "")));
          }) as never,
        );
        connection.execSqlBatch(request);
      }),
    async limited<T>(use: () => Promise<T>, timeoutMs = ANSWER_TIMEOUT_MS) {
      receiver.reset();
      expectsAnswer = true;
      const timer = setTimeout(() => close(new ConnectionError("timeout", TIMED_OUT)), timeoutMs);
      try {
        const result = await new Promise<T>((done, fail) => {
          stopWaiting = fail;
          use().then(done, fail);
        });
        if (closedFor) throw closedFor;
        return result;
      } catch (error) {
        throw closedFor ?? error;
      } finally {
        clearTimeout(timer);
        expectsAnswer = false;
        stopWaiting = () => {};
        receiver.reset();
      }
    },
  };

  try {
    await session.limited(async () => {
      await new Promise<void>((done, fail) => connection.connect((error) => (error ? fail(error) : done())));
      const { rows } = await session.query("SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS INT), CAST(SERVERPROPERTY('EngineEdition') AS INT)");
      checkVersion(rows[0]?.[0], rows[0]?.[1]);
      // Stops a statement one row over `MAX_ROWS`, which only says the result was cut.
      await session.query(`SET XACT_ABORT ON; SET ROWCOUNT ${MAX_ROWS + 1}`);
    }, CONNECT_TIMEOUT_MS);
    return session;
  } catch (error) {
    const reason = mapError(error);
    close(reason);
    throw reason.kind === "timeout" ? mapError({ code: "ETIMEOUT", message: "connecting" }) : reason;
  }
}

export type SqlserverPools = SessionPools;

export const createSqlserverPools = (options: { privateNetworks: PrivateNetworks; resolve?: Resolve }): SqlserverPools =>
  createSessionPools(
    {
      open: (address, login) => openSession(address, login, (host) => resolveAllowedAddress(host, options.privateNetworks, options.resolve)),
      begin: "BEGIN TRANSACTION",
      rollback: "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION",
      stop: (session) => session.cancel(),
      checkStatement,
      mapError,
    },
    options,
  );

type Queries = Pick<Session, "query">;

/** Tables and views the user may see, those of its own schema first. */
export async function listRelations(session: Queries): Promise<LiveRelation[]> {
  const { rows } = await session.query(
    "SELECT TOP 2000 s.name, o.name, o.type FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id " +
      "WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 ORDER BY IIF(s.name = SCHEMA_NAME(), 0, 1), s.name, o.name",
  );
  return rows.map(([schema, name, type]) => ({ schema: String(schema), name: String(name), kind: String(type).trim() === "V" ? "view" : "table" }));
}

const FIELD_TYPES: Readonly<Record<string, FieldType>> = {
  bit: "boolean",
  tinyint: "number",
  smallint: "number",
  int: "number",
  bigint: "number",
  decimal: "number",
  numeric: "number",
  money: "number",
  smallmoney: "number",
  float: "number",
  real: "number",
  date: "date",
  datetime: "date",
  datetime2: "date",
  smalldatetime: "date",
  datetimeoffset: "date",
  char: "text",
  varchar: "text",
  nchar: "text",
  nvarchar: "text",
  uniqueidentifier: "text",
  time: "text",
};

export type SqlserverTableColumns = { fields: Field[]; skipped: SkippedColumn[]; rowEstimate: number | null };

export async function describeRelation(session: Queries, schema: string, table: string): Promise<SqlserverTableColumns> {
  const relation =
    `SELECT o.object_id FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id ` +
    `WHERE o.type IN ('U', 'V') AND s.name = ${sqlserverDialect.literal(schema)} AND o.name = ${sqlserverDialect.literal(table)}`;
  const id = (await session.query(relation)).rows[0]?.[0];
  if (typeof id !== "number") throw new ConnectionError("not_found", "The table or view could not be found.");
  // A type someone named is read as the one it stands for.
  const columns = await session.query(
    "SELECT c.name, COALESCE(TYPE_NAME(IIF(t.is_assembly_type = 1, NULL, c.system_type_id)), t.name), CAST(p.value AS NVARCHAR(500)) FROM sys.columns c " +
      "JOIN sys.types t ON t.user_type_id = c.user_type_id " +
      "LEFT JOIN sys.extended_properties p ON p.class = 1 AND p.major_id = c.object_id AND p.minor_id = c.column_id AND p.name = 'MS_Description' " +
      `WHERE c.object_id = ${id} ORDER BY c.column_id`,
  );
  const fields: Field[] = [];
  const skipped: SkippedColumn[] = [];
  for (const [rawName, rawType, comment] of columns.rows) {
    const name = String(rawName);
    const nativeType = String(rawType).toLowerCase();
    const type = Object.hasOwn(FIELD_TYPES, nativeType) ? FIELD_TYPES[nativeType] : undefined;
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
      ...(typeof comment === "string" && comment && { description: comment }),
    });
  }
  const estimate = (await session.query(`SELECT SUM(rows) FROM sys.partitions WHERE object_id = ${id} AND index_id IN (0, 1)`)).rows[0]?.[0];
  return { fields, skipped, rowEstimate: typeof estimate === "number" ? estimate : null };
}
