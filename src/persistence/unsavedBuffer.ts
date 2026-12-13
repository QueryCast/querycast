// Offline buffer in IndexedDB (one entry per report) holding the latest unconfirmed document and its baseRev
// so replay goes through normal optimistic-locked save().
import { parseReport, serializeReport } from "../document/serialize";
import type { Report } from "../document/types";
import type { KeyValueStore } from "./kvStore";

export type UnsavedRecord = {
  /** Serialized JSON so schema changes stay readable through parseReport/migrate. */
  json: string;
  baseRev: number;
  savedAt: string;
};

export type UnsavedChange = { report: Report; baseRev: number; savedAt: string };

export interface UnsavedBuffer {
  put(reportId: string, report: Report, baseRev: number): Promise<void>;
  get(reportId: string): Promise<UnsavedChange | undefined>;
  delete(reportId: string): Promise<void>;
  ids(): Promise<string[]>;
}

export function createUnsavedBuffer(store: KeyValueStore<UnsavedRecord>, now: () => Date = () => new Date()): UnsavedBuffer {
  return {
    put: (reportId, report, baseRev) => store.put(reportId, { json: serializeReport(report), baseRev, savedAt: now().toISOString() }),

    async get(reportId) {
      const record = await store.get(reportId);
      if (!record) return undefined;
      const parsed = parseReport(record.json);
      return parsed.ok ? { report: parsed.report, baseRev: record.baseRev, savedAt: record.savedAt } : undefined;
    },

    delete: (reportId) => store.delete(reportId),

    ids: () => store.keys(),
  };
}
