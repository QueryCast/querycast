import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { sql } from "kysely";
import type { QueryResult } from "../../src/query/result";
import type { Db } from "../db/schema";

const LIVE_MAX_CACHE_BYTES = 1_048_576;
const MAX_JSON_BYTES = 8 * LIVE_MAX_CACHE_BYTES;
const PREFIX = "gzip:";
const compress = promisify(gzip);
const decompress = promisify(gunzip);

async function decodeResult(payload: string): Promise<QueryResult> {
  const json = payload.startsWith(PREFIX)
    ? (await decompress(Buffer.from(payload.slice(PREFIX.length), "base64"), { maxOutputLength: MAX_JSON_BYTES })).toString()
    : payload;
  return JSON.parse(json) as QueryResult;
}

export function hashLiveSql(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

/** A row cached under a longer freshness than the one set since is not served past the new one. */
export async function getCachedLiveResult(
  db: Db,
  key: { reportId: string; dataSourceId: string; bindingRevision: number; sqlHash: string; freshnessSeconds: number },
  now: Date,
): Promise<QueryResult | null> {
  const freshFrom = new Date(now.getTime() - key.freshnessSeconds * 1000).toISOString();
  const row = await db
    .selectFrom("live_query_cache")
    .select("result_json")
    .where("report_id", "=", key.reportId)
    .where("data_source_id", "=", key.dataSourceId)
    .where("binding_revision", "=", key.bindingRevision)
    .where("sql_hash", "=", key.sqlHash)
    .where("expires_at", ">", now.toISOString())
    .where("created_at", ">", freshFrom)
    .executeTakeFirst();
  if (!row) return null;
  try {
    return await decodeResult(row.result_json);
  } catch {
    return null;
  }
}

export type CachedLiveEntry = {
  result: QueryResult;
  createdAtMs: number;
  expiresAtMs: number;
};

/** Reads multiple cached SQL hashes for one binding in a single round trip, keeping each row's true DB timestamps. */
export async function getCachedLiveResults(
  db: Db,
  key: { reportId: string; dataSourceId: string; bindingRevision: number; sqlHashes: readonly string[]; freshnessSeconds: number },
  now: Date,
): Promise<Map<string, CachedLiveEntry>> {
  const out = new Map<string, CachedLiveEntry>();
  if (key.sqlHashes.length === 0 || key.freshnessSeconds <= 0) return out;
  const uniqueHashes = [...new Set(key.sqlHashes)];
  const freshFrom = new Date(now.getTime() - key.freshnessSeconds * 1000).toISOString();
  const rows = await db
    .selectFrom("live_query_cache")
    .select(["sql_hash", "result_json", "created_at", "expires_at"])
    .where("report_id", "=", key.reportId)
    .where("data_source_id", "=", key.dataSourceId)
    .where("binding_revision", "=", key.bindingRevision)
    .where("sql_hash", "in", uniqueHashes)
    .where("expires_at", ">", now.toISOString())
    .where("created_at", ">", freshFrom)
    .execute();
  const entries = await Promise.all(
    rows.map(async (row) => {
      try {
        const createdAtMs = Date.parse(row.created_at);
        const expiresAtMs = Date.parse(row.expires_at);
        if (!Number.isFinite(createdAtMs) || !Number.isFinite(expiresAtMs)) return null;
        return [
          row.sql_hash,
          { result: await decodeResult(row.result_json), createdAtMs, expiresAtMs },
        ] as const;
      } catch {
        // Corrupt entry behaves like a miss.
        return null;
      }
    }),
  );
  for (const entry of entries) {
    if (entry) out.set(entry[0], entry[1]);
  }
  return out;
}

/** Expired rows are also pruned as each binding writes; this catches bindings nobody queries any more. */
export async function pruneExpiredLiveCache(db: Db, now: Date): Promise<void> {
  await db.deleteFrom("live_query_cache").where("expires_at", "<=", now.toISOString()).execute();
}

/** Written only while the binding is still at `bindingRevision`, so a statement that outlived a rebind caches nothing. */
export async function putCachedLiveResult(
  db: Db,
  entry: {
    reportId: string;
    dataSourceId: string;
    bindingRevision: number;
    sqlHash: string;
    result: QueryResult;
    bytesProcessed: number | null;
    freshnessSeconds: number;
  },
  now: Date,
): Promise<boolean> {
  if (entry.freshnessSeconds <= 0) return false;
  let json = JSON.stringify(entry.result);
  const bytes = Buffer.byteLength(json);
  if (bytes > MAX_JSON_BYTES) return false;
  if (bytes > LIVE_MAX_CACHE_BYTES) {
    json = PREFIX + (await compress(json, { level: 1 })).toString("base64");
    if (json.length > LIVE_MAX_CACHE_BYTES) return false;
  }

  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + entry.freshnessSeconds * 1000).toISOString();
  const binding = await db
    .selectFrom("live_bindings")
    .select("revision")
    .where("report_id", "=", entry.reportId)
    .where("data_source_id", "=", entry.dataSourceId)
    .executeTakeFirst();
  if (!binding || Number(binding.revision) !== entry.bindingRevision) return false;
  await db
    .deleteFrom("live_query_cache")
    .where("report_id", "=", entry.reportId)
    .where("data_source_id", "=", entry.dataSourceId)
    .where("expires_at", "<=", createdAt)
    .execute();
  await db
    .insertInto("live_query_cache")
    .values({
      report_id: entry.reportId,
      data_source_id: entry.dataSourceId,
      binding_revision: entry.bindingRevision,
      sql_hash: entry.sqlHash,
      result_json: json,
      bytes_processed: entry.bytesProcessed,
      created_at: createdAt,
      expires_at: expiresAt,
    })
    .onConflict((oc) =>
      oc
        .columns(["report_id", "data_source_id", "binding_revision", "sql_hash"])
        .doUpdateSet({
          result_json: json,
          bytes_processed: entry.bytesProcessed,
          created_at: createdAt,
          expires_at: expiresAt,
        })
        .where(sql.ref("live_query_cache.created_at"), "<=", createdAt),
    )
    .execute();
  return true;
}
