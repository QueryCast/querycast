/** PostgreSQL as a live source. The shared query path is `server/live/service.ts`. */
import { postgresDialect, postgresTablePath } from "../../src/query/dialect";
import type { Db } from "../db/schema";
import type { Cipher } from "../google/credentials";
import { getCachedLiveResult, getCachedLiveResults, putCachedLiveResult } from "../live/cache";
import { startWithin } from "../live/start";
import { SOURCE_UNAVAILABLE, type FailResponse, type LiveBackend, type LiveServiceResponse } from "../live/service";
import type { Logger } from "../log";
import { PostgresError, type PostgresPools } from "./client";
import {
  clearPostgresBindingError,
  getPostgresBinding,
  getPostgresConnection,
  POSTGRES_CACHE,
  recordPostgresBindingError,
  type PostgresBinding,
  type StoredPostgresConnection,
} from "./store";

export const POSTGRES_OWNER_CANNOT_EDIT_MESSAGE =
  "The person who connected this PostgreSQL table can't edit this report any more. Reconnect the table with your own connection.";

export const CONNECTION_UNAVAILABLE = new PostgresError(
  "unavailable",
  "The saved PostgreSQL connection for this table is gone or can't be read. Connect the table again.",
);

/** The connection a binding runs on, only while it still belongs to whoever the binding says it does. */
export async function bindingConnection(db: Db, cipher: Cipher, binding: PostgresBinding): Promise<StoredPostgresConnection> {
  const stored = await getPostgresConnection(db, cipher, binding.connectionId);
  if (!stored || stored.owner !== binding.credentialOwner) throw CONNECTION_UNAVAILABLE;
  return stored;
}

export function postgresErrorResponse(error: PostgresError, fail: FailResponse, log: Logger, context: string): LiveServiceResponse {
  log.warn(`PostgreSQL ${context} failed (${error.kind}): ${error.detail ?? error.message}`);
  switch (error.kind) {
    case "auth_failed":
    case "unavailable":
    case "blocked_host":
    case "ssl":
    case "version":
      return fail(409, "auth_required", error.message, SOURCE_UNAVAILABLE);
    case "no_access":
    case "not_found":
      return fail(error.kind === "not_found" ? 404 : 403, "no_access", error.message, "This data source is currently unavailable.");
    case "timeout":
      return fail(400, "timeout", error.message, "This visualization took too long to load. Try narrowing your filters.");
    case "busy":
      return fail(429, "rate_limited", error.message, "This data source is temporarily busy. Try again in a moment.", 5);
    case "cancelled":
      return fail(404, "job_not_found", "The query was cancelled. Please try again.", "The query was cancelled. Please try again.");
    case "too_large":
      return fail(400, "invalid_spec", error.message, "This visualization is too large to show. Try narrowing your filters.");
    case "invalid_query":
      return fail(400, "invalid_spec", error.message, "This visualization couldn't be loaded.");
    case "unreachable":
      return fail(502, "timeout", error.message, "This data source is temporarily unavailable. Try again in a moment.");
    default:
      return fail(502, "timeout", error.message, "This visualization couldn't be loaded. Try again.");
  }
}

export function postgresBackend(deps: { db: Db; cipher: Cipher; pools: PostgresPools }): LiveBackend {
  const { db, cipher, pools } = deps;
  return {
    dialect: postgresDialect,
    coalesce: { backslashEscapes: false },
    ownerCannotEditMessage: POSTGRES_OWNER_CANNOT_EDIT_MESSAGE,
    bindingOnly: true,
    serves: (source) => source.kind === "postgres",

    async find(reportId, dataSourceId) {
      const binding = await getPostgresBinding(db, reportId, dataSourceId);
      if (!binding) return null;
      return {
        binding,
        table: postgresTablePath(binding.schema, binding.table),
        runKey: binding.connectionId,
        async run(sql) {
          const stored = await bindingConnection(db, cipher, binding);
          return startWithin(pools.run(stored.poolKey, stored.connection, sql));
        },
      };
    },

    getCached: (key, now) => getCachedLiveResult(db, POSTGRES_CACHE, key, now),
    getCachedMany: (key, now) => getCachedLiveResults(db, POSTGRES_CACHE, key, now),
    putCached: (entry, now) => putCachedLiveResult(db, POSTGRES_CACHE, entry, now),
    brokenReason: (error) => (error instanceof PostgresError && (error.kind === "no_access" || error.kind === "not_found") ? error.kind : null),
    recordError: (reportId, dataSourceId, reason, now) => recordPostgresBindingError(db, reportId, dataSourceId, reason, now),
    clearError: (reportId, dataSourceId, now) => clearPostgresBindingError(db, reportId, dataSourceId, now),
    errorResponse: (error, fail, log, context) => (error instanceof PostgresError ? postgresErrorResponse(error, fail, log, context) : null),
  };
}
