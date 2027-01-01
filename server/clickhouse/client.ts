/**
 * Talks to an editor's ClickHouse server over its HTTP interface: one read-only statement per request, to the address
 * `live/network.ts` allowed, following no redirect. The server at that address may be hostile and ignore every setting,
 * so this side also closes a connection that takes too long or sends too much, and cuts the rows itself.
 */
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { ClickHouseConnectionInput } from "../../src/data/clickhouse";
import type { LiveRelation, SkippedColumn } from "../../src/data/liveSources";
import type { Field, FieldType } from "../../src/document/types";
import { clickhouseBaseType, clickhouseString } from "../../src/query/clickhouseTypes";
import { finiteOrNull, LIVE_RESULT_ROWS, type QueryResult } from "../../src/query/result";
import { blockedHostError, ConnectionError } from "../live/connectionError";
import { BlockedHost, resolveAllowedAddress, type PrivateNetworks, type Resolve } from "../live/network";
import { createReceiver } from "../live/receiveBudget";

const QUERY_TIMEOUT_S = 60;
export const MAX_ROWS = LIVE_RESULT_ROWS;
const CONNECT_TIMEOUT_MS = 10_000;
/** A server that enforces its own time limit answers before this. */
const ANSWER_TIMEOUT_MS = QUERY_TIMEOUT_S * 1000 + CONNECT_TIMEOUT_MS;
/** Per connection: the most statements one server sees from this instance at once. The rest queue. */
const MAX_RUNNING = 5;
/** An address is used this long, then the host is resolved again (failovers move it). */
const ADDRESS_TTL_MS = 5 * 60_000;
const MAX_SERVERS = 50;
const MIN_VERSION = [26, 3] as const;

const TIMED_OUT = `The query took longer than ${QUERY_TIMEOUT_S} seconds. Narrow your filters or show fewer rows.`;
const TOO_LARGE = "This result is too large to show. Narrow your filters, or show fewer rows, or fewer or shorter fields.";
const UNREACHABLE =
  "Couldn't reach the database server. Check the URL and its port (ClickHouse usually answers https on 8443 and http on 8123), and that it accepts connections from QueryCast.";
const NOT_CLICKHOUSE = "That address answered, but not as ClickHouse does. Check the URL and its port (usually 8443 for https and 8123 for http).";

/** Sent with every statement. `src/query/clickhouseDialect.ts` is written for these. */
const SETTINGS = {
  // Level 2 allows only reading, and lets this request send the settings below; level 1 would refuse them.
  readonly: 2,
  max_execution_time: QUERY_TIMEOUT_S,
  timeout_overflow_mode: "throw",
  // Without it a query runs on after its connection is closed, which is how one is cancelled.
  cancel_http_readonly_queries_on_client_close: 1,
  // One row more than is kept says the result was cut. ClickHouse stops at the end of a block, so more arrive.
  max_result_rows: MAX_ROWS + 1,
  result_overflow_mode: "break",
  // The user's own limit would otherwise cut the result short without a word, as "break" now does.
  max_result_bytes: 0,
  session_timezone: "UTC",
  // Missing values are NULL, not 0 or "".
  join_use_nulls: 1,
  group_by_use_nulls: 1,
  aggregate_functions_null_for_empty: 1,
  cast_keep_nullable: 1,
  prefer_column_name_to_alias: 1,
  // Date functions otherwise give types that start in 1970.
  enable_extended_results_for_datetime_functions: 1,
  count_distinct_implementation: "uniqExact",
  // Instants as UTC, whatever time zone their column has.
  date_time_output_format: "iso",
  output_format_json_quote_64bit_integers: 0,
  output_format_json_quote_denormals: 0,
  output_format_decimal_trailing_zeros: 0,
  // An error becomes the response's status instead of the end of a 200 response's body.
  wait_end_of_query: 1,
  http_write_exception_in_output_format: 0,
  send_progress_in_http_headers: 0,
  default_format: "JSONCompactEachRowWithNamesAndTypes",
} as const;

const INVALID_QUERY_CODES = new Set([36, 42, 43, 44, 46, 47, 53, 62, 70, 153, 184, 215, 349, 353, 386, 407, 427]);

/** By ClickHouse's error code; `detail` is its own text, for the log. */
function databaseError(code: number, detail: string): ConnectionError {
  const error = (kind: ConstructorParameters<typeof ConnectionError>[0], message: string) => new ConnectionError(kind, message, detail);
  switch (code) {
    case 192:
    case 193:
    case 194:
    case 516:
      return error("auth_failed", "The server refused the user name or password.");
    case 81:
      return error("not_found", "That database doesn't exist on the server.");
    case 60:
      return error("not_found", "The table or view could not be found.");
    case 497:
      return error("no_access", "The connected user isn't allowed to read this table.");
    case 164:
      return error("no_access", "This user is locked to readonly = 1, which refuses the settings QueryCast needs. Give it a settings profile with readonly = 2: it can still only read.");
    case 452: {
      const setting = Object.keys(SETTINGS).find((name) => new RegExp(`\\b${name}\\b`).test(detail));
      return error("no_access", `The server doesn't let this user change ${setting ? `the setting ${setting}, which QueryCast sets to ${SETTINGS[setting as keyof typeof SETTINGS]}` : "a setting QueryCast needs"}. Loosen that constraint, or connect with another user.`);
    }
    case 115:
      return error("version", VERSION_NEEDED);
    case 159:
    case 160:
      return error("timeout", TIMED_OUT);
    case 158:
    case 241:
    case 307:
    case 396:
      return error("too_large", "This query needs more memory, or reads more data, than the server allows this user. Narrow your filters.");
    case 201:
    case 202:
      return error("busy", "The database is busy, or this user has reached its quota. Try again in a moment.");
    case 394:
    case 735:
      return error("cancelled", "The query was cancelled.");
  }
  if (INVALID_QUERY_CODES.has(code)) return error("invalid_query", "The database couldn't run this query.");
  return error("error", "The database couldn't complete this request.");
}

const VERSION_NEEDED = `QueryCast needs ClickHouse ${MIN_VERSION.join(".")} or later.`;

const exceptionIn = (text: string): ConnectionError | null => {
  const code = /\bCode: (\d+)[.,] /.exec(text)?.[1];
  return code === undefined ? null : databaseError(Number(code), text.slice(0, 2000));
};

function connectionFailure(error: unknown): ConnectionError {
  if (error instanceof ConnectionError) return error;
  if (error instanceof BlockedHost) return blockedHostError(error);
  const { code, message } = error as { code?: unknown; message?: unknown };
  const detail = `${typeof code === "string" ? `${code}: ` : ""}${typeof message === "string" ? message : String(error)}`;
  if (/WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG/i.test(detail)) {
    return new ConnectionError("ssl", "This port doesn't use https. ClickHouse usually answers https on port 8443. Use an http:// URL only if the database is on a network you trust.", detail);
  }
  if (/self[-_ ]signed|unable[_ ]to[_ ](?:verify|get)|cert(?:ificate)?[_ ]has[_ ]expired|altname/i.test(detail)) {
    return new ConnectionError("ssl", "The server's certificate couldn't be verified. Check the host name, and that the certificate comes from a public authority.", detail);
  }
  if (/ssl|tls|certificate/i.test(detail)) return new ConnectionError("ssl", "The encrypted connection failed. Check the server's certificate.", detail);
  if (/HPE_/.test(detail)) return new ConnectionError("unreachable", NOT_CLICKHOUSE, detail);
  return new ConnectionError("unreachable", UNREACHABLE, detail);
}

const NUMBER_TYPE = /^(?:U?Int\d+|Float\d+|BFloat16|Decimal\d*\b)/;

/** `2026-01-02T03:04:05.123456Z` -> `2026-01-02T03:04:05.123`, the DuckDB result convention. */
const isoDateTime = (text: string) => text.replace(/Z$/, "").replace(/(\.\d{3})\d+$/, "$1").replace(/\.0+$/, "");

/** Values in the shapes DuckDB results have, so charts can't tell the engines apart. */
function decoderFor(type: string): (value: unknown) => unknown {
  const base = clickhouseBaseType(type);
  if (NUMBER_TYPE.test(base)) return (value) => finiteOrNull(Number(value));
  if (base.startsWith("DateTime")) return (value) => isoDateTime(String(value));
  if (base === "Bool") return (value) => value === true;
  // Its padding.
  if (base.startsWith("FixedString")) return (value) => String(value).replace(/\0+$/, "");
  return String;
}

/** Reads no more than one row over `MAX_ROWS`, which only says the result was cut. */
export function decodeResult(body: Buffer): QueryResult {
  const lines: unknown[][] = [];
  let start = 0;
  while (start < body.length && lines.length < MAX_ROWS + 3) {
    const newline = body.indexOf(10, start);
    const end = newline < 0 ? body.length : newline;
    let row: unknown;
    try {
      row = JSON.parse(body.toString("utf8", start, end));
    } catch {
      row = null;
    }
    // An error that came after the response had begun takes the place of a row.
    if (!Array.isArray(row) || (lines.length > 0 && row.length !== lines[0]!.length)) {
      throw exceptionIn(body.toString("utf8", start, start + 4000)) ?? new ConnectionError("unreachable", NOT_CLICKHOUSE, body.toString("utf8", start, start + 200));
    }
    lines.push(row);
    start = end + 1;
  }
  // The rows past the cap aren't read, but an error can still end them.
  const last = body.lastIndexOf(10, body.length - 2) + 1;
  if (start < body.length && body[last] !== 0x5b) {
    const end = body.toString("utf8", Math.max(start, body.length - 4000));
    throw exceptionIn(end) ?? new ConnectionError("unreachable", NOT_CLICKHOUSE, end.slice(-200));
  }
  const [names, types, ...rows] = lines;
  if (!names || !types) throw new ConnectionError("unreachable", NOT_CLICKHOUSE, "The response has no column names and types.");
  const decoders = types.map((type) => decoderFor(String(type)));
  return {
    columns: names.map(String),
    rows: rows.slice(0, MAX_ROWS).map((row) => row.map((value, i) => (value === null ? null : decoders[i]!(value)))),
    ...(rows.length > MAX_ROWS && { truncated: true }),
  };
}

export type RunningQuery = {
  result: Promise<QueryResult>;
  /** Closes the statement's connection, on which ClickHouse stops running it. */
  cancel(): void;
};

export type ClickHouseServers = {
  readonly privateNetworks: PrivateNetworks;
  run(key: string, connection: ClickHouseConnectionInput, sql: string): RunningQuery;
  /** Drops the connections kept open for `key`; its running statements finish. */
  discard(key: string): Promise<void>;
  close(): Promise<void>;
};

type Server = { address: string; agent: http.Agent; madeAtMs: number; running: number; retired: boolean };

export function createClickHouseServers(options: { privateNetworks: PrivateNetworks; resolve?: Resolve }): ClickHouseServers {
  const servers = new Map<string, Promise<Server>>();
  /** By key: how many statements run, and those waiting for one to end. */
  const queues = new Map<string, { running: number; waiting: (() => void)[] }>();
  const open = new Set<RunningQuery>();

  const closeIfDone = (server: Server) => {
    if (server.retired && server.running === 0) server.agent.destroy();
  };
  /** Closes its sockets once nothing runs on them: destroying an agent also ends the requests it carries. */
  const retire = (opening: Promise<Server>) =>
    opening.then((server) => {
      server.retired = true;
      closeIfDone(server);
    }).catch(() => undefined);

  async function openServer(connection: ClickHouseConnectionInput): Promise<Server> {
    const url = new URL(connection.url);
    const address = await resolveAllowedAddress(url.hostname.replace(/^\[(.*)\]$/, "$1"), options.privateNetworks, options.resolve);
    const Agent = url.protocol === "https:" ? https.Agent : http.Agent;
    return { address, agent: new Agent({ keepAlive: true }), madeAtMs: Date.now(), running: 0, retired: false };
  }

  async function serverFor(key: string, connection: ClickHouseConnectionInput): Promise<Server> {
    const existing = servers.get(key);
    if (existing) {
      const server = await existing.catch(() => null);
      if (server && Date.now() - server.madeAtMs < ADDRESS_TTL_MS) return server;
      if (servers.get(key) === existing) await discard(key);
    }
    const current = servers.get(key);
    if (current) return current;
    const opening = openServer(connection);
    servers.set(key, opening);
    while (servers.size > MAX_SERVERS) void discard(servers.keys().next().value!);
    opening.catch(() => {
      if (servers.get(key) === opening) servers.delete(key);
    });
    return opening;
  }

  async function slot(key: string): Promise<() => void> {
    const queue = queues.get(key) ?? { running: 0, waiting: [] };
    queues.set(key, queue);
    if (queue.running >= MAX_RUNNING) {
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          queue.waiting.splice(queue.waiting.indexOf(start), 1);
          reject(new ConnectionError("busy", "The database is busy with other queries from this report. Try again in a moment."));
        }, ANSWER_TIMEOUT_MS);
        queue.waiting.push(start);
      });
    } else {
      queue.running += 1;
    }
    return () => {
      const next = queue.waiting.shift();
      if (next) return next();
      queue.running -= 1;
      if (queue.running === 0) queues.delete(key);
    };
  }

  type Request = { reused: boolean; answer: Promise<{ status: number; body: Buffer }>; stop: (reason: ConnectionError) => void };

  function send(server: Server, connection: ClickHouseConnectionInput, sql: string): Request {
    const { address, agent } = server;
    server.running += 1;
    const url = new URL(connection.url);
    const params = new URLSearchParams({ database: connection.database });
    for (const [name, value] of Object.entries(SETTINGS)) params.set(name, String(value));
    const secure = url.protocol === "https:";
    const typedHost = url.hostname.replace(/^\[(.*)\]$/, "$1");
    const request = (secure ? https : http).request({
      agent,
      method: "POST",
      host: address,
      port: url.port || (secure ? 443 : 80),
      path: `${url.pathname.replace(/\/$/, "")}/?${params}`,
      // The address is pinned, so the certificate is checked against the name the owner typed.
      ...(secure && { rejectUnauthorized: true, ...(isIP(typedHost) === 0 && { servername: typedHost }) }),
      headers: {
        host: url.host,
        authorization: `Basic ${Buffer.from(`${connection.user}:${connection.password}`).toString("base64")}`,
        "content-type": "text/plain; charset=utf-8",
        "user-agent": "querycast",
      },
    });
    const sent: Request = { reused: false, answer: Promise.resolve(null as never), stop: () => undefined };
    sent.answer = new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      const stop = (reason: Error) => {
        reject(reason);
        request.destroy();
      };
      sent.stop = stop;
      const receiver = createReceiver((reason) =>
        stop(reason === "too_large" ? new ConnectionError("too_large", TOO_LARGE) : new ConnectionError("busy", "The server is busy with other large results. Try again in a moment.")),
      );
      const answerTimer = setTimeout(() => stop(new ConnectionError("timeout", TIMED_OUT)), ANSWER_TIMEOUT_MS);
      const connectTimer = setTimeout(() => stop(new ConnectionError("unreachable", UNREACHABLE, "Connecting timed out")), CONNECT_TIMEOUT_MS);
      request.on("socket", (socket) => {
        sent.reused = request.reusedSocket;
        if (!socket.connecting) return clearTimeout(connectTimer);
        socket.once(secure ? "secureConnect" : "connect", () => clearTimeout(connectTimer));
      });
      request.on("response", (response) => {
        clearTimeout(connectTimer);
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          receiver.receive(chunk.byteLength);
          chunks.push(chunk);
        });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
        response.on("error", reject);
      });
      request.on("error", reject);
      request.on("close", () => {
        clearTimeout(answerTimer);
        clearTimeout(connectTimer);
        receiver.end();
        server.running -= 1;
        closeIfDone(server);
        // Settled already, unless the connection closed without a word.
        reject(new ConnectionError("unreachable", UNREACHABLE, "The connection closed early"));
      });
      request.end(sql);
    });
    return sent;
  }

  return {
    privateNetworks: options.privateNetworks,

    run(key, connection, sql) {
      let cancelled = false;
      let active: Request | null = null;
      const assertRunning = () => {
        if (cancelled) throw new ConnectionError("cancelled", "The query was cancelled.");
      };
      const attempt = async () => {
        const server = await serverFor(key, connection);
        assertRunning();
        active = send(server, connection, sql);
        return active.answer;
      };
      const result = (async () => {
        if (!/^\s*(SELECT|WITH)\b/i.test(sql)) throw new ConnectionError("invalid_query", "Only queries QueryCast builds can run.");
        const release = await slot(key);
        try {
          const { status, body } = await attempt().catch((error: unknown) => {
            // A connection kept from an earlier statement may have been closed by the server at the same moment.
            if (active?.reused && !(error instanceof ConnectionError)) return attempt();
            throw error;
          });
          if (status === 200) return decodeResult(body);
          const text = body.toString("utf8", 0, 4000);
          throw exceptionIn(text) ?? new ConnectionError("unreachable", NOT_CLICKHOUSE, `HTTP ${status}: ${text.slice(0, 200)}`);
        } catch (error) {
          const failure = connectionFailure(error);
          // The next attempt resolves the host again.
          if (failure.kind === "unreachable") void discard(key);
          throw failure;
        } finally {
          active = null;
          release();
        }
      })();
      const running: RunningQuery = {
        result,
        cancel() {
          cancelled = true;
          active?.stop(new ConnectionError("cancelled", "The query was cancelled."));
        },
      };
      open.add(running);
      void result.catch(() => undefined).finally(() => open.delete(running));
      return running;
    },

    discard,

    async close() {
      for (const running of open) running.cancel();
      await Promise.all([...servers.keys()].map(discard));
    },
  };

  async function discard(key: string): Promise<void> {
    const server = servers.get(key);
    servers.delete(key);
    if (server) await retire(server);
  }
}

type Query = (sql: string) => Promise<QueryResult>;

/** Tables and views the user may see, the connection's own database first. */
export async function listRelations(query: Query, database: string): Promise<LiveRelation[]> {
  const version = String((await query("SELECT version()")).rows[0]?.[0]);
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major < MIN_VERSION[0] || (major === MIN_VERSION[0] && minor < MIN_VERSION[1])) throw new ConnectionError("version", VERSION_NEEDED, version);
  const { rows } = await query(
    "SELECT database, name, engine LIKE '%View' FROM system.tables WHERE NOT is_temporary " +
      "AND database NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema') AND name NOT LIKE '.inner%' " +
      `ORDER BY database = ${clickhouseString(database)} DESC, database, name LIMIT 2000`,
  );
  return rows.map(([schema, name, isView]) => ({ schema: String(schema), name: String(name), kind: isView ? "view" : "table" }));
}

/** Null for a type a chart can't use, such as Array, Map, Tuple, JSON, Variant or an aggregate's state. */
function fieldTypeOf(nativeType: string): FieldType | null {
  const type = clickhouseBaseType(nativeType);
  if (NUMBER_TYPE.test(type)) return "number";
  if (type === "Bool") return "boolean";
  if (/^Date(?:32|Time|Time64)?\b/.test(type)) return "date";
  return /^(?:String|FixedString|Enum8|Enum16|UUID|IPv4|IPv6|Time|Time64)\b/.test(type) ? "text" : null;
}

export type ClickHouseTableColumns = { fields: Field[]; skipped: SkippedColumn[]; rowEstimate: number | null };

export async function describeRelation(query: Query, database: string, table: string): Promise<ClickHouseTableColumns> {
  const where = `database = ${clickhouseString(database)}`;
  const relation = (await query(`SELECT total_rows FROM system.tables WHERE ${where} AND name = ${clickhouseString(table)}`)).rows[0];
  if (!relation) throw new ConnectionError("not_found", "The table or view could not be found.");
  // An EPHEMERAL column only exists while inserting.
  const columns = await query(`SELECT name, type, comment FROM system.columns WHERE ${where} AND table = ${clickhouseString(table)} AND default_kind != 'EPHEMERAL' ORDER BY position`);
  const fields: Field[] = [];
  const skipped: SkippedColumn[] = [];
  for (const [rawName, rawType, comment] of columns.rows) {
    const name = String(rawName);
    const nativeType = String(rawType);
    const type = fieldTypeOf(nativeType);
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
  const rows = relation[0];
  return { fields, skipped, rowEstimate: typeof rows === "number" ? rows : null };
}
