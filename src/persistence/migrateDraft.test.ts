import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import { serializeReport } from "../document/serialize";
import type { DataSource, Report } from "../document/types";
import { DRAFT_STORAGE_KEY, type DraftStore, type StorageLike } from "./autosave";
import { createMemoryStore } from "./kvStore";
import { createLocalFileRepository, type FileRecord } from "./localFiles";
import { createLocalReportRepository, type StoredReportRecord } from "./localReports";
import { createLegacyFileCache, migrateDraftToLibrary, type LegacyFileCache } from "./migrateDraft";

function fakeDraftStore(initial: string | null = null): DraftStore & { value: string | null } {
  const state = {
    value: initial,
    async get() {
      return state.value;
    },
    async set(value: string) {
      state.value = value;
    },
    async clear() {
      state.value = null;
    },
  };
  return state;
}

function fakeLegacyStorage(initial?: string): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  if (initial !== undefined) map.set(DRAFT_STORAGE_KEY, initial);
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

function fakeLegacyFiles(initial: Record<string, File> = {}): LegacyFileCache & { map: Map<string, File> } {
  const map = new Map(Object.entries(initial));
  return {
    map,
    async list() {
      return [...map.keys()];
    },
    async get(id) {
      return map.get(id) ?? null;
    },
    async delete(id) {
      map.delete(id);
    },
  };
}

function setup() {
  const files = createLocalFileRepository(createMemoryStore<FileRecord>());
  const reports = createLocalReportRepository({ store: createMemoryStore<StoredReportRecord>(), files });
  return { files, reports };
}

function csvSource(id: string): DataSource {
  return { id, name: `${id}.csv`, kind: "csv", fileName: `${id}.csv`, fields: [], rowCount: 1 };
}

function draftWith(...sourceIds: string[]): Report {
  const report = createEmptyReport("My draft");
  report.dataSources = sourceIds.map(csvSource);
  return report;
}

const csv = (name: string, body: string) => new File([body], name, { type: "text/csv" });

describe("migrating the draft into the report library", () => {
  it("turns an IndexedDB draft into the first report, with its cached CSVs attached", async () => {
    const { reports, files } = setup();
    const draft = draftWith("ds_1", "ds_2");
    const legacyFiles = fakeLegacyFiles({ ds_1: csv("a.csv", "a\n1\n"), ds_2: csv("b.csv", "b\n2\n") });

    const migrated = await migrateDraftToLibrary({
      reports,
      files,
      draft: { store: fakeDraftStore(serializeReport(draft)), legacyStorage: fakeLegacyStorage() },
      legacyFiles,
    });

    expect(migrated?.report).toEqual(draft);
    const list = await reports.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: draft.id, name: "My draft", rev: 1 });
    expect(await (await files.get(draft.id, "ds_1"))?.text()).toBe("a\n1\n");
    expect((await files.get(draft.id, "ds_1"))?.name).toBe("a.csv");
    expect(await (await files.get(draft.id, "ds_2"))?.text()).toBe("b\n2\n");
  });

  it("turns a legacy localStorage draft into the first report the same way", async () => {
    const { reports, files } = setup();
    const draft = draftWith("ds_1");
    const legacyFiles = fakeLegacyFiles({ ds_1: csv("a.csv", "a\n1\n") });

    await migrateDraftToLibrary({
      reports,
      files,
      draft: { store: fakeDraftStore(), legacyStorage: fakeLegacyStorage(serializeReport(draft)) },
      legacyFiles,
    });

    expect((await reports.list()).map((r) => r.id)).toEqual([draft.id]);
    expect(await (await files.get(draft.id, "ds_1"))?.text()).toBe("a\n1\n");
  });

  it("leaves nothing behind once the draft has moved, so it only happens once", async () => {
    const { reports, files } = setup();
    const draft = draftWith("ds_1");
    const store = fakeDraftStore(serializeReport(draft));
    const legacyStorage = fakeLegacyStorage();
    const legacyFiles = fakeLegacyFiles({ ds_1: csv("a.csv", "a\n"), orphan: csv("old.csv", "old\n") });
    const options = { reports, files, draft: { store, legacyStorage }, legacyFiles };

    await migrateDraftToLibrary(options);
    expect(store.value).toBeNull();
    expect(legacyFiles.map.size).toBe(0);
    expect(await files.list(draft.id)).toEqual(["ds_1"]);

    expect(await migrateDraftToLibrary(options)).toBeNull();
    expect(await reports.list()).toHaveLength(1);
  });

  it("starts an empty library when there is no draft", async () => {
    const { reports, files } = setup();
    const migrated = await migrateDraftToLibrary({
      reports,
      files,
      draft: { store: fakeDraftStore(), legacyStorage: fakeLegacyStorage() },
      legacyFiles: fakeLegacyFiles(),
    });
    expect(migrated).toBeNull();
    expect(await reports.list()).toEqual([]);
  });

  it("leaves an unreadable draft alone rather than throwing it away", async () => {
    const { reports, files } = setup();
    const store = fakeDraftStore("{corrupt");
    const migrated = await migrateDraftToLibrary({
      reports,
      files,
      draft: { store, legacyStorage: fakeLegacyStorage() },
      legacyFiles: fakeLegacyFiles({ ds_1: csv("a.csv", "a\n") }),
    });
    expect(migrated).toBeNull();
    expect(await reports.list()).toEqual([]);
    expect(store.value).toBe("{corrupt");
  });

  it("finishes an interrupted migration without making a second report", async () => {
    const { reports, files } = setup();
    const draft = draftWith("ds_1");
    await reports.create(draft);
    const store = fakeDraftStore(serializeReport(draft));
    const legacyFiles = fakeLegacyFiles({ ds_1: csv("a.csv", "a\n1\n") });

    await migrateDraftToLibrary({
      reports,
      files,
      draft: { store, legacyStorage: fakeLegacyStorage() },
      legacyFiles,
    });

    expect(await reports.list()).toHaveLength(1);
    expect(await (await files.get(draft.id, "ds_1"))?.text()).toBe("a\n1\n");
    expect(store.value).toBeNull();
  });

  it("moves files out of the very store the library keeps them in, without deleting what it just wrote", async () => {
    const store = createMemoryStore<FileRecord>();
    const files = createLocalFileRepository(store);
    const reports = createLocalReportRepository({ store: createMemoryStore<StoredReportRecord>(), files });
    const draft = draftWith("ds_1");
    await store.put("ds_1", { blob: csv("a.csv", "a\n1\n"), name: "a.csv", type: "text/csv", lastModified: 1 });

    await migrateDraftToLibrary({
      reports,
      files,
      draft: { store: fakeDraftStore(serializeReport(draft)), legacyStorage: fakeLegacyStorage() },
      legacyFiles: createLegacyFileCache(store),
    });

    expect(await store.keys()).toEqual([`${draft.id}/ds_1`]);
    expect(await (await files.get(draft.id, "ds_1"))?.text()).toBe("a\n1\n");
  });
});
