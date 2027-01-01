/** The binding rows of every live source. What each connector keeps in `target` is its own business. */
import { randomInt } from "node:crypto";
import { PostgresAdapter, type ExpressionBuilder } from "kysely";
import { DEFAULT_LIVE_FRESHNESS_SECONDS } from "../../src/data/liveSources";
import type { Db, LiveBindingsTable, Schema } from "../db/schema";
import { keeperOf, keepersOf, keptFor } from "../sources/links";
import { getCachedLiveResult, getCachedLiveResults, putCachedLiveResult } from "./cache";
import type { LiveBackend } from "./service";

/**
 * Bumps the stored revision in SQL, never from a value read earlier: two concurrent refreshes then always land on two
 * different revisions, so a query that started before the second can't cache its rows under the newest revision.
 */
export const nextRevision = (eb: ExpressionBuilder<Schema, "live_bindings">) => eb("revision", "+", 1);

export type LiveBindingRow<Target = unknown> = {
  reportId: string;
  dataSourceId: string;
  connector: string;
  connectionId: string | null;
  credentialOwner: string;
  target: Target;
  freshnessSeconds: number;
  revision: number;
  lastSyncedAt: string | null;
  lastErrorReason: string | null;
  lastErrorAt: string | null;
};

function bindingOf(row: LiveBindingsTable): LiveBindingRow {
  return {
    reportId: row.report_id,
    dataSourceId: row.data_source_id,
    connector: row.connector,
    connectionId: row.connection_id,
    credentialOwner: row.credential_owner,
    target: JSON.parse(row.target),
    freshnessSeconds: Number(row.freshness_seconds),
    revision: Number(row.revision),
    lastSyncedAt: row.last_synced_at,
    lastErrorReason: row.last_error_reason,
    lastErrorAt: row.last_error_at,
  };
}

const lockRow = (trx: Db) => trx.getExecutor().adapter instanceof PostgresAdapter;

async function readBinding(db: Db, reportId: string, dataSourceId: string, lock: boolean): Promise<LiveBindingRow | null> {
  let query = db.selectFrom("live_bindings").selectAll().where("report_id", "=", reportId).where("data_source_id", "=", dataSourceId);
  if (lock) query = query.forUpdate();
  const row = await query.executeTakeFirst();
  return row ? bindingOf(row) : null;
}

/** Its `reportId` is the document that keeps it, which for a saved source is not the report asked about. */
export async function getLiveBinding(db: Db, reportId: string, dataSourceId: string): Promise<LiveBindingRow | null> {
  const keeper = await keeperOf(db, reportId, dataSourceId);
  return keeper === null ? null : readBinding(db, keeper, dataSourceId, false);
}

/** The binding only if it is `connector`'s, whose target is then a `Target`. */
export async function getBindingOf<Target>(db: Db, connector: string, reportId: string, dataSourceId: string): Promise<LiveBindingRow<Target> | null> {
  const binding = await getLiveBinding(db, reportId, dataSourceId);
  return binding?.connector === connector ? (binding as LiveBindingRow<Target>) : null;
}

export async function listLiveBindings(db: Db, reportId: string): Promise<LiveBindingRow[]> {
  const keepers = await keepersOf(db, reportId);
  const kept = [reportId, ...[...keepers.values()].filter((id): id is string => id !== null)];
  const rows = await db.selectFrom("live_bindings").selectAll().where("report_id", "in", kept).orderBy("created_at").execute();
  return keptFor(reportId, keepers, rows).map(bindingOf);
}

const dropCached = (db: Db, reportId: string, dataSourceId: string) =>
  db.deleteFrom("live_query_cache").where("report_id", "=", reportId).where("data_source_id", "=", dataSourceId).execute();

export type LiveBindingInput = {
  reportId: string;
  dataSourceId: string;
  connector: string;
  connectionId: string | null;
  credentialOwner: string;
  target: Record<string, unknown>;
  /** Settings in `target` that only a new binding takes: an existing one of this connector keeps its own. */
  keep?: readonly string[];
  freshnessSeconds?: number;
};

export async function upsertLiveBinding(db: Db, input: LiveBindingInput, now: Date): Promise<LiveBindingRow> {
  const at = now.toISOString();
  const { reportId, dataSourceId } = input;
  const bound = {
    connector: input.connector,
    connection_id: input.connectionId,
    credential_owner: input.credentialOwner,
    last_synced_at: at,
    last_error_reason: null,
    last_error_at: null,
    updated_at: at,
  };
  await db.transaction().execute(async (trx) => {
    const current = input.keep && (await readBinding(trx, reportId, dataSourceId, lockRow(trx)));
    const stored = current && current.connector === input.connector ? (current.target as Record<string, unknown>) : {};
    const kept = Object.fromEntries((input.keep ?? []).filter((key) => key in stored).map((key) => [key, stored[key]]));
    const target = JSON.stringify({ ...input.target, ...kept });
    const updated = await trx
      .updateTable("live_bindings")
      .set((eb) => ({ ...bound, target, ...(input.freshnessSeconds !== undefined && { freshness_seconds: input.freshnessSeconds }), revision: nextRevision(eb) }))
      .where("report_id", "=", reportId)
      .where("data_source_id", "=", dataSourceId)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) > 0) {
      await dropCached(trx, reportId, dataSourceId);
      return;
    }
    await trx
      .insertInto("live_bindings")
      .values({
        ...bound,
        target,
        report_id: reportId,
        data_source_id: dataSourceId,
        freshness_seconds: input.freshnessSeconds ?? DEFAULT_LIVE_FRESHNESS_SECONDS,
        // Random, so a query still running for a deleted binding of the same source can't write cache rows that a
        // re-created binding would read as its own.
        revision: randomInt(1, 2 ** 30),
        created_at: at,
      })
      .execute();
  });
  return (await readBinding(db, reportId, dataSourceId, false))!;
}

export type LiveBindingChange = {
  freshnessSeconds?: number;
  /** Merged into the stored target, so two changes at once to different settings both hold. */
  target?: Record<string, unknown>;
  /** Cached results stop counting and later statements run afresh. */
  startsRevision?: boolean;
  /** The source was just read: it is in sync and nothing is wrong with it. */
  synced?: boolean;
};

export async function changeLiveBinding(db: Db, reportId: string, dataSourceId: string, change: LiveBindingChange, now: Date): Promise<LiveBindingRow | null> {
  const at = now.toISOString();
  return db.transaction().execute(async (trx) => {
    const current = await readBinding(trx, reportId, dataSourceId, lockRow(trx));
    if (!current) return null;
    await trx
      .updateTable("live_bindings")
      .set((eb) => ({
        ...(change.freshnessSeconds !== undefined && { freshness_seconds: change.freshnessSeconds }),
        ...(change.target && { target: JSON.stringify({ ...(current.target as Record<string, unknown>), ...change.target }) }),
        ...(change.startsRevision && { revision: nextRevision(eb) }),
        ...(change.synced && { last_synced_at: at, last_error_reason: null, last_error_at: null }),
        updated_at: at,
      }))
      .where("report_id", "=", reportId)
      .where("data_source_id", "=", dataSourceId)
      .execute();
    if (change.startsRevision) await dropCached(trx, reportId, dataSourceId);
    return readBinding(trx, reportId, dataSourceId, false);
  });
}

export async function recordLiveBindingError(db: Db, reportId: string, dataSourceId: string, reason: string, now: Date): Promise<void> {
  const at = now.toISOString();
  await db
    .updateTable("live_bindings")
    .set({ last_error_reason: reason, last_error_at: at, updated_at: at })
    .where("report_id", "=", reportId)
    .where("data_source_id", "=", dataSourceId)
    .execute();
}

async function clearLiveBindingError(db: Db, reportId: string, dataSourceId: string, now: Date): Promise<void> {
  await db
    .updateTable("live_bindings")
    .set({ last_error_reason: null, last_error_at: null, updated_at: now.toISOString() })
    .where("report_id", "=", reportId)
    .where("data_source_id", "=", dataSourceId)
    .where("last_error_reason", "in", ["no_access", "not_found", "not_editor"])
    .execute();
}

/** The part of a backend that is the same for every connector: its cache and its binding's errors. */
export function storedBindings(db: Db): Pick<LiveBackend, "bindingOnly" | "getCached" | "getCachedMany" | "putCached" | "recordError" | "clearError"> {
  return {
    bindingOnly: true,
    getCached: (key, now) => getCachedLiveResult(db, key, now),
    getCachedMany: (key, now) => getCachedLiveResults(db, key, now),
    putCached: (entry, now) => putCachedLiveResult(db, entry, now),
    recordError: (reportId, dataSourceId, reason, now) => recordLiveBindingError(db, reportId, dataSourceId, reason, now),
    clearError: (reportId, dataSourceId, now) => clearLiveBindingError(db, reportId, dataSourceId, now),
  };
}
