/**
 * Runs statements on an editor's Databricks SQL warehouse, over the Statement Execution API. A statement starts with a
 * token that may only read (`sql:restricted-query`). That one can't follow or cancel what it started, so a second token
 * does, and both are fetched first: a statement QueryCast couldn't stop never starts. The workspace may be hostile and
 * ignore the row limit or the clock, so this side drops an answer that is too large and cancels one that takes too long.
 */
import type { SkippedColumn, LiveRelation } from "../../src/data/liveSources";
import type { DatabricksConnectionInput } from "../../src/data/databricks";
import type { Field, FieldType, LiveTableRef } from "../../src/document/types";
import { databricksTablePath, isDatabricksIdentifier } from "../../src/query/databricksDialect";
import { finiteOrNull, LIVE_RESULT_ROWS, type QueryResult } from "../../src/query/result";
import { createAccessTokenCache } from "../google/tokenCache";
import { ConnectionError, type ConnectionErrorKind } from "../live/connectionError";
import { createReceiver, type Receiver } from "../live/receiveBudget";

export const STATEMENT_TIMEOUT_MS = 60_000;
export const MAX_ROWS = LIVE_RESULT_ROWS;
export const PREVIEW_ROWS = 20;
/** The least the API accepts. A statement has no ID to cancel it by until this first call returns. */
const FIRST_WAIT_SECONDS = 5;
const HTTP_TIMEOUT_MS = 20_000;
const FIRST_POLL_MS = 250;
const MAX_POLL_MS = 2_000;
const MAX_TOKEN_SECONDS = 3_600;

const READ_SCOPE = "sql:restricted-query";
/** To poll, read further chunks and cancel. */
const FOLLOW_SCOPE = "sql";

const STATEMENTS = "/api/2.0/sql/statements";

const TIMED_OUT = `The query took longer than ${STATEMENT_TIMEOUT_MS / 1000} seconds. Narrow your filters or show fewer rows.`;
const NOT_STARTED = `The SQL warehouse didn't start this query within ${STATEMENT_TIMEOUT_MS / 1000} seconds. It may still be starting up. Try again in a moment.`;
const TOO_LARGE = "This result is too large to show. Narrow your filters, or show fewer rows, or fewer or shorter fields.";
const CANCELLED = "The query was cancelled.";

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
  ) {
    super(`HTTP ${status} ${code}: ${detail}`.slice(0, 2_000));
  }
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** What a parsed value takes in memory beyond its text: a hostile answer of `[],[],…` is small on the wire only. */
const ARRAY_BYTES = 64;
const VALUE_BYTES = 16;

function costOf(chunk: Uint8Array): number {
  let cost = chunk.byteLength;
  for (const byte of chunk) {
    if (byte === 0x2c) cost += VALUE_BYTES;
    else if (byte === 0x5b || byte === 0x7b) cost += ARRAY_BYTES;
  }
  return cost;
}

async function readJson(response: Response, receiver: Receiver, signal: AbortSignal): Promise<Json> {
  const decoder = new TextDecoder();
  let body = "";
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    receiver.receive(costOf(value));
    signal.throwIfAborted();
    body += decoder.decode(value, { stream: true });
  }
  try {
    return object(JSON.parse(body + decoder.decode()));
  } catch {
    if (response.ok) throw new HttpError(response.status, "", "The answer isn't JSON");
    return {};
  }
}

/** What an error says went wrong, by its error class (`[TABLE_OR_VIEW_NOT_FOUND]`) or API code. */
const FAILURES: readonly [RegExp, ConnectionErrorKind, string][] = [
  [/inline byte limit|disposition=external_links/i, "too_large", TOO_LARGE],
  [/\[?(?:TABLE_OR_VIEW|SCHEMA|CATALOG)_NOT_FOUND|NO_SUCH_(?:CATALOG|SCHEMA|TABLE)|(?:CATALOG|SCHEMA|TABLE)_DOES_NOT_EXIST/, "not_found", "The table or view could not be found."],
  [/INSUFFICIENT_PERMISSIONS|PERMISSION_DENIED|UNAUTHORIZED_ACCESS|SQLSTATE: 42501/, "no_access", "The service principal isn't allowed to read this table. It needs USE CATALOG, USE SCHEMA and SELECT."],
  [/STATEMENT_TIMEOUT|DEADLINE_EXCEEDED|timed out/, "timeout", TIMED_OUT],
  [/RESOURCE_EXHAUSTED|TEMPORARILY_UNAVAILABLE|UNDER_MAINTENANCE/, "busy", "The SQL warehouse is busy or unavailable. Try again in a moment."],
  [/BAD_REQUEST/, "invalid_query", "Databricks couldn't run this query."],
];

function statementError(error: Json): ConnectionError {
  const detail = `${text(error.error_code)}: ${text(error.message)}`.slice(0, 2_000);
  // Databricks quotes the statement at the end, and a filter's text could name any error.
  const [reason = ""] = detail.split("== SQL");
  const known = FAILURES.find(([pattern]) => pattern.test(reason));
  return known ? new ConnectionError(known[1], known[2], detail) : new ConnectionError("error", "Databricks couldn't complete this query.", detail);
}

function mapError(error: unknown): ConnectionError {
  if (error instanceof ConnectionError) return error;
  if (!(error instanceof HttpError)) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return new ConnectionError("unreachable", "Couldn't reach the Databricks workspace. Check its host name.", detail);
  }
  const { status, message } = error;
  if (status === 401) return new ConnectionError("auth_failed", "Databricks refused the service principal's login. Check that it belongs to this workspace.", message);
  // Reading a table is refused inside a statement's own answer, so this is about the warehouse.
  if (status === 403) return new ConnectionError("unavailable", "The service principal can't use this SQL warehouse. Give it the Can use permission on the warehouse.", message);
  if (status === 404 || (status === 400 && /warehouse|endpoint/i.test(message))) {
    return new ConnectionError("unavailable", "That SQL warehouse can't be found in this workspace. Check its ID.", message);
  }
  if (status === 429) return new ConnectionError("busy", "Databricks is limiting requests from this workspace. Try again in a moment.", message);
  if (status === 400) return new ConnectionError("invalid_query", "Databricks couldn't run this query.", message);
  return new ConnectionError("unreachable", "The Databricks workspace isn't answering properly. Try again in a moment.", message);
}

const NUMBERS = new Set(["TINYINT", "SMALLINT", "INT", "BIGINT", "FLOAT", "DOUBLE", "DECIMAL"]);
const DATES = new Set(["DATE", "TIMESTAMP", "TIMESTAMP_NTZ"]);
const TEXTS = new Set(["STRING", "CHAR", "VARCHAR"]);

/** `DECIMAL(12,2)` -> `DECIMAL`, `ARRAY<INT>` -> `ARRAY`. */
const baseType = (typeText: string) => typeText.toUpperCase().replace(/[(<\s].*$/s, "");

function fieldTypeOf(type: string): FieldType | null {
  if (NUMBERS.has(type)) return "number";
  if (DATES.has(type)) return "date";
  if (TEXTS.has(type)) return "text";
  return type === "BOOLEAN" ? "boolean" : null;
}

/** `2026-01-02T03:04:05.123Z` or `2026-01-02 03:04:05.123` -> `2026-01-02T03:04:05.123` in UTC, the DuckDB result convention. */
function isoDateTime(value: string): string {
  const offset = /[+-]\d{2}:?\d{2}$/.test(value) ? new Date(value.replace(" ", "T")) : null;
  const utc = offset && !Number.isNaN(offset.getTime()) ? offset.toISOString() : value;
  const [base, fraction = ""] = utc.replace(/Z$/, "").replace(" ", "T").split(".");
  const ms = fraction.slice(0, 3).padEnd(3, "0");
  return ms === "000" ? base! : `${base}.${ms}`;
}

/** Values in the shapes DuckDB results have, so charts can't tell the engines apart. The API sends every value as text. */
export function decodeDatabricksValue(value: unknown, type: string): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return typeof value === "object" ? JSON.stringify(value) : value;
  if (NUMBERS.has(type)) return finiteOrNull(Number(value));
  if (type === "BOOLEAN") return value === "true";
  return type.startsWith("TIMESTAMP") ? isoDateTime(value) : value;
}

type Column = { name: string; typeText: string };
type Rows = { columns: Column[]; rows: unknown[][]; truncated: boolean };

export type RunningQuery = {
  result: Promise<QueryResult>;
  /** Asks Databricks to stop the statement. */
  cancel(): void;
};

export type TableColumns = { fields: Field[]; skipped: SkippedColumn[] };

export type DatabricksClient = {
  /** Runs `sql` read-only; the rows are capped at `MAX_ROWS`. `key` names the stored connection, and changes with its details. */
  run(key: string, connection: DatabricksConnectionInput, sql: string): RunningQuery;
  listTables(key: string, connection: DatabricksConnectionInput): Promise<LiveRelation[]>;
  describeTable(key: string, connection: DatabricksConnectionInput, table: LiveTableRef): Promise<TableColumns>;
  /** Forgets the tokens for `key`. */
  discard(key: string): Promise<void>;
  /** Cancels what is running. */
  close(): Promise<void>;
};

/** For tests. */
export type ClientOptions = { fetch?: Fetch; timeoutMs?: number };

export function createDatabricksClient(options: ClientOptions = {}): DatabricksClient {
  const fetchFn: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? STATEMENT_TIMEOUT_MS;
  const tokens = createAccessTokenCache();
  const running = new Map<Promise<unknown>, () => void>();

  /** One request, given up when `signal` aborts or it takes too long. Never follows a redirect: it carries a secret. */
  async function send(url: string, init: RequestInit, receiver: Receiver, signal: AbortSignal): Promise<Json> {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]);
    const response = await fetchFn(url, { ...init, redirect: "error", signal: limit });
    const body = await readJson(response, receiver, limit);
    if (response.ok) return body;
    throw new HttpError(response.status, text(body.error_code) || text(body.error), text(body.message) || text(body.error_description));
  }

  /** Shared by every statement waiting for it, so none of them can stop it or pay for its bytes. */
  async function mint({ host, clientId, clientSecret }: DatabricksConnectionInput, scope: string) {
    const stop = new AbortController();
    const receiver = createReceiver(() => stop.abort());
    try {
      const body = await send(
        `https://${host}/oidc/v1/token`,
        {
          method: "POST",
          headers: { authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "client_credentials", scope }).toString(),
        },
        receiver,
        stop.signal,
      );
      const accessToken = text(body.access_token);
      if (!/^[\x21-\x7e]{1,16384}$/.test(accessToken)) throw new HttpError(200, "", "The token answer has no token");
      const expiresIn = typeof body.expires_in === "number" ? Math.min(body.expires_in, MAX_TOKEN_SECONDS) : 0;
      return { accessToken, expiresIn };
    } catch (error) {
      if (error instanceof HttpError && /scope/i.test(error.message)) {
        throw new ConnectionError("auth_failed", "The service principal's secret doesn't allow SQL. Create one with full access to the sql scope, or without scopes.", error.message);
      }
      if (error instanceof HttpError && (error.status === 400 || error.status === 401 || error.status === 403)) {
        throw new ConnectionError("auth_failed", "Databricks refused the client ID or secret.", error.message);
      }
      throw error;
    } finally {
      receiver.end();
    }
  }

  const tokenFor = async (key: string, connection: DatabricksConnectionInput, scope: string) =>
    (await tokens.getOrMint(key, 0, () => mint(connection, scope), scope)).accessToken;

  type Call = { method: "GET" | "POST"; path: string; body?: Json; scope: string };

  /** A token refused before its time (its secret was replaced, or the clocks differ) is fetched again, once. */
  async function call(key: string, connection: DatabricksConnectionInput, { method, path, body, scope }: Call, receiver: Receiver, signal: AbortSignal): Promise<Json> {
    const attempt = async () =>
      send(
        `https://${connection.host}${path}`,
        {
          method,
          headers: { authorization: `Bearer ${await tokenFor(key, connection, scope)}`, ...(body && { "content-type": "application/json" }) },
          ...(body && { body: JSON.stringify(body) }),
        },
        receiver,
        signal,
      );
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401) throw error;
      tokens.invalidate(key);
      return attempt();
    }
  }

  /** Best effort, on its own: what made it necessary may have used up the statement's budget or time. */
  async function cancelStatement(key: string, connection: DatabricksConnectionInput, id: string): Promise<void> {
    const receiver = createReceiver(() => undefined);
    const request = () => call(key, connection, { method: "POST", path: `${STATEMENTS}/${id}/cancel`, body: {}, scope: FOLLOW_SCOPE }, receiver, new AbortController().signal);
    await request()
      .catch(request)
      .catch(() => undefined)
      .finally(() => receiver.end());
  }

  function start(key: string, connection: DatabricksConnectionInput, sql: string, maxRows: number): { result: Promise<Rows>; cancel(): void } {
    const stop = new AbortController();
    /** Why the statement was given up; set before the abort that ends its requests. */
    let given: ConnectionError | null = null;
    let id: string | null = null;
    let state = "";
    let settled = false;
    const wake = Promise.withResolvers<void>();
    const giveUp = (reason: ConnectionError) => {
      given ??= reason;
      wake.resolve();
      // Until the first call answers, there is no ID to cancel by.
      if (id !== null) stop.abort();
    };
    const receiver = createReceiver((reason) => {
      given ??= reason === "too_large" ? new ConnectionError("too_large", TOO_LARGE) : new ConnectionError("busy", "The server is busy with other large results. Try again in a moment.");
      stop.abort();
    });
    const timer = setTimeout(() => giveUp(new ConnectionError("timeout", state === "PENDING" ? NOT_STARTED : TIMED_OUT)), timeoutMs);
    const request = (spec: Omit<Call, "scope">, scope = FOLLOW_SCOPE) => call(key, connection, { ...spec, scope }, receiver, stop.signal);

    async function pause(ms: number): Promise<void> {
      let tick: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([wake.promise, new Promise<void>((resolve) => (tick = setTimeout(resolve, ms)))]);
      clearTimeout(tick);
    }

    async function execute(): Promise<Rows> {
      if (!/^\s*(SELECT|WITH)\b/i.test(sql)) throw new ConnectionError("invalid_query", "Only queries QueryCast builds can run.");
      await Promise.all([READ_SCOPE, FOLLOW_SCOPE].map((scope) => tokenFor(key, connection, scope)));
      if (given) throw given;
      let answer = await request(
        {
          method: "POST",
          path: STATEMENTS,
          body: {
            statement: sql,
            warehouse_id: connection.warehouseId,
            row_limit: maxRows,
            format: "JSON_ARRAY",
            disposition: "INLINE",
            wait_timeout: `${FIRST_WAIT_SECONDS}s`,
            on_wait_timeout: "CONTINUE",
          },
        },
        READ_SCOPE,
      );
      const statementId = text(answer.statement_id);
      if (/^[A-Za-z0-9-]{1,100}$/.test(statementId)) id = statementId;
      let wait = FIRST_POLL_MS;
      for (;;) {
        const status = object(answer.status);
        state = text(status.state);
        if (state === "SUCCEEDED") {
          settled = true;
          if (given) throw given;
          return await readRows(answer);
        }
        if (state !== "PENDING" && state !== "RUNNING") {
          settled = true;
          if (state === "CANCELED" || state === "CLOSED") throw new ConnectionError("cancelled", CANCELLED);
          throw statementError(object(status.error));
        }
        if (id === null) throw new HttpError(200, "", "The statement has no ID");
        if (given) throw given;
        await pause(wait);
        if (given) throw given;
        wait = Math.min(wait * 1.5, MAX_POLL_MS);
        answer = await request({ method: "GET", path: `${STATEMENTS}/${id}` });
      }
    }

    async function readRows(answer: Json): Promise<Rows> {
      const manifest = object(answer.manifest);
      const columns = list(object(manifest.schema).columns).map((raw) => {
        const column = object(raw);
        return { name: text(column.name), typeText: text(column.type_text) || text(column.type_name) };
      });
      const rows: unknown[][] = [];
      let chunk = object(answer.result);
      let index = 0;
      for (;;) {
        for (const row of list(chunk.data_array)) rows.push(list(row).slice(0, columns.length));
        const next = chunk.next_chunk_index;
        if (rows.length > maxRows || typeof next !== "number") break;
        // The next chunk's own link comes from the workspace, so its path is built here instead.
        if (!Number.isInteger(next) || next <= index || id === null) throw new HttpError(200, "", "The result's chunks are out of order");
        index = next;
        chunk = await request({ method: "GET", path: `${STATEMENTS}/${id}/result/chunks/${index}` });
      }
      const total = manifest.total_row_count;
      if (typeof total === "number" && rows.length < Math.min(total, maxRows)) throw new HttpError(200, "", `Got ${rows.length} of ${total} rows`);
      return { columns, rows: rows.slice(0, maxRows), truncated: manifest.truncated === true || rows.length > maxRows };
    }

    const result = execute()
      .catch(async (error: unknown) => {
        // Not awaited: the caller learns now, and `close` waits for it.
        if (id !== null && !settled) track(cancelStatement(key, connection, id), () => undefined);
        throw mapError(given ?? error);
      })
      .finally(() => {
        clearTimeout(timer);
        receiver.end();
      });
    const cancel = () => giveUp(new ConnectionError("cancelled", CANCELLED));
    track(result, cancel);
    return { result, cancel };
  }

  function track(work: Promise<unknown>, cancel: () => void): void {
    running.set(work, cancel);
    const forget = () => void running.delete(work);
    work.then(forget, forget);
  }

  const toResult = ({ columns, rows, truncated }: Rows): QueryResult => {
    const types = columns.map((c) => baseType(c.typeText));
    return { columns: columns.map((c) => c.name), rows: rows.map((row) => types.map((type, i) => decodeDatabricksValue(row[i], type))), ...(truncated && { truncated }) };
  };

  return {
    run(key, connection, sql) {
      const { result, cancel } = start(key, connection, sql, MAX_ROWS);
      return { result: result.then(toResult), cancel };
    },

    /** The metastore's own list, which leaves out every catalog, schema and table the principal has no privilege on. */
    async listTables(key, connection) {
      const { rows } = await start(
        key,
        connection,
        "SELECT table_catalog, table_schema, table_name, table_type FROM system.information_schema.tables " +
          "WHERE table_catalog <> 'system' AND table_schema <> 'information_schema' AND table_type <> 'METRIC_VIEW' " +
          `ORDER BY table_catalog = 'samples', table_catalog, table_schema, table_name LIMIT ${MAX_ROWS}`,
        MAX_ROWS,
      ).result;
      return rows.flatMap(([catalog, schema, name, type]) =>
        isDatabricksIdentifier(catalog) && isDatabricksIdentifier(schema) && isDatabricksIdentifier(name)
          ? [{ catalog, schema, name, kind: type === "VIEW" || type === "MATERIALIZED_VIEW" ? ("view" as const) : ("table" as const) }]
          : [],
      );
    },

    /** Selects from the table, so one the principal can only browse is refused here and not in a chart. */
    async describeTable(key, connection, table) {
      const { columns } = await start(key, connection, `SELECT * FROM ${databricksTablePath(table)} LIMIT 0`, 1).result;
      const fields: Field[] = [];
      const skipped: SkippedColumn[] = [];
      for (const { name, typeText } of columns) {
        const nativeType = baseType(typeText);
        const type = fieldTypeOf(nativeType);
        if (!type || !isDatabricksIdentifier(name)) skipped.push({ name, type: typeText });
        else {
          fields.push({
            id: name,
            sourceName: name,
            name,
            type,
            role: type === "number" ? "metric" : "dimension",
            nativeType,
            ...(type === "number" && { defaultAgg: "sum" as const }),
          });
        }
      }
      return { fields, skipped };
    },

    async discard(key) {
      tokens.invalidate(key);
    },

    async close() {
      while (running.size > 0) {
        for (const cancel of running.values()) cancel();
        await Promise.allSettled([...running.keys()]);
      }
    },
  };
}
