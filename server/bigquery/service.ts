/** BigQuery as a live source: its bindings, jobs and errors. The shared query path is `server/live/service.ts`. */
import { bigqueryDialect } from "../../src/query/dialect";
import { bigQueryTablePath } from "../../src/query/liveProtocol";
import type { Db } from "../db/schema";
import { CredentialUnavailable } from "../google/credentials";
import { BIGQUERY_READONLY_SCOPE, GoogleError } from "../google/google";
import type { TokenMinter } from "../google/tokenCache";
import { getCachedLiveResult, getCachedLiveResults, putCachedLiveResult } from "../live/cache";
import { SOURCE_UNAVAILABLE, type LiveBackend, type LiveHandle } from "../live/service";
import { BigQueryError, type BigQueryApi } from "./client";
import { BIGQUERY_CACHE, clearBigQueryTableError, getBigQueryBinding, recordBigQueryBindingError } from "./store";

export const OWNER_CANNOT_EDIT_MESSAGE =
  "The Google account that connected this table can't edit this report any more. Reconnect the table with your own account.";

export function bigqueryBackend(deps: { db: Db; bq: BigQueryApi; minter: TokenMinter }): LiveBackend {
  const { db, bq, minter } = deps;
  const withToken = <T>(owner: string, run: (accessToken: string) => Promise<T>) =>
    minter.withAccessToken(owner, ({ accessToken }) => run(accessToken), BIGQUERY_READONLY_SCOPE);

  return {
    dialect: bigqueryDialect,
    coalesce: { backslashEscapes: true },
    ownerCannotEditMessage: OWNER_CANNOT_EDIT_MESSAGE,
    bindingOnly: true,
    serves: (source) => source.kind === "bigquery",

    async find(reportId, dataSourceId) {
      const binding = await getBigQueryBinding(db, reportId, dataSourceId);
      if (!binding) return null;
      const billingProjectId = binding.billingProjectId ?? binding.projectId;
      const owner = binding.credentialOwner;
      return {
        binding,
        table: bigQueryTablePath(binding),
        runKey: [billingProjectId, binding.location ?? "", binding.maxBytesBilled ?? "none"].join("\u0000"),
        async run(sql) {
          const started = await withToken(owner, (token) =>
            bq.startQuery(token, billingProjectId, { sql, location: binding.location, maxBytesBilled: binding.maxBytesBilled }),
          );
          if (started.status === "ready") return started;
          const { jobId, location } = started;
          const handle: LiveHandle = {
            poll: () => withToken(owner, (token) => bq.pollQueryJob(token, billingProjectId, jobId, location)),
            cancel: () => withToken(owner, (token) => bq.cancelQueryJob(token, billingProjectId, jobId, location)),
          };
          return { status: "pending", handle };
        },
      };
    },

    refuse(binding, isEditor) {
      if (binding.lastErrorReason !== "account_replaced") return null;
      return {
        status: 409,
        body: {
          status: "error",
          error: isEditor
            ? "The Google account that connected this BigQuery table was replaced. Reconnect it to run queries."
            : SOURCE_UNAVAILABLE,
          code: "auth_required",
        },
      };
    },

    getCached: (key, now) => getCachedLiveResult(db, BIGQUERY_CACHE, key, now),
    getCachedMany: (key, now) => getCachedLiveResults(db, BIGQUERY_CACHE, key, now),
    putCached: (entry, now) => putCachedLiveResult(db, BIGQUERY_CACHE, entry, now),
    brokenReason: (error) =>
      error instanceof BigQueryError && (error.kind === "no_access" || error.kind === "not_found") ? error.kind : null,
    recordError: (reportId, dataSourceId, reason, now) => recordBigQueryBindingError(db, reportId, dataSourceId, reason, now),
    clearError: (reportId, dataSourceId, now) => clearBigQueryTableError(db, reportId, dataSourceId, now),

    errorResponse(error, fail, log, context) {
      if (error instanceof CredentialUnavailable) {
        if (error.reason === "missing_scope") {
          return fail(403, "auth_required", "BigQuery access hasn't been granted yet. Connect BigQuery to allow read-only access.", SOURCE_UNAVAILABLE);
        }
        return fail(409, "auth_required", "Google connection expired or disconnected. Reconnect Google to run BigQuery queries.", SOURCE_UNAVAILABLE);
      }
      if (error instanceof GoogleError) {
        if (error.kind === "unauthorized" || error.kind === "invalid_grant") {
          return fail(409, "auth_required", "Google connection expired. Reconnect Google to run BigQuery queries.", SOURCE_UNAVAILABLE);
        }
        if (error.kind === "rate_limited") {
          return fail(
            429,
            "rate_limited",
            "Google is busy. Please wait a moment and try again.",
            "This data source is temporarily busy. Try again in a moment.",
            error.retryAfterSeconds ?? 30,
          );
        }
        return fail(502, "no_access", "Couldn't authenticate with Google. Try again.", "This data source is temporarily unavailable.");
      }
      if (!(error instanceof BigQueryError)) return null;
      log.warn(`BigQuery ${context} failed (${error.kind}, HTTP ${error.status}): ${error.reason ?? "unknown"}`);
      switch (error.kind) {
        case "bytes_limit":
          return fail(
            400,
            "bytes_limit",
            "Query exceeded the maximum bytes billed limit. Raise the limit in the data source settings or narrow your filters.",
            "This query exceeds the report's data scan limit. Try narrowing your filters.",
          );
        case "rate_limited":
          return fail(
            429,
            "rate_limited",
            "BigQuery rate limit reached. Wait a moment and try again.",
            "This data source is temporarily busy. Try again in a moment.",
            error.retryAfterSeconds ?? 30,
          );
        case "quota_exceeded":
          return fail(429, "quota_exceeded", "BigQuery quota exceeded. Try again later.", "This data source is temporarily busy. Try again later.");
        case "no_access":
          return fail(
            403,
            "no_access",
            "The connected Google account doesn't have permission to query this table or billing project.",
            "This data source is currently unavailable.",
          );
        case "not_found":
          return fail(404, "no_access", "The bound BigQuery table or view could not be found.", "This data source is currently unavailable.");
        case "billing":
          return fail(
            403,
            "quota_exceeded",
            "The billing project can't run queries: enable billing on it, or choose another billing project in the data source settings.",
            SOURCE_UNAVAILABLE,
          );
        case "too_large":
          return fail(
            400,
            "invalid_spec",
            "This query's result is too large for BigQuery to return. Add a filter or show fewer rows.",
            "This visualization couldn't be loaded. Try narrowing your filters.",
          );
        case "job_not_found":
          return fail(404, "job_not_found", "The BigQuery query job expired. Please try again.", "The query expired. Please try again.");
        case "invalid_query":
          return fail(400, "invalid_spec", error.message, "This visualization couldn't be loaded.");
        default:
          return fail(502, "timeout", "BigQuery couldn't complete this query. Try again.", "This visualization couldn't be loaded. Try again.");
      }
    },
  };
}
