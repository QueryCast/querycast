import { clearDraft, loadDraft, type DraftStoreOptions } from "./autosave";
import type { KeyValueStore } from "./kvStore";
import type { FileRecord } from "./localFiles";
import type { FileRepository, ReportRepository, StoredReport } from "./repositories";

export type LegacyFileCache = {
  list(): Promise<string[]>;
  get(dataSourceId: string): Promise<File | null>;
  delete(dataSourceId: string): Promise<void>;
};

export function createLegacyFileCache(store: KeyValueStore<FileRecord>): LegacyFileCache {
  const isLegacyKey = (key: string) => !key.includes("/");
  return {
    async list() {
      return (await store.keys()).filter(isLegacyKey);
    },
    async get(dataSourceId) {
      const record = await store.get(dataSourceId);
      if (!record || !(record.blob instanceof Blob)) return null;
      return new File([record.blob], record.name || `${dataSourceId}.csv`, {
        type: record.type || record.blob.type || "text/csv",
        lastModified: typeof record.lastModified === "number" ? record.lastModified : Date.now(),
      });
    },
    async delete(dataSourceId) {
      await store.delete(dataSourceId);
    },
  };
}

export type MigrateDraftOptions = {
  reports: ReportRepository;
  files: FileRepository;
  legacyFiles: LegacyFileCache;
  draft?: DraftStoreOptions;
};

// Idempotent one-time move of the pre-library draft and flat CSV cache into the report library.
// Legacy keys are deleted only after the report and its files are saved; unreadable drafts are left intact.
export async function migrateDraftToLibrary(options: MigrateDraftOptions): Promise<StoredReport | null> {
  const { reports, files, legacyFiles } = options;
  const draft = await loadDraft(options.draft);
  if (!draft?.ok) return null;

  const stored = (await reports.get(draft.report.id)) ?? (await reports.create(draft.report));

  for (const source of draft.report.dataSources) {
    const file = await legacyFiles.get(source.id);
    if (file) await files.put(stored.id, source.id, file);
  }
  for (const id of await legacyFiles.list()) await legacyFiles.delete(id);
  await clearDraft(options.draft);
  return stored;
}
