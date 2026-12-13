import { randomInt } from "node:crypto";
import type { ExpressionBuilder } from "kysely";
import { DEFAULT_BIGQUERY_FRESHNESS_SECONDS, DEFAULT_BIGQUERY_MAX_BYTES_BILLED } from "../../src/data/bigquery";
import type { LiveCacheTables } from "../live/cache";
import type { BigQueryBindingsTable, Db, Schema } from "../db/schema";

/**
 * Bumps the stored revision in SQL, never from a value read earlier: two concurrent refreshes then always land on two
 * different revisions, so a query that started before the second can't cache its rows under the newest revision.
 */
const nextRevision = (eb: ExpressionBuilder<Schema, "bigquery_bindings">) => eb("revision", "+", 1);

export type BigQueryBinding = {
  reportId: string;
  dataSourceId: string;
  credentialOwner: string;
  projectId: string;
  datasetId: string;
  tableId: string;
  billingProjectId: string | null;
  location: string | null;
  maxBytesBilled: number | null;
  freshnessSeconds: number;
  revision: number;
  lastSyncedAt: string | null;
  lastErrorReason: string | null;
  lastErrorAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export function bigQueryBindingOf(row: BigQueryBindingsTable): BigQueryBinding {
  return {
    reportId: row.report_id,
    dataSourceId: row.data_source_id,
    credentialOwner: row.credential_owner,
    projectId: row.project_id,
    datasetId: row.dataset_id,
    tableId: row.table_id,
    billingProjectId: row.billing_project_id,
    location: row.location,
    maxBytesBilled: row.max_bytes_billed === null ? null : Number(row.max_bytes_billed),
    freshnessSeconds: Number(row.freshness_seconds),
    revision: Number(row.revision),
    lastSyncedAt: row.last_synced_at,
    lastErrorReason: row.last_error_reason,
    lastErrorAt: row.last_error_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getBigQueryBinding(db: Db, reportId: string, dataSourceId: string): Promise<BigQueryBinding | null> {
  const row = await db
    .selectFrom("bigquery_bindings")
    .selectAll()
    .where("report_id", "=", reportId)
    .where("data_source_id", "=", dataSourceId)
    .executeTakeFirst();
  return row ? bigQueryBindingOf(row) : null;
}

export async function listBigQueryBindings(db: Db, reportId: string): Promise<BigQueryBinding[]> {
  const rows = await db
    .selectFrom("bigquery_bindings")
    .selectAll()
    .where("report_id", "=", reportId)
    .orderBy("created_at")
    .execute();
  return rows.map(bigQueryBindingOf);
}

export type UpsertBigQueryBindingInput = {
  reportId: string;
  dataSourceId: string;
  credentialOwner: string;
  projectId: string;
  datasetId: string;
  tableId: string;
  billingProjectId: string | null;
  location: string | null;
  freshnessSeconds?: number;
  maxBytesBilled?: number | null;
};

export async function upsertBigQueryBinding(
  db: Db,
  input: UpsertBigQueryBindingInput,
  now: Date,
): Promise<BigQueryBinding> {
  const at = now.toISOString();
  const billing = input.billingProjectId && input.billingProjectId !== input.projectId ? input.billingProjectId : null;
  const existing = await getBigQueryBinding(db, input.reportId, input.dataSourceId);

  if (existing) {
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("bigquery_bindings")
        .set((eb) => ({
          credential_owner: input.credentialOwner,
          project_id: input.projectId,
          dataset_id: input.datasetId,
          table_id: input.tableId,
          billing_project_id: billing,
          location: input.location,
          ...(input.freshnessSeconds !== undefined && { freshness_seconds: input.freshnessSeconds }),
          ...(input.maxBytesBilled !== undefined && { max_bytes_billed: input.maxBytesBilled }),
          revision: nextRevision(eb),
          last_synced_at: at,
          last_error_reason: null,
          last_error_at: null,
          updated_at: at,
        }))
        .where("report_id", "=", input.reportId)
        .where("data_source_id", "=", input.dataSourceId)
        .execute();
      await trx
        .deleteFrom("bigquery_query_cache")
        .where("report_id", "=", input.reportId)
        .where("data_source_id", "=", input.dataSourceId)
        .execute();
    });
  } else {
    await db
      .insertInto("bigquery_bindings")
      .values({
        report_id: input.reportId,
        data_source_id: input.dataSourceId,
        credential_owner: input.credentialOwner,
        project_id: input.projectId,
        dataset_id: input.datasetId,
        table_id: input.tableId,
        billing_project_id: billing,
        location: input.location,
        max_bytes_billed: input.maxBytesBilled !== undefined ? input.maxBytesBilled : DEFAULT_BIGQUERY_MAX_BYTES_BILLED,
        freshness_seconds: input.freshnessSeconds ?? DEFAULT_BIGQUERY_FRESHNESS_SECONDS,
        // Random, so a query still running for a deleted binding of the same source can't write cache rows that a
        // re-created binding would read as its own.
        revision: randomInt(1, 2 ** 30),
        last_synced_at: at,
        last_error_reason: null,
        last_error_at: null,
        created_at: at,
        updated_at: at,
      })
      .execute();
  }
  return (await getBigQueryBinding(db, input.reportId, input.dataSourceId))!;
}

export type PatchBigQueryBindingInput = {
  freshnessSeconds?: number;
  maxBytesBilled?: number | null;
  billingProjectId?: string | null;
};

export async function updateBigQueryBindingSettings(
  db: Db,
  reportId: string,
  dataSourceId: string,
  patch: PatchBigQueryBindingInput,
  now: Date,
): Promise<BigQueryBinding | null> {
  const existing = await getBigQueryBinding(db, reportId, dataSourceId);
  if (!existing) return null;

  const at = now.toISOString();
  const nextBilling =
    patch.billingProjectId === undefined
      ? existing.billingProjectId
      : patch.billingProjectId && patch.billingProjectId !== existing.projectId
        ? patch.billingProjectId
        : null;
  const billingChanged = nextBilling !== existing.billingProjectId;

  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("bigquery_bindings")
      .set((eb) => ({
        ...(patch.freshnessSeconds !== undefined && { freshness_seconds: patch.freshnessSeconds }),
        ...(patch.maxBytesBilled !== undefined && { max_bytes_billed: patch.maxBytesBilled }),
        ...(patch.billingProjectId !== undefined && { billing_project_id: nextBilling }),
        ...(billingChanged && { revision: nextRevision(eb) }),
        updated_at: at,
      }))
      .where("report_id", "=", reportId)
      .where("data_source_id", "=", dataSourceId)
      .execute();
    if (billingChanged) {
      await trx
        .deleteFrom("bigquery_query_cache")
        .where("report_id", "=", reportId)
        .where("data_source_id", "=", dataSourceId)
        .execute();
    }
  });
  return getBigQueryBinding(db, reportId, dataSourceId);
}

export async function refreshBigQueryBindingRevision(
  db: Db,
  reportId: string,
  dataSourceId: string,
  update: { location: string | null },
  now: Date,
): Promise<BigQueryBinding | null> {
  const existing = await getBigQueryBinding(db, reportId, dataSourceId);
  if (!existing) return null;
  const at = now.toISOString();

  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("bigquery_bindings")
      .set((eb) => ({
        location: update.location,
        revision: nextRevision(eb),
        last_synced_at: at,
        last_error_reason: null,
        last_error_at: null,
        updated_at: at,
      }))
      .where("report_id", "=", reportId)
      .where("data_source_id", "=", dataSourceId)
      .execute();
    await trx
      .deleteFrom("bigquery_query_cache")
      .where("report_id", "=", reportId)
      .where("data_source_id", "=", dataSourceId)
      .execute();
  });
  return getBigQueryBinding(db, reportId, dataSourceId);
}

export async function recordBigQueryBindingError(
  db: Db,
  reportId: string,
  dataSourceId: string,
  reason: string,
  now: Date,
): Promise<void> {
  const at = now.toISOString();
  await db
    .updateTable("bigquery_bindings")
    .set({ last_error_reason: reason, last_error_at: at, updated_at: at })
    .where("report_id", "=", reportId)
    .where("data_source_id", "=", dataSourceId)
    .execute();
}

export async function clearBigQueryTableError(db: Db, reportId: string, dataSourceId: string, now: Date): Promise<void> {
  await db
    .updateTable("bigquery_bindings")
    .set({ last_error_reason: null, last_error_at: null, updated_at: now.toISOString() })
    .where("report_id", "=", reportId)
    .where("data_source_id", "=", dataSourceId)
    .where("last_error_reason", "in", ["no_access", "not_found", "not_editor"])
    .execute();
}

export async function deleteBigQueryBinding(db: Db, reportId: string, dataSourceId: string): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await trx
      .deleteFrom("bigquery_query_cache")
      .where("report_id", "=", reportId)
      .where("data_source_id", "=", dataSourceId)
      .execute();
    const res = await trx
      .deleteFrom("bigquery_bindings")
      .where("report_id", "=", reportId)
      .where("data_source_id", "=", dataSourceId)
      .executeTakeFirst();
    return Number(res.numDeletedRows) > 0;
  });
}

export const BIGQUERY_CACHE: LiveCacheTables = { cache: "bigquery_query_cache", bindings: "bigquery_bindings" };
