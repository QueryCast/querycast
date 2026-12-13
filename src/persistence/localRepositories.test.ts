import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach } from "vitest";
import { createIdbStore, createMemoryStore } from "./kvStore";
import { createLocalFileRepository, type FileRecord } from "./localFiles";
import { createLocalReportRepository, type StoredReportRecord } from "./localReports";
import { describeRepositoryContract } from "./repositoryContract";
import { FILE_CACHE_STORE, REPORT_STORE, resetDatabaseForTests } from "./idb";

describeRepositoryContract("local repositories over in-memory stores", () => {
  const files = createLocalFileRepository(createMemoryStore<FileRecord>());
  const reports = createLocalReportRepository({ store: createMemoryStore<StoredReportRecord>(), files });
  return { reports, files };
});

describeRepositoryContract("local repositories over IndexedDB", () => {
  const files = createLocalFileRepository(createIdbStore<FileRecord>(FILE_CACHE_STORE));
  const reports = createLocalReportRepository({ store: createIdbStore<StoredReportRecord>(REPORT_STORE), files });
  return { reports, files };
});

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetDatabaseForTests();
});
