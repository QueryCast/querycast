/**
 * A source opened from a typed snapshot has no raw table, and a viewer never needs one. Anything that does (re-inferring,
 * rebuilding the typed table, parse-failure counts, exporting raw rows) calls `ensureRawTable` first, which reads the data
 * snapshot back and builds raw_<id> exactly as opening it without a typed snapshot would.
 */
import { readDataSnapshot } from "./storedFiles";
import { useDocumentStore } from "../document/store";
import { createRawTable, fieldParseStats, hasRawTable, rawEpoch, storedParseStats, type ParseStats } from "./csv";
import type { DataSource } from "../document/types";
import { isCalculatedField } from "../query/formula";

/** Tagged with the raw-table epoch it started from: a load from before a re-attach or reopen is not reused. */
const loading = new Map<string, { epoch: number; promise: Promise<void> }>();

export function ensureRawTable(dataSourceId: string): Promise<void> {
  if (hasRawTable(dataSourceId)) return Promise.resolve();
  const pending = loading.get(dataSourceId);
  if (pending && pending.epoch === rawEpoch(dataSourceId)) return pending.promise;
  // A re-attach or removal while the snapshot is being read makes `createRawTable` stand down (RawTableSupersededError)
  // instead of putting these older rows back over the new ones.
  const startedAt = rawEpoch(dataSourceId);
  const load = (async () => {
    const report = useDocumentStore.getState().report;
    const source = report.dataSources.find((ds) => ds.id === dataSourceId);
    const file = source ? await readDataSnapshot(report, source) : null;
    if (!file) throw new Error("The stored data for this source could not be read back, so its original columns are not available. Re-attach the file.");
    await createRawTable(dataSourceId, file, { unlessChangedSince: startedAt, sheet: source?.workbookSheet });
  })().finally(() => {
    if (loading.get(dataSourceId)?.promise === load) loading.delete(dataSourceId);
  });
  loading.set(dataSourceId, { epoch: startedAt, promise: load });
  return load;
}

/** Counts stored in the typed snapshot describe exactly the table shown, so they spare loading the raw table. */
export async function parseStatsWithRawTable(ds: Pick<DataSource, "id" | "fields">): Promise<ParseStats> {
  if (!hasRawTable(ds.id)) {
    const stored = storedParseStats(ds.id);
    const physical = ds.fields.filter((field) => !isCalculatedField(field));
    if (stored && physical.every((field) => Object.hasOwn(stored, field.id))) {
      return Object.fromEntries(physical.map((field) => [field.id, stored[field.id]!]));
    }
  }
  await ensureRawTable(ds.id);
  return fieldParseStats(ds);
}
