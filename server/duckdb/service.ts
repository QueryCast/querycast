/**
 * Local sources for view links: the same queries an editor's browser runs on the data snapshot, answered here so the
 * rows never leave the server. The shared query path is `server/live/service.ts`.
 */
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { typedTableSql } from "../../src/data/cast";
import { rawTableFor, tableFor } from "../../src/data/tables";
import { isLiveSource } from "../../src/document/types";
import { isCalculatedField } from "../../src/query/formula";
import { bindingFor } from "../bindings/store";
import { createBigQueryRateLimiter } from "../bigquery/rateLimit";
import type { BlobStore } from "../blobs/blobStore";
import { registered } from "../blobs/refs";
import type { Db } from "../db/schema";
import { SOURCE_UNAVAILABLE, type LiveBackend } from "../live/service";
import { startWithin } from "../live/start";
import { SnapshotQueryError, type SnapshotEngine } from "./engine";
import { nativeDuckdbDialect } from "./values";

/** Every table file names its one table the same, whichever source it came from. */
const SOURCE_ID = "snapshot";
/** Everyone on a link shares its budget, and these queries cost only this server's time, which the engine shares out. */
const LIMITS = { viewLinkPerMin: 6_000, viewLinkPerHour: 60_000, bindingPerMin: 12_000, bindingPerHour: 120_000, bindingMaxInFlight: 64, viewLinkMaxInFlight: 64 };
const EDITORS_QUERY_LOCALLY = "Editors query this data source in the browser.";

export function snapshotBackend(deps: { db: Db; blobs: Pick<BlobStore, "stream">; engine: SnapshotEngine; now: () => Date }): LiveBackend {
  const { db, blobs, engine } = deps;
  return {
    dialect: nativeDuckdbDialect,
    rateLimiter: createBigQueryRateLimiter(LIMITS, () => deps.now().getTime()),
    ownerCannotEditMessage: SOURCE_UNAVAILABLE,
    serves: (source) => !isLiveSource(source),

    async find(reportId, dataSourceId, { report, workspaceId }) {
      const ds = report.dataSources.find((source) => source.id === dataSourceId);
      if (!ds || isLiveSource(ds)) return null;
      const bound = (await bindingFor(db, reportId, dataSourceId))?.snapshotHash;
      const saved = ds.snapshot?.hash;
      const sha256 = bound ?? (saved && (await registered(db, workspaceId, [saved]))[0]);
      if (!sha256) return null;
      const createSql = typedTableSql({ id: SOURCE_ID, fields: ds.fields });
      const key = createHash("sha256").update(`${workspaceId}\0${sha256}\0${createSql}`).digest("hex");
      const table = {
        key,
        createSql,
        rawTable: rawTableFor(SOURCE_ID),
        columns: ds.fields.filter((field) => !isCalculatedField(field)).map((field) => field.sourceName),
        async download(path: string, signal: AbortSignal) {
          const bytes = await blobs.stream({ workspaceId, sha256 });
          if (!bytes) return false;
          signal.throwIfAborted();
          await pipeline(Readable.from(bytes as unknown as AsyncIterable<Uint8Array>), createWriteStream(path), { signal });
          return true;
        },
      };
      return {
        binding: { reportId, dataSourceId, credentialOwner: null, revision: 0, freshnessSeconds: 0, lastErrorReason: null },
        table: tableFor(SOURCE_ID),
        runKey: key,
        run: (sql) => startWithin(engine.query(table, sql)),
      };
    },

    refuse: (_binding, isEditor) =>
      isEditor ? { status: 400, body: { status: "error", error: EDITORS_QUERY_LOCALLY, code: "invalid_spec" } } : null,

    // `freshnessSeconds: 0` turns the result cache off: DuckDB answers again in milliseconds.
    getCached: async () => null,
    putCached: async () => undefined,
    brokenReason: () => null,
    recordError: async () => undefined,
    clearError: async () => undefined,

    errorResponse(error, fail, log, context) {
      if (!(error instanceof SnapshotQueryError)) {
        log.error(`Data snapshot ${context} failed: ${error instanceof Error ? error.message : String(error)}`);
        return fail(502, "timeout", "The query failed.", "This visualization couldn't be loaded. Try again.");
      }
      switch (error.kind) {
        case "missing":
          return fail(404, "no_access", "The stored data is missing.", SOURCE_UNAVAILABLE);
        case "too-large":
          return fail(400, "timeout", "The data is too large to query here.", "This data source is too large to show through a view link.");
        case "timeout":
          return fail(400, "timeout", "The query took too long.", "This visualization took too long to load. Try narrowing your filters.");
        case "busy":
          return fail(429, "rate_limited", "The server is busy.", "This data source is temporarily busy. Try again in a moment.", 5);
        case "cancelled":
          return fail(404, "job_not_found", "The query was cancelled.", "The query was cancelled. Please try again.");
      }
    },
  };
}
