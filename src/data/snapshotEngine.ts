import type { DataSource } from "../document/types";
import { createRawTable, dropDataSourceTables, writeTypedSnapshot } from "./csv";
import { exec, getDb, query } from "./duckdb";
import { ensureRawTable } from "./rawTable";
import { quoteIdent, quoteLiteral, rawTableFor } from "./tables";

/**
 * Raw rather than typed, so nothing about field types or formats is baked into the stored copy and identical CSVs hash
 * identically.
 */
export async function exportRawTableAsParquet(dataSourceId: string): Promise<Uint8Array> {
  await ensureRawTable(dataSourceId); // a source opened from a typed snapshot has no raw table until now
  const db = await getDb();
  const name = `snapshot_${dataSourceId}.parquet`;
  await exec(`COPY ${quoteIdent(rawTableFor(dataSourceId))} TO ${quoteLiteral(name)} (FORMAT PARQUET, COMPRESSION ZSTD)`);
  try {
    return await db.copyFileToBuffer(name);
  } finally {
    await db.dropFile(name).catch(() => undefined);
  }
}

/** Same format as `exportRawTableAsParquet`, so the result is interchangeable with a stored snapshot. */
export async function exportFileAsParquet(file: File, source: Pick<DataSource, "workbookSheet">): Promise<Uint8Array> {
  const scratchId = "bundle_export_scratch";
  try {
    await createRawTable(scratchId, file, { sheet: source.workbookSheet });
    return await exportRawTableAsParquet(scratchId);
  } finally {
    await dropDataSourceTables(scratchId).catch(() => undefined);
  }
}

/** Must not run while the typed table is being rebuilt: the caller queues it behind rebuilds. */
export async function exportTypedTableAsParquet(
  dataSourceId: string,
  built: { signature: string; rawHash: string; columns?: string[] },
  statsFields?: DataSource["fields"],
): Promise<Uint8Array> {
  const db = await getDb();
  const name = `typed_snapshot_${dataSourceId}.parquet`;
  try {
    return await writeTypedSnapshot(dataSourceId, built, name, { query, exec }, (file) => db.copyFileToBuffer(file), statsFields);
  } finally {
    await db.dropFile(name).catch(() => undefined);
  }
}
