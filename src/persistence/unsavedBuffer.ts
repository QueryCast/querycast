// Offline buffer in IndexedDB (one entry per report) holding the latest unconfirmed document and what it was made on,
// so replay goes through the same save and merge as any other edit.
import { newId } from "../document/ids";
import { parseReport, serializeReport } from "../document/serialize";
import type { Report } from "../document/types";
import type { KeyValueStore } from "./kvStore";

export type UnsavedRecord = {
  /** Serialized JSON so schema changes stay readable through parseReport/migrate. */
  json: string;
  baseRev: number;
  savedAt: string;
  /** The report as saved at `baseRev`. Missing in entries from before edits were merged. */
  baseJson?: string;
  key?: string;
};

export type UnsavedChange = { report: Report; baseRev: number; savedAt: string; base: Report | null; key: string | undefined };

export interface UnsavedBuffer {
  /** Resolves to the entry's key. */
  put(reportId: string, report: Report, baseRev: number, base?: Report | null): Promise<string>;
  get(reportId: string): Promise<UnsavedChange | undefined>;
  /** With a `key`, only that entry: a newer edit, also one from another tab, stays. */
  delete(reportId: string, key?: string): Promise<void>;
  ids(): Promise<string[]>;
}

export function createUnsavedBuffer(store: KeyValueStore<UnsavedRecord>, now: () => Date = () => new Date()): UnsavedBuffer {
  return {
    async put(reportId, report, baseRev, base) {
      const key = newId("edit");
      await store.put(reportId, { json: serializeReport(report), baseRev, savedAt: now().toISOString(), ...(base && { baseJson: serializeReport(base) }), key });
      return key;
    },

    async get(reportId) {
      const record = await store.get(reportId);
      if (!record) return undefined;
      const parsed = parseReport(record.json);
      if (!parsed.ok) return undefined;
      const base = record.baseJson === undefined ? null : parseReport(record.baseJson);
      return { report: parsed.report, baseRev: record.baseRev, savedAt: record.savedAt, base: base?.ok ? base.report : null, key: record.key };
    },

    async delete(reportId, key) {
      if (key !== undefined && (await store.get(reportId))?.key !== key) return;
      await store.delete(reportId);
    },

    ids: () => store.keys(),
  };
}
