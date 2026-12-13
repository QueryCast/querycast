export {
  REPORT_FILE_EXTENSION,
  slugifyReportName,
  reportFileName,
  serializeReportForExport,
  downloadReport,
  readReportFile,
} from "./fileIO";
export {
  hasEmbeddedImages,
  detachEmbeddedImages,
  inlineReportImages,
  migrateReportImages,
  importReportWithImages,
  type ExtractedImage,
} from "./reportImages";
export {
  DRAFT_STORAGE_KEY,
  DRAFT_RECORD_KEY,
  saveDraft,
  loadDraft,
  clearDraft,
  startAutosave,
  type DraftStore,
  type DraftStoreOptions,
  type SaveDraftResult,
  type StorageLike,
  type EventTargetLike,
  type AutosaveOptions,
} from "./autosave";
export {
  QUERYCAST_DB,
  DRAFT_STORE,
  QUERYCAST_DB_VERSION,
} from "./idb";
export { FILE_CACHE_STORE, REPORT_STORE } from "./idb";
export type {
  FileRepository,
  ReportRepository,
  ReportSummary,
  SaveResult,
  StoredReport,
} from "./repositories";
export { createLocalFileRepository, type FileRecord } from "./localFiles";
export {
  createSnapshotCache,
  withSnapshotCache,
  DEFAULT_SNAPSHOT_CACHE_MAX_BYTES,
  SNAPSHOT_CACHE_PREFIX,
  SNAPSHOT_CACHE_INDEX_KEY,
  type SnapshotCache,
  type SnapshotCacheOptions,
  type SnapshotCacheValue,
} from "./snapshotCache";
export { createLocalReportRepository, type StoredReportRecord } from "./localReports";
export { createIdbStore, createMemoryStore, type KeyValueStore } from "./kvStore";
export { migrateDraftToLibrary, createLegacyFileCache, type LegacyFileCache } from "./migrateDraft";
export { VIEW_MODE_HASH, isViewMode, setViewModeHash } from "./viewLink";
