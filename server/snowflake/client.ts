/**
 * Runs statements through Snowflake's SQL API. Each one is a single SELECT with a server-side timeout and the UTC time
 * zone, submitted asynchronously so its handle is known at once and a cancel stops it in the warehouse. Requests go only
 * to the account's own `snowflakecomputing.com` host and follow no redirect. The answers are still not trusted: their
 * unpacked bytes and cells are counted as they arrive, and nothing in them is used as an address.
 */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { snowflakeHost, snowflakeName, type SnowflakeConnectionInput } from "../../src/data/snowflake";
import type { LiveRelation, SkippedColumn } from "../../src/data/liveSources";
import type { Field, FieldType, LiveTableRef } from "../../src/document/types";
import { LIVE_RESULT_ROWS, finiteOrNull, type QueryResult } from "../../src/query/result";
import { snowflakeTablePath } from "../../src/query/snowflakeDialect";
import { ConnectionError } from "../live/connectionError";
import { createReceiver, type Receiver } from "../live/receiveBudget";

export type SnowflakeFetch = (url: string, init: RequestInit) => Promise<Response>;

const STATEMENT_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** Snowflake enforces the statement timeout, and answers before this. */
const ANSWER_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + 10_000;
const FIRST_POLL_MS = 100;
const MAX_POLL_MS = 2_000;
const TOKEN_SECONDS = 300;
const MAX_ROWS = LIVE_RESULT_ROWS;
export const PREVIEW_ROWS = 20;
/** The most `SHOW` answers with. */
const MAX_LISTED = 10_000;
/** A short cell takes far more memory here than on the wire. */
const CELL_OVERHEAD_BYTES = 16;
/** Far more than the answer that names a statement. */
const MAX_HANDLE_BYTES = 64 * 1024;
const MIN_KEY_BITS = 2048;

const TIMED_OUT = `The query took longer than ${STATEMENT_TIMEOUT_MS / 1000} seconds. Narrow your filters or show fewer rows.`;
const TOO_LARGE = "This result is too large to show. Narrow your filters, or show fewer rows, or fewer or shorter fields.";
const LOGIN_REFUSED = "Snowflake refused this login. Check the account, user and role, and that the user has this key's public key.";

/** The key as an unencrypted PKCS#8 PEM, or why it can't be used. The passphrase isn't kept. */
export function readPrivateKey(pem: string, passphrase: string): { ok: true; pem: string } | { ok: false; error: string } {
  let key;
  try {
    key = createPrivateKey({ key: pem, ...(passphrase && { passphrase }) });
  } catch {
    return {
      ok: false,
      error: /ENCRYPTED/.test(pem)
        ? "The private key couldn't be read. Check its passphrase."
        : "The private key couldn't be read. Paste the whole file, from its BEGIN line to its END line.",
    };
  }
  if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_KEY_BITS) {
    return { ok: false, error: `Snowflake needs an RSA key of at least ${MIN_KEY_BITS} bits.` };
  }
  return { ok: true, pem: key.export({ type: "pkcs8", format: "pem" }).toString() };
}

/** Signed for each request, so a long statement never outlives its token. */
export function snowflakeToken({ account, user, privateKey }: SnowflakeConnectionInput): string {
  const key = createPrivateKey(privateKey);
  const fingerprint = createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest("base64");
  // A locator's region isn't part of the account's name.
  const subject = `${account.split(".")[0]!}.${snowflakeName(user)}`.replace(/^[^.]*/, (name) => name.toUpperCase());
  const now = Math.floor(Date.now() / 1000);
  const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: `${subject}.SHA256:${fingerprint}`, sub: subject, iat: now, exp: now + TOKEN_SECONDS })}`;
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), key).toString("base64url")}`;
}

type Answer = { status: number; body: Record<string, unknown> };

/** Snowflake's code and message, for the log only. */
const detailOf = ({ status, body }: Answer) => `HTTP ${status} ${String(body.code ?? "")} ${String(body.message ?? "")}`.trim().slice(0, 1_000);

function failure(answer: Answer): ConnectionError {
  const { status, body } = answer;
  const detail = detailOf(answer);
  const code = String(body.code ?? "");
  const sqlState = String(body.sqlState ?? "");
  if (status === 408 || code === "000630") return new ConnectionError("timeout", TIMED_OUT, detail);
  if (code === "090073" || /resource monitor/i.test(detail)) {
    return new ConnectionError("unavailable", "The warehouse has reached the spending limit its resource monitor sets.", detail);
  }
  if (code === "000604" || sqlState === "57014") return new ConnectionError("cancelled", "The query was cancelled.", detail);
  if (status === 429) return new ConnectionError("busy", "Snowflake is busy with other requests. Try again in a moment.", detail);
  if (status === 404) return new ConnectionError("unreachable", "Snowflake has no account with this identifier.", detail);
  if (status >= 500) return new ConnectionError("unreachable", "Snowflake is temporarily unavailable. Try again in a moment.", detail);
  if (code === "391908") return new ConnectionError("too_large", TOO_LARGE, detail);
  if (status === 401 || /^390[1-3]/.test(code)) return new ConnectionError("auth_failed", LOGIN_REFUSED, detail);
  if (status === 403) return new ConnectionError("auth_failed", "Snowflake refused this server. Check the account, and that its network policy allows this server's address.", detail);
  if (code === "000606" || /warehouse/i.test(detail)) {
    return new ConnectionError("unavailable", "The connection's role can't use its warehouse.", detail);
  }
  if (code === "002003") return new ConnectionError("not_found", "The table or view doesn't exist, or the connection's role can't read it.", detail);
  if (code === "003001" || sqlState === "42501") return new ConnectionError("no_access", "The connection's role isn't allowed to read this table.", detail);
  if (/^(22|42|0A)/.test(sqlState)) return new ConnectionError("invalid_query", "Snowflake couldn't run this query.", detail);
  return new ConnectionError("error", "Snowflake couldn't complete this request.", detail);
}

const unreadable = (detail: string) => new ConnectionError("error", "Snowflake sent an answer QueryCast couldn't read.", detail);

/** The body as text, counting its unpacked bytes and its cells. Once `stopped`, it reads on only up to `grace` bytes. */
async function readText(response: Response, receiver: Receiver, stopped: AbortSignal, grace: number): Promise<string> {
  if (!response.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let received = 0;
  let quoted = false;
  let escaped = false;
  // Leaving the loop closes the connection.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    let cells = 0;
    // Not `for…of`: an iterator call per byte makes a large result hold up the server.
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (escaped) escaped = false;
      else if (byte === 0x5c) escaped = quoted;
      else if (byte === 0x22) quoted = !quoted;
      else if (!quoted && (byte === 0x2c || byte === 0x5b || byte === 0x7b)) cells++;
    }
    receiver.receive(chunk.byteLength + cells * CELL_OVERHEAD_BYTES);
    received += chunk.byteLength;
    if (received > grace) stopped.throwIfAborted();
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

type Column = { name: string; type: string };

function readColumns(body: Record<string, unknown>): Column[] {
  const { rowType } = (body.resultSetMetaData ?? {}) as { rowType?: unknown };
  if (!Array.isArray(rowType)) throw unreadable("no rowType");
  return rowType.map((column: { name?: unknown; type?: unknown } | null) => ({ name: String(column?.name), type: String(column?.type).toLowerCase() }));
}

/** Seconds since 1970 with nine decimals, and for TIMESTAMP_TZ the offset it was stored with, which doesn't move it. */
function isoDateTime(value: string): string | null {
  const [, sign, seconds, fraction = ""] = /^(-?)(\d{1,12})(?:\.(\d{1,9}))?(?: \d+)?$/.exec(value) ?? [];
  if (seconds === undefined) return null;
  const nanos = BigInt(seconds + fraction.padEnd(9, "0"));
  const ms = sign ? -((nanos + 999_999n) / 1_000_000n) : nanos / 1_000_000n;
  const date = new Date(Number(ms));
  return Number.isNaN(date.getTime()) ? null : date.toISOString().replace(/(?:\.000)?Z$/, "");
}

/** Values in the shapes DuckDB results have, so charts can't tell the engines apart. */
export function decodeSnowflakeValue(value: unknown, type: string): unknown {
  if (typeof value !== "string") return null;
  switch (type) {
    case "fixed":
    case "real":
    case "decfloat":
      return finiteOrNull(Number(value));
    case "boolean":
      return value === "true" || value === "1";
    case "date":
      return isoDateTime(String(Number(value) * 86_400))?.slice(0, 10) ?? null;
    // Seconds since midnight.
    case "time":
      return isoDateTime(value)?.replace(/^1970-01-01T/, "") ?? null;
    case "timestamp_ltz":
    case "timestamp_ntz":
    case "timestamp_tz":
      return isoDateTime(value);
    default:
      return value;
  }
}

const HANDLE_RE = /^[A-Za-z0-9-]{8,64}$/;

export type RunningStatement = {
  result: Promise<QueryResult>;
  /** Stops the statement in Snowflake too, so its warehouse is freed. */
  cancel(): void;
};

export type SnowflakeClient = {
  /** One of the planner's statements. Rows are capped at `MAX_ROWS`; columns are in the planner's lower case. */
  run(connection: SnowflakeConnectionInput, sql: string): RunningStatement;
  /** Connects, and lists what the role can read. */
  listRelations(connection: SnowflakeConnectionInput): Promise<LiveRelation[]>;
  describeRelation(connection: SnowflakeConnectionInput, table: LiveTableRef): Promise<{ fields: Field[]; skipped: SkippedColumn[] }>;
  preview(connection: SnowflakeConnectionInput, table: LiveTableRef): Promise<QueryResult>;
};

export function createSnowflakeClient(fetchFn: SnowflakeFetch = fetch): SnowflakeClient {
  function execute(connection: SnowflakeConnectionInput, statement: string, warehouse: boolean): RunningStatement {
    const base = `https://${snowflakeHost(connection.account)}/api/v2/statements`;
    const stopping = new AbortController();
    const stopped = Promise.withResolvers<never>();
    let handle: string | null = null;
    let running = true;

    const request = (path: string, method: "GET" | "POST", timeoutMs: number, signal?: AbortSignal, body?: object) => {
      const timeout = AbortSignal.timeout(timeoutMs);
      return fetchFn(`${base}${path}`, {
        method,
        // Never followed: the token goes only to the account's own host.
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          authorization: `Bearer ${snowflakeToken(connection)}`,
          "x-snowflake-authorization-token-type": "KEYPAIR_JWT",
          accept: "application/json",
          "content-type": "application/json",
          "user-agent": "querycast",
        },
        ...(body && { body: JSON.stringify(body) }),
      });
    };

    function cancelInSnowflake(): void {
      if (handle === null || !running) return;
      running = false;
      request(`/${handle}/cancel`, "POST", REQUEST_TIMEOUT_MS).then((response) => response.body?.cancel()).catch(() => undefined);
    }
    function stop(reason: ConnectionError): void {
      if (stopping.signal.aborted) return;
      stopping.abort(reason);
      stopped.reject(reason);
      cancelInSnowflake();
    }
    const receiver = createReceiver((reason) =>
      stop(reason === "too_large" ? new ConnectionError("too_large", TOO_LARGE) : new ConnectionError("busy", "The server is busy with other large results. Try again in a moment.")),
    );
    const deadline = setTimeout(() => stop(new ConnectionError("timeout", TIMED_OUT)), ANSWER_TIMEOUT_MS);

    async function send(path: string, method: "GET" | "POST", signal: AbortSignal | undefined, body?: object): Promise<Answer> {
      let status = 0;
      try {
        const response = await request(path, method, REQUEST_TIMEOUT_MS, signal, body);
        status = response.status;
        if (status >= 300 && status < 400) {
          void response.body?.cancel();
          throw unreadable(`HTTP ${status} redirect`);
        }
        const text = await readText(response, receiver, stopping.signal, signal ? 0 : MAX_HANDLE_BYTES);
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw unreadable(`HTTP ${status} without an object`);
        return { status, body: parsed as Record<string, unknown> };
      } catch (error) {
        if (error instanceof ConnectionError) throw error;
        // A page instead of JSON: a proxy's, or no such account.
        if (error instanceof SyntaxError) {
          if (status >= 400) return { status, body: {} };
          throw unreadable(`HTTP ${status} without JSON`);
        }
        throw new ConnectionError("unreachable", "Couldn't reach Snowflake. Check the account identifier, and that this server can connect to it.", String(error));
      }
    }

    async function work(): Promise<QueryResult> {
      const { role } = connection;
      // Not aborted by a cancel: without the handle, the statement couldn't be stopped.
      let answer = await send(`?async=true&requestId=${crypto.randomUUID()}`, "POST", undefined, {
        statement,
        timeout: STATEMENT_TIMEOUT_MS / 1000,
        ...(warehouse && { warehouse: snowflakeName(connection.warehouse) }),
        ...(role && { role: snowflakeName(role) }),
        parameters: { timezone: "UTC", rows_per_resultset: MAX_ROWS + 1, multi_statement_count: "1", query_tag: "querycast" },
      });
      const { statementHandle } = answer.body;
      if (typeof statementHandle === "string" && HANDLE_RE.test(statementHandle)) handle = statementHandle;
      if (stopping.signal.aborted) {
        cancelInSnowflake();
        stopping.signal.throwIfAborted();
      }
      for (let wait = FIRST_POLL_MS; answer.status === 202 || (handle !== null && answer.status === 429); wait = Math.min(wait * 2, MAX_POLL_MS)) {
        if (handle === null) throw unreadable("no statement handle");
        await new Promise((resolve) => setTimeout(resolve, wait));
        stopping.signal.throwIfAborted();
        answer = await send(`/${handle}`, "GET", stopping.signal);
      }
      // It has ended in Snowflake, one way or the other.
      if (answer.status === 200 || answer.status === 422 || answer.status === 408) running = false;
      if (answer.status !== 200) throw failure(answer);

      const columns = readColumns(answer.body);
      const { partitionInfo } = answer.body.resultSetMetaData as { partitionInfo?: unknown };
      const partitions = Array.isArray(partitionInfo) ? partitionInfo.length : 1;
      const rows: unknown[][] = [];
      for (let i = 0; ; i++) {
        if (!Array.isArray(answer.body.data)) throw unreadable("no data");
        for (const row of answer.body.data as unknown[]) {
          if (rows.length > MAX_ROWS) break;
          if (!Array.isArray(row)) throw unreadable("a row that isn't a list");
          rows.push(columns.map(({ type }, c) => decodeSnowflakeValue(row[c], type)));
        }
        if (i + 1 >= partitions || rows.length > MAX_ROWS) break;
        if (handle === null) throw unreadable("no statement handle");
        answer = await send(`/${handle}?partition=${i + 1}`, "GET", stopping.signal);
        if (answer.status !== 200) throw failure(answer);
      }
      const truncated = rows.length > MAX_ROWS;
      return { columns: columns.map((c) => c.name), rows: rows.slice(0, MAX_ROWS), ...(truncated && { truncated }) };
    }

    const finished = work().catch((error: unknown) => {
      cancelInSnowflake();
      throw stopping.signal.aborted ? stopping.signal.reason : error;
    });
    // A cancel answers at once, while the statement is still being stopped.
    finished.catch(() => undefined);
    const result = Promise.race([finished, stopped.promise]).finally(() => {
      clearTimeout(deadline);
      receiver.end();
    });
    return { result, cancel: () => stop(new ConnectionError("cancelled", "The query was cancelled.")) };
  }

  /** `SHOW` and `DESCRIBE` read metadata, which needs no warehouse. */
  async function metadata(connection: SnowflakeConnectionInput, statement: string) {
    const { columns, rows } = await execute(connection, statement, false).result;
    const at = new Map(columns.map((name, i) => [name.toLowerCase(), i]));
    return rows.map((row) => (name: string) => {
      const value = row[at.get(name) ?? -1];
      return typeof value === "string" ? value : "";
    });
  }

  async function describeRelation(connection: SnowflakeConnectionInput, table: LiveTableRef) {
    const fields: Field[] = [];
    const skipped: SkippedColumn[] = [];
    for (const column of await metadata(connection, `DESCRIBE TABLE ${snowflakeTablePath(table)}`)) {
      const name = column("name");
      const nativeType = column("type");
      const type = fieldTypeOf(nativeType);
      if (!type) {
        skipped.push({ name, type: nativeType });
        continue;
      }
      const description = column("comment");
      fields.push({
        id: name,
        sourceName: name,
        name,
        type,
        role: type === "number" ? "metric" : "dimension",
        nativeType,
        ...(type === "number" && { defaultAgg: "sum" as const }),
        ...(description && { description: description.slice(0, 500) }),
      });
    }
    return { fields, skipped };
  }

  return {
    run(connection, sql) {
      if (!/^\s*(?:SELECT|WITH)\b/i.test(sql)) throw new Error("Only a SELECT may run on Snowflake");
      const { result, cancel } = execute(connection, sql, true);
      return { result: result.then((r) => ({ ...r, columns: r.columns.map((name) => name.toLowerCase()) })), cancel };
    },

    async listRelations(connection) {
      const database = connection.database && snowflakeName(connection.database);
      const warehouse = snowflakeName(connection.warehouse);
      const [warehouses, objects] = await Promise.all([
        metadata(connection, "SHOW WAREHOUSES"),
        metadata(connection, `SHOW TERSE OBJECTS IN ${database ? `DATABASE "${database.replaceAll('"', '""')}"` : "ACCOUNT"} LIMIT ${MAX_LISTED}`),
      ]);
      if (!warehouses.some((row) => row("name") === warehouse)) {
        throw new ConnectionError("not_found", `This role can't use a warehouse named ${warehouse}. Check the name, or grant the role USAGE on it.`);
      }
      if (objects.length >= MAX_LISTED) {
        throw new ConnectionError(
          "too_large",
          database
            ? `This role can see ${MAX_LISTED.toLocaleString("en")} tables or more in this database, too many to list. Use a role that can read only the ones you chart.`
            : `This role can see ${MAX_LISTED.toLocaleString("en")} tables or more, too many to list. Enter a database to list only its tables.`,
        );
      }
      return objects
        .map((row) => ({ catalog: row("database_name"), schema: row("schema_name"), name: row("name"), kind: row("kind").includes("VIEW") ? ("view" as const) : ("table" as const) }))
        .filter((r) => r.catalog && r.schema && r.name && r.schema !== "INFORMATION_SCHEMA");
    },

    describeRelation,

    async preview(connection, table) {
      const { fields } = await describeRelation(connection, table);
      if (fields.length === 0) return { columns: [], rows: [] };
      const columns = fields.map((f) => `"${f.sourceName.replaceAll('"', '""')}"`).join(", ");
      return execute(connection, `SELECT ${columns} FROM ${snowflakeTablePath(table)} LIMIT ${PREVIEW_ROWS}`, true).result;
    },
  };
}

/** By the type's name, without its length or collation. Semi-structured, geospatial, binary and vector columns can't be charted. */
function fieldTypeOf(nativeType: string): FieldType | null {
  switch (/^[A-Z_]*/i.exec(nativeType)![0].toUpperCase()) {
    case "NUMBER":
    case "FLOAT":
    case "DECFLOAT":
      return "number";
    case "BOOLEAN":
      return "boolean";
    case "DATE":
    case "TIMESTAMP_NTZ":
    case "TIMESTAMP_LTZ":
    case "TIMESTAMP_TZ":
      return "date";
    case "VARCHAR":
    case "TIME":
      return "text";
    default:
      return null;
  }
}
