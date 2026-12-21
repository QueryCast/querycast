/**
 * Never polls in a loop: an unfinished query returns `pending` at once and the caller polls. `getTable` and
 * `listTableData` are free calls; only queries are billed.
 */
import type { Field } from "../../src/document/types";
import { LIVE_RESULT_ROWS, type QueryResult } from "../../src/query/result";
import { GoogleError } from "../google/google";
import {
  decodeBigQueryRows,
  fieldsFromBigQuerySchema,
  type BigQueryRawRow,
  type BigQuerySchemaField,
  type SkippedBigQueryColumn,
} from "./schema";

export const DEFAULT_BIGQUERY_BASE_URL = "https://bigquery.googleapis.com/bigquery/v2";
export const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
/** Short long-poll wait so slow >10 s jobs return as soon as BigQuery finishes instead of waiting out client poll ticks. */
export const DEFAULT_POLL_TIMEOUT_MS = 2_000;
export const DEFAULT_QUERY_MAX_RESULTS = LIVE_RESULT_ROWS;
export const MAX_QUERY_MAX_RESULTS = 50_000;
export const MAX_PREVIEW_ROWS = 20;

const HTTP_TIMEOUT_MS = 25_000;
const SUPPORTED_TABLE_TYPES = new Set(["TABLE", "VIEW", "MATERIALIZED_VIEW", "SNAPSHOT", "CLONE", "EXTERNAL"]);

export type BigQueryTableRef = {
  projectId: string;
  datasetId: string;
  tableId: string;
};

export type BigQueryTableMetadata = {
  projectId: string;
  datasetId: string;
  tableId: string;
  tableType: string;
  location: string | null;
  rowCount: number | null;
  fields: Field[];
  schemaFields: BigQuerySchemaField[];
  skipped: SkippedBigQueryColumn[];
};

export type BigQueryQueryOptions = {
  sql: string;
  location?: string | null;
  maxBytesBilled?: number | null;
  timeoutMs?: number;
  maxResults?: number;
};

export type BigQueryStartResult =
  | { status: "ready"; result: QueryResult; bytesProcessed: number | null; location: string | null }
  | { status: "pending"; jobId: string; location: string | null };

export type BigQueryPollResult =
  | { status: "pending" }
  | { status: "ready"; result: QueryResult; bytesProcessed: number | null };

export type BigQueryErrorKind =
  | "bytes_limit"
  | "no_access"
  | "not_found"
  | "job_not_found"
  | "quota_exceeded"
  | "rate_limited"
  | "invalid_query"
  | "unsupported_table_type"
  | "unavailable"
  /** The table is fine: fix the billing project in settings. */
  | "billing"
  /** The table is fine: narrow the query. */
  | "too_large"
  | "error";

export class BigQueryError extends Error {
  constructor(
    readonly kind: BigQueryErrorKind,
    message: string,
    readonly status: number,
    readonly reason?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "BigQueryError";
  }
}

export interface BigQueryApi {
  getTable(accessToken: string, ref: BigQueryTableRef): Promise<BigQueryTableMetadata>;
  listTableData(
    accessToken: string,
    ref: BigQueryTableRef,
    schemaFields: readonly BigQuerySchemaField[],
    maxResults?: number,
  ): Promise<QueryResult>;
  startQuery(accessToken: string, billingProjectId: string, options: BigQueryQueryOptions): Promise<BigQueryStartResult>;
  pollQueryJob(
    accessToken: string,
    billingProjectId: string,
    jobId: string,
    location?: string | null,
    maxResults?: number,
  ): Promise<BigQueryPollResult>;
  cancelQueryJob(accessToken: string, billingProjectId: string, jobId: string, location?: string | null): Promise<void>;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

type BigQueryRestError = {
  error?: {
    code?: number;
    message?: string;
    errors?: { reason?: string; message?: string }[];
  };
};

type BigQueryTableResponse = {
  type?: string;
  location?: string;
  numRows?: string;
  schema?: { fields?: BigQuerySchemaField[] };
};

type BigQueryTableDataResponse = {
  rows?: BigQueryRawRow[];
};

type BigQueryQueryResponse = {
  jobComplete?: boolean;
  jobReference?: { projectId?: string; jobId?: string; location?: string };
  schema?: { fields?: BigQuerySchemaField[] };
  rows?: BigQueryRawRow[];
  pageToken?: string;
  totalRows?: string;
  totalBytesProcessed?: string;
  errors?: { reason?: string; message?: string }[];
};

const enc = encodeURIComponent;

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
}

function mapReasonToKind(
  status: number,
  reason: string | undefined,
  context: "table" | "query" | "job",
): BigQueryErrorKind {
  if (reason === "bytesBilledLimitExceeded" || reason === "maximumBytesBilled") return "bytes_limit";
  if (reason === "rateLimitExceeded" || status === 429) return "rate_limited";
  if (reason === "quotaExceeded" || reason === "quotaExceededException") return "quota_exceeded";
  if (reason === "billingNotEnabled" || reason === "billingTierLimitExceeded") return "billing";
  if (reason === "responseTooLarge" || reason === "resourcesExceeded") return "too_large";
  if (reason === "accessDenied" || reason === "forbidden") return "no_access";
  // Any other 403 only means "can't read the table" when reading the table itself; for a query it can be many things
  // (an organisation policy, a disabled API) that must not mark the binding broken.
  if (status === 403) return context === "table" ? "no_access" : "error";
  if (status === 404 || reason === "notFound") return context === "job" ? "job_not_found" : "not_found";
  if (status === 400 || reason === "invalidQuery" || reason === "invalid") return "invalid_query";
  if (status >= 500 || reason === "backendError" || reason === "internalError") return "unavailable";
  return "error";
}

/** `errors` may hold warnings on a job that succeeded: they count only when a finished job has no schema. */
function throwIfFailed(body: BigQueryQueryResponse, context: "query" | "job"): void {
  const first = body.errors?.[0];
  if (!first || !body.jobComplete || body.schema) return;
  throw new BigQueryError(mapReasonToKind(400, first.reason, context), first.message || "BigQuery query failed.", 400, first.reason);
}

function parseIntOrNull(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function clampMaxResults(maxResults: number | undefined): number {
  const n = maxResults ?? DEFAULT_QUERY_MAX_RESULTS;
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_QUERY_MAX_RESULTS;
  return Math.min(Math.floor(n), MAX_QUERY_MAX_RESULTS);
}

export function createBigQueryApi(options: { baseUrl?: string; fetch?: FetchLike } = {}): BigQueryApi {
  const baseUrl = (options.baseUrl ?? DEFAULT_BIGQUERY_BASE_URL).replace(/\/+$/, "");
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));

  async function call<T>(
    url: string,
    accessToken: string,
    context: "table" | "query" | "job",
    init?: { method?: "GET" | "POST"; body?: unknown },
  ): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: init?.method ?? "GET",
        redirect: "error",
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${accessToken}`,
          ...(init?.body !== undefined && { "content-type": "application/json" }),
        },
        ...(init?.body !== undefined && { body: JSON.stringify(init.body) }),
      });
    } catch {
      throw new BigQueryError("unavailable", "Could not reach BigQuery.", 503);
    }

    if (res.status === 401) {
      // So `withAccessToken` invalidates the cached token and retries once.
      throw new GoogleError("unauthorized");
    }

    const text = await res.text().catch(() => "");
    let parsed: BigQueryRestError & Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as BigQueryRestError & Record<string, unknown>) : {};
    } catch {
    }

    if (!res.ok) {
      const reason = parsed.error?.errors?.[0]?.reason;
      const message = parsed.error?.message || `BigQuery returned HTTP ${res.status}`;
      const kind = mapReasonToKind(res.status, reason, context);
      const retryAfter = kind === "rate_limited" ? parseRetryAfter(res.headers.get("retry-after")) : undefined;
      throw new BigQueryError(kind, message, res.status, reason, retryAfter);
    }
    return parsed as T;
  }

  async function collectCompletedResult(
    accessToken: string,
    billingProjectId: string,
    initial: BigQueryQueryResponse,
    location: string | null,
    maxResults: number,
  ): Promise<{ result: QueryResult; bytesProcessed: number | null }> {
    throwIfFailed(initial, "query");
    const schema = initial.schema?.fields ?? [];
    const firstDecoded = decodeBigQueryRows(initial.rows, schema);
    const rows = firstDecoded.rows.slice(0, maxResults);
    let truncated = firstDecoded.rows.length > rows.length;
    let pageToken = initial.pageToken;
    const jobProjectId = initial.jobReference?.projectId ?? billingProjectId;
    const jobId = initial.jobReference?.jobId;
    const effectiveLocation = initial.jobReference?.location ?? location;
    if (pageToken && !jobId && rows.length < maxResults) {
      throw new BigQueryError("error", "BigQuery returned a partial result without a job ID.", 502);
    }

    while (pageToken && jobId && rows.length < maxResults) {
      const remaining = maxResults - rows.length;
      const params = new URLSearchParams({
        timeoutMs: "0",
        maxResults: String(remaining),
        pageToken,
      });
      if (effectiveLocation) params.set("location", effectiveLocation);
      const page = await call<BigQueryQueryResponse>(
        `${baseUrl}/projects/${enc(jobProjectId)}/queries/${enc(jobId)}?${params.toString()}`,
        accessToken,
        "job",
      );
      throwIfFailed(page, "job");
      const pageSchema = page.schema?.fields ?? schema;
      const decoded = decodeBigQueryRows(page.rows, pageSchema);
      for (const row of decoded.rows) {
        if (rows.length >= maxResults) {
          truncated = true;
          break;
        }
        rows.push(row);
      }
      pageToken = page.pageToken;
    }

    const totalRows = parseIntOrNull(initial.totalRows);
    if (pageToken || (totalRows !== null && totalRows > rows.length)) truncated = true;
    return {
      result: { columns: firstDecoded.columns, rows, ...(truncated && { truncated }) },
      bytesProcessed: parseIntOrNull(initial.totalBytesProcessed),
    };
  }

  return {
    async getTable(accessToken, ref) {
      const url = `${baseUrl}/projects/${enc(ref.projectId)}/datasets/${enc(ref.datasetId)}/tables/${enc(ref.tableId)}`;
      const body = await call<BigQueryTableResponse>(url, accessToken, "table");
      const tableType = (body.type ?? "TABLE").toUpperCase();
      if (!SUPPORTED_TABLE_TYPES.has(tableType)) {
        throw new BigQueryError(
          "unsupported_table_type",
          `BigQuery ${tableType} objects aren't supported. Choose a table or view.`,
          400,
          "unsupportedTableType",
        );
      }
      const schemaFields = body.schema?.fields ?? [];
      const { fields, skipped } = fieldsFromBigQuerySchema(schemaFields);
      return {
        projectId: ref.projectId,
        datasetId: ref.datasetId,
        tableId: ref.tableId,
        tableType,
        location: body.location ?? null,
        rowCount: parseIntOrNull(body.numRows),
        fields,
        schemaFields,
        skipped,
      };
    },

    async listTableData(accessToken, ref, schemaFields, maxResults = MAX_PREVIEW_ROWS) {
      const limit = Math.max(1, Math.min(Math.floor(maxResults), MAX_PREVIEW_ROWS));
      const url = `${baseUrl}/projects/${enc(ref.projectId)}/datasets/${enc(ref.datasetId)}/tables/${enc(ref.tableId)}/data?maxResults=${limit}`;
      const body = await call<BigQueryTableDataResponse>(url, accessToken, "table");
      const { fields } = fieldsFromBigQuerySchema(schemaFields);
      const supportedNames = new Set(fields.map((f) => f.id));
      const includeIndices = schemaFields
        .map((field, index) => (supportedNames.has(field.name) ? index : -1))
        .filter((index) => index >= 0);
      return decodeBigQueryRows(body.rows, schemaFields, includeIndices);
    },

    async startQuery(accessToken, billingProjectId, options) {
      const maxResults = clampMaxResults(options.maxResults);
      const timeoutMs = options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
      const body = await call<BigQueryQueryResponse>(
        `${baseUrl}/projects/${enc(billingProjectId)}/queries`,
        accessToken,
        "query",
        {
          method: "POST",
          body: {
            query: options.sql,
            useLegacySql: false,
            // Short query mode: BigQuery skips creating a job when it can, and still returns a jobReference whenever
            // the query outlives `timeoutMs` or its results span more than one page.
            jobCreationMode: "JOB_CREATION_OPTIONAL",
            timeoutMs,
            maxResults,
            ...(options.location ? { location: options.location } : {}),
            ...(options.maxBytesBilled != null ? { maximumBytesBilled: String(options.maxBytesBilled) } : {}),
          },
        },
      );
      throwIfFailed(body, "query");
      const location = body.jobReference?.location ?? options.location ?? null;
      if (!body.jobComplete) {
        const jobId = body.jobReference?.jobId;
        if (!jobId) {
          throw new BigQueryError("error", "BigQuery returned an incomplete query without a job ID.", 502);
        }
        return { status: "pending", jobId, location };
      }
      const completed = await collectCompletedResult(accessToken, billingProjectId, body, location, maxResults);
      return { status: "ready", ...completed, location };
    },

    async pollQueryJob(accessToken, billingProjectId, jobId, location, maxResults) {
      const limit = clampMaxResults(maxResults);
      const params = new URLSearchParams({ timeoutMs: String(DEFAULT_POLL_TIMEOUT_MS), maxResults: String(limit) });
      if (location) params.set("location", location);
      const body = await call<BigQueryQueryResponse>(
        `${baseUrl}/projects/${enc(billingProjectId)}/queries/${enc(jobId)}?${params.toString()}`,
        accessToken,
        "job",
      );
      throwIfFailed(body, "job");
      if (!body.jobComplete) return { status: "pending" };
      const completed = await collectCompletedResult(accessToken, billingProjectId, body, location ?? null, limit);
      return { status: "ready", ...completed };
    },

    async cancelQueryJob(accessToken, billingProjectId, jobId, location) {
      const query = location ? `?location=${enc(location)}` : "";
      await call<unknown>(
        `${baseUrl}/projects/${enc(billingProjectId)}/jobs/${enc(jobId)}/cancel${query}`,
        accessToken,
        "job",
        { method: "POST" },
      );
    },
  };
}
