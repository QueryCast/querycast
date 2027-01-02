/** Local sources: DuckDB answers from the data snapshot. The shared query path is `server/live/service.ts`. */
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { typedTableSql } from "../../src/data/cast";
import { duckdbDialect } from "../../src/query/dialect";
import { rawTableFor, tableFor } from "../../src/data/tables";
import { isLiveSource, type Field } from "../../src/document/types";
import { isCalculatedField } from "../../src/query/formula";
import { bindingFor } from "../bindings/store";
import { createBigQueryRateLimiter } from "../bigquery/rateLimit";
import type { BlobStore } from "../blobs/blobStore";
import { heldBlobs, referencesOf } from "../blobs/refs";
import type { Db } from "../db/schema";
import { SOURCE_UNAVAILABLE, type LiveBackend, type SavedReport } from "../live/service";
import { startWithin } from "../live/start";
import { keeperOf } from "../sources/links";
import { SnapshotQueryError, type Snapshot, type SnapshotEngine, type SnapshotTable } from "./engine";

/** Every table file names its one table the same, whichever source it came from. */
const SOURCE_ID = "snapshot";
/** Everyone on a link shares its budget, and everyone on a source that source's. These queries cost only this server's time, which the engine shares out. */
const LIMITS = { viewLinkPerMin: 6_000, viewLinkPerHour: 60_000, bindingPerMin: 12_000, bindingPerHour: 120_000, bindingMaxInFlight: 64, viewLinkMaxInFlight: 64 };

type Deps = { db: Db; blobs: Pick<BlobStore, "stream">; engine: SnapshotEngine; now: () => Date };

/**
 * The data snapshot a source reads: only ever one this server recorded for it, never one a request names. A signed-in
 * editor's draft may be ahead of the saved report (`report_files` has the newest upload) or behind its binding (new data
 * they haven't applied yet), so `wanted` picks among those records and is ignored when it is none of them.
 */
export async function snapshotHashOf(
  db: Db,
  reportId: string,
  dataSourceId: string,
  { report, workspaceId }: SavedReport,
  editor: { wanted?: string | undefined } | null,
): Promise<string | undefined> {
  const keeper = await keeperOf(db, reportId, dataSourceId);
  if (keeper === null) return undefined;
  const bound = (await bindingFor(db, keeper, dataSourceId))?.snapshotHash;
  const named = report.dataSources.find((source) => source.id === dataSourceId)?.snapshot?.hash;
  const saved = async () => (named ? (await heldBlobs(db, workspaceId, keeper, [named]))[0] : undefined);
  if (!editor && (bound || keeper === reportId)) return bound ?? (await saved());
  const file = await db
    .selectFrom("report_files")
    .innerJoin("blobs", (join) => join.onRef("blobs.workspace_id", "=", "report_files.workspace_id").onRef("blobs.sha256", "=", "report_files.sha256"))
    .select("report_files.sha256")
    .where("report_files.workspace_id", "=", workspaceId)
    .where("report_files.report_id", "=", keeper)
    .where("report_files.file_id", "=", dataSourceId)
    .where("blobs.kind", "=", "snapshot")
    .executeTakeFirst();
  // A report names a saved source's data as it was when the report was last saved, so the newest upload comes first.
  const known = (keeper === reportId ? [bound, await saved(), file?.sha256] : [bound, file?.sha256, await lastOf(db, keeper), await saved()]).filter((hash): hash is string => Boolean(hash));
  return known.find((hash) => hash === editor?.wanted) ?? known[0];
}

/** What a private sheet's saved source had when its Google account was disconnected. */
async function lastOf(db: Db, savedId: string): Promise<string | undefined> {
  const saved = await db.selectFrom("reports").select(["workspace_id", "json"]).where("id", "=", savedId).executeTakeFirst();
  return saved && (await heldBlobs(db, saved.workspace_id, savedId, referencesOf(saved.json).hashes))[0];
}

export function snapshotOf(blobs: Pick<BlobStore, "stream">, workspaceId: string, sha256: string): Snapshot {
  return {
    key: `${workspaceId}/${sha256}`,
    workspaceId,
    async download(path, signal) {
      const bytes = await blobs.stream({ workspaceId, sha256 });
      if (!bytes) return false;
      signal.throwIfAborted();
      await pipeline(Readable.from(bytes as unknown as AsyncIterable<Uint8Array>), createWriteStream(path), { signal });
      return true;
    },
  };
}

/** The table of `snapshot` with its columns read as `fields` say. */
export function typedTableOf(snapshot: Snapshot, fields: readonly Field[]): SnapshotTable {
  const createSql = typedTableSql({ id: SOURCE_ID, fields: [...fields] });
  return {
    key: createHash("sha256").update(`${snapshot.key}\0${createSql}`).digest("hex"),
    snapshot,
    createSql,
    rawTable: rawTableFor(SOURCE_ID),
    columns: fields.filter((field) => !isCalculatedField(field)).map((field) => field.sourceName),
  };
}

/** What is wrong with an editor's formula, types or date format, when that is why a statement failed. */
export function draftProblem(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const format = /Failed to parse format specifier (.+?): /.exec(error.message);
  if (format) return `The date format "${format[1]}" isn't one QueryCast can read.`;
  return /^(?:Binder|Conversion|Invalid Input|Out of Range|Parser) Error: (.+)/.exec(error.message)?.[1];
}

export const SNAPSHOT_TABLE = tableFor(SOURCE_ID);

export function snapshotBackend({ db, blobs, engine, now }: Deps): LiveBackend {
  return {
    dialect: duckdbDialect,
    rateLimiter: createBigQueryRateLimiter(LIMITS, () => now().getTime()),
    ownerCannotEditMessage: SOURCE_UNAVAILABLE,
    serves: (source) => !isLiveSource(source),

    async find(reportId, dataSourceId, saved, draft) {
      const ds = saved.report.dataSources.find((source) => source.id === dataSourceId);
      const fields = draft?.fields ?? ds?.fields;
      if (!fields || isLiveSource(ds)) return null;
      const sha256 = await snapshotHashOf(db, reportId, dataSourceId, saved, draft && { wanted: draft.snapshot });
      if (!sha256) return null;
      const table = typedTableOf(snapshotOf(blobs, saved.workspaceId, sha256), fields);
      return {
        binding: { reportId, dataSourceId, credentialOwner: null, revision: 0, freshnessSeconds: 0, lastErrorReason: null },
        table: SNAPSHOT_TABLE,
        runKey: table.key,
        run: (sql, signal) => startWithin(engine.query(table, sql), signal),
      };
    },

    // `freshnessSeconds: 0` turns the result cache off: DuckDB answers again in milliseconds.
    getCached: async () => null,
    putCached: async () => undefined,
    brokenReason: () => null,
    recordError: async () => undefined,
    clearError: async () => undefined,

    errorResponse(error, fail, log, context) {
      if (!(error instanceof SnapshotQueryError)) {
        const problem = draftProblem(error);
        if (problem) return fail(400, "invalid_spec", problem, SOURCE_UNAVAILABLE);
        log.error(`Data snapshot ${context} failed: ${error instanceof Error ? error.message : String(error)}`);
        return fail(502, "timeout", "The query failed.", "This visualization couldn't be loaded. Try again.");
      }
      switch (error.kind) {
        case "missing":
          return fail(404, "no_access", "This source's stored data is missing. Add its file again.", SOURCE_UNAVAILABLE);
        case "too-large":
          return fail(400, "timeout", "This data source is too large for this server to query.", "This data source is too large to show through a view link.");
        case "result-too-large":
          return fail(400, "invalid_spec", "This result is too large to show. Add a filter, or show fewer or shorter fields.", "This visualization is too large to show. Try narrowing your filters.");
        case "timeout":
          return fail(400, "timeout", "This took too long to load. Try narrowing your filters.", "This visualization took too long to load. Try narrowing your filters.");
        case "busy":
          return fail(429, "rate_limited", "The server is busy. Try again in a moment.", "This data source is temporarily busy. Try again in a moment.", 5);
        case "cancelled":
          return fail(404, "job_not_found", "The query was cancelled.", "The query was cancelled. Please try again.");
      }
    },
  };
}
