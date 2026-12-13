import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { useDocumentStore } from "../document/store";
import type { DataSource, Field } from "../document/types";
import { useDataStatus } from "./status";
import { useQueryStore } from "../query/store";
import { useUiStore } from "../ui/store";

const mocks = vi.hoisted(() => ({
  readCachedFile: vi.fn(),
  storeFile: vi.fn(),
  flush: vi.fn(),
  ensureRaw: vi.fn(),
  attachTyped: vi.fn(),
  attachCsv: vi.fn(),
  rebuild: vi.fn(),
  inferRaw: vi.fn(),
  sampleRaw: vi.fn(),
  exportRaw: vi.fn(),
  exportTyped: vi.fn(),
  limitMb: { value: null as number | null },
  hasRaw: new Set<string>(),
  readHashes: [] as string[],
}));
vi.mock("../app/library", () => ({
  cacheFile: vi.fn(),
  flushAutosave: mocks.flush,
  libraryMode: () => "server",
  snapshotsEnabled: () => true,
  snapshotLimitMb: () => mocks.limitMb.value,
  storeFile: mocks.storeFile,
  readCachedFile: mocks.readCachedFile,
  // By hash or by id, the stored file comes from the same place here; `readHashes` records which reads named a hash.
  readFileWithHash: (report: unknown, fileId: string, expected: { sha256: string }) => {
    mocks.readHashes.push(`${fileId}@${expected.sha256}`);
    return mocks.readCachedFile(report, fileId);
  },
  reportSession: { deleteFile: vi.fn() },
}));
vi.mock("./duckdb", () => ({ getDb: async () => ({}), query: vi.fn(), exec: vi.fn() }));
vi.mock("./rawTable", () => ({ ensureRawTable: mocks.ensureRaw }));
vi.mock("./csv", () => ({
  attachTypedSnapshot: mocks.attachTyped,
  attachCsv: mocks.attachCsv,
  loadCsv: vi.fn(),
  rebuildTypedTable: mocks.rebuild,
  inferRawFields: mocks.inferRaw,
  sampleRawColumn: mocks.sampleRaw,
  typedTableInfo: () => ({ columns: ["Region", "Rev"], enums: {} }),
  hasRawTable: (id: string) => mocks.hasRaw.has(id),
}));
vi.mock("./snapshotEngine", () => ({ exportRawTableAsParquet: mocks.exportRaw, exportTypedTableAsParquet: mocks.exportTyped }));
import {
  attachFile,
  warmRawTables,
  changeFieldTypeOption,
  readStoredSource,
  refreshDataSourceFields,
  snapshotUnsnapshottedSources,
  startSchemaSync,
} from "./actions";
import { typedSignature, typedSnapshotFileName } from "./typedSnapshot";

const RAW_HASH = "a".repeat(64);
const TYPED_HASH = "b".repeat(64);
const fields: Field[] = [
  { id: "region", name: "Region", sourceName: "Region", type: "text", role: "dimension" },
  { id: "rev", name: "Rev", sourceName: "Rev", type: "number", role: "metric" },
];
const snapshotFile = (name: string) => new File([name], name, { type: "application/vnd.apache.parquet" });
const typedFile = () => snapshotFile(typedSnapshotFileName("ds_t"));
const current = () => useDocumentStore.getState().report.dataSources[0]!;
const reportWith = async (typed: boolean | "stale") => {
  const report = createEmptyReport("Typed");
  const signature = await typedSignature(typed === "stale" ? [fields[0]!, { ...fields[1]!, type: "text" }] : fields);
  const ds: DataSource = {
    id: "ds_t",
    name: "Sales",
    kind: "csv",
    fileName: "sales.csv",
    rowCount: 3,
    fields,
    snapshot: { hash: RAW_HASH, rowCount: 3, createdAt: "2026-11-25T10:00:00.000Z", ...(typed ? { typed: { hash: TYPED_HASH, signature } } : {}) },
  };
  report.dataSources = [ds];
  useDocumentStore.getState().loadReport(report);
  return report;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.limitMb.value = null;
  // Like the real ones: loading or attaching leaves a raw table behind.
  mocks.ensureRaw.mockImplementation(async (id: string) => void mocks.hasRaw.add(id));
  mocks.attachTyped.mockResolvedValue({ rowCount: 3, columns: ["Region", "Rev"] });
  mocks.attachCsv.mockImplementation(async (ds: { id: string }) => {
    mocks.hasRaw.add(ds.id);
    return 3;
  });
  mocks.rebuild.mockResolvedValue(undefined);
  mocks.storeFile.mockResolvedValue(undefined);
  mocks.exportTyped.mockResolvedValue(new Uint8Array([1, 2, 3, 4]));
  mocks.exportRaw.mockResolvedValue(new Uint8Array([9, 9, 9]));
  mocks.readCachedFile.mockImplementation(async (_report: unknown, fileId: string) => snapshotFile(fileId === "ds_t.typed" ? "ds_t.typed.parquet" : "ds_t.parquet"));
  useDataStatus.setState({ engine: "ready", sources: {}, versions: {} });
  mocks.hasRaw.clear();
  mocks.readHashes.length = 0;
  // Most tests are about what happens on demand; the background raw load for editors has its own describe below.
  useUiStore.setState({ mode: "view" });
  useQueryStore.setState({ entries: {} });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("opening a stored source", () => {
  it("reads the typed snapshot, and not the data snapshot, when its signature matches", async () => {
    const report = await reportWith(true);
    const file = await readStoredSource(report, current());
    expect(file?.name).toBe("ds_t.typed.parquet");
    expect(mocks.readCachedFile.mock.calls.map((c) => c[1])).toEqual(["ds_t.typed"]);
    expect(mocks.readHashes).toEqual([`ds_t.typed@${TYPED_HASH}`]);
  });

  it("reads the data snapshot when the report has no typed snapshot (an old report)", async () => {
    const report = await reportWith(false);
    expect((await readStoredSource(report, current()))?.name).toBe("ds_t.parquet");
    expect(mocks.readCachedFile.mock.calls.map((c) => c[1])).toEqual(["ds_t"]);
  });

  it("reads the data snapshot when the typed one was built from other field types", async () => {
    const report = await reportWith("stale");
    expect((await readStoredSource(report, current()))?.name).toBe("ds_t.parquet");
    expect(mocks.readCachedFile.mock.calls.map((c) => c[1])).toEqual(["ds_t"]);
  });
});

describe("attaching a typed snapshot", () => {
  it("builds the typed table from it without the raw table, the data snapshot or re-snapshotting", async () => {
    await reportWith(true);
    await attachFile(current(), typedFile());
    expect(mocks.attachTyped).toHaveBeenCalledWith(expect.objectContaining({ id: "ds_t" }), expect.anything(), { signature: current().snapshot!.typed!.signature, rawHash: RAW_HASH });
    expect(mocks.attachCsv).not.toHaveBeenCalled();
    expect(mocks.ensureRaw).not.toHaveBeenCalled();
    expect(mocks.readCachedFile).not.toHaveBeenCalled();
    expect(mocks.storeFile).not.toHaveBeenCalled();
    expect(mocks.exportRaw).not.toHaveBeenCalled();
    expect(useDataStatus.getState().sources.ds_t?.state).toBe("ready");
    expect(current().rowCount).toBe(3);
  });

  it("warns when the snapshot's CSV columns differ from the saved fields, as opening the data snapshot would", async () => {
    await reportWith(true);
    mocks.attachTyped.mockResolvedValue({ rowCount: 3, columns: ["Region", "Rev", "Extra"] });
    await attachFile(current(), typedFile());
    expect(useDataStatus.getState().sources.ds_t?.warning).toMatch(/columns differ/);
  });

  it("falls back to the data snapshot when the typed one cannot be used, and has the next save replace it", async () => {
    await reportWith(true);
    mocks.attachTyped.mockRejectedValue(new Error("corrupt"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await attachFile(current(), typedFile());
    expect(mocks.readCachedFile.mock.calls.map((c) => c[1])).toEqual(["ds_t"]);
    expect(mocks.readHashes).toEqual([`ds_t@${RAW_HASH}`]); // the data snapshot this revision names, not whatever ds_t holds now
    expect(mocks.attachCsv).toHaveBeenCalledOnce();
    expect(useDataStatus.getState().sources.ds_t).toMatchObject({ state: "ready", error: undefined });

    // The reference still matches the fields, but the file it names is no good: a save makes a new one.
    await snapshotUnsnapshottedSources();
    await vi.waitFor(() => expect(mocks.storeFile).toHaveBeenCalledOnce());
    expect(mocks.storeFile.mock.calls[0]![0]).toBe("ds_t.typed");
  });

  it("has the next save replace a typed snapshot that could not be read when opening (e.g. collected after a version restore)", async () => {
    await reportWith(true);
    // readStoredSource fell back: the report names a typed snapshot that matches its fields, but the data snapshot was opened.
    await attachFile(current(), snapshotFile("ds_t.parquet"));
    expect(mocks.attachCsv).toHaveBeenCalledOnce();
    await snapshotUnsnapshottedSources();
    await vi.waitFor(() => expect(mocks.storeFile).toHaveBeenCalledOnce());
    expect(mocks.storeFile.mock.calls[0]![0]).toBe("ds_t.typed");
  });

  it("is a needs-file state with a message when the fallback has nothing to read either", async () => {
    await reportWith(true);
    mocks.attachTyped.mockRejectedValue(new Error("corrupt"));
    mocks.readCachedFile.mockResolvedValue(null);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await attachFile(current(), typedFile());
    expect(useDataStatus.getState().sources.ds_t).toMatchObject({ state: "needs-file" });
    expect(useDataStatus.getState().sources.ds_t?.error).toMatch(/Re-attach/);
  });
});

describe("a source opened from a typed snapshot loads its raw table only when something needs it", () => {
  beforeEach(async () => {
    await reportWith(true);
    startSchemaSync();
    await attachFile(current(), typedFile());
    vi.useFakeTimers();
  });

  it("changing a field's type: the rebuild reads the data snapshot back first", async () => {
    const order: string[] = [];
    mocks.ensureRaw.mockImplementation(async () => void order.push("ensureRaw"));
    mocks.rebuild.mockImplementation(async () => void order.push("rebuild"));
    useDocumentStore.getState().updateField("ds_t", "rev", { type: "text" });
    await vi.advanceTimersByTimeAsync(400);
    expect(order).toEqual(["ensureRaw", "rebuild"]);
    expect(useDataStatus.getState().sources.ds_t?.state).toBe("ready");
  });

  it("a failed raw load keeps the previous typed table and says why", async () => {
    mocks.ensureRaw.mockRejectedValue(new Error("snapshot gone"));
    useDocumentStore.getState().updateField("ds_t", "rev", { type: "text" });
    await vi.advanceTimersByTimeAsync(400);
    expect(mocks.rebuild).not.toHaveBeenCalled();
    expect(useDataStatus.getState().sources.ds_t).toMatchObject({ state: "ready", error: "snapshot gone" });
  });

  it("Refresh fields re-infers from the raw table, loading it first", async () => {
    const order: string[] = [];
    mocks.ensureRaw.mockImplementation(async () => void order.push("ensureRaw"));
    mocks.inferRaw.mockImplementation(async () => {
      order.push("infer");
      return fields;
    });
    expect(await refreshDataSourceFields("ds_t")).toEqual({ ok: true, changed: 0 });
    expect(order).toEqual(["ensureRaw", "infer"]);
  });

  it("changing a field type samples the raw column, loading the raw table first", async () => {
    const order: string[] = [];
    mocks.ensureRaw.mockImplementation(async () => void order.push("ensureRaw"));
    mocks.sampleRaw.mockImplementation(async () => {
      order.push("sample");
      return ["1", "2"];
    });
    await changeFieldTypeOption("ds_t", "region", "number");
    expect(order).toEqual(["ensureRaw", "sample"]);
    expect(current().fields[0]!.type).toBe("number");
  });

  it("picking the field's current type again cancels an earlier pick still reading its sample", async () => {
    let release!: (v: string[]) => void;
    mocks.sampleRaw.mockImplementation(() => new Promise<string[]>((resolve) => (release = resolve)));
    const slow = changeFieldTypeOption("ds_t", "region", "currency");
    // Text is still the field's type, so this pick changes nothing itself, but the user chose Text last.
    await changeFieldTypeOption("ds_t", "region", "text");
    release(["$1"]);
    await slow;
    expect(current().fields[0]).toMatchObject({ type: "text" });
    expect(current().fields[0]!.semantic).toBeUndefined();
  });

  it("picking a semantic type sets the physical type, the semantic type and the currency code in one undo step", async () => {
    mocks.sampleRaw.mockImplementation(async () => ["€12", "€3,50"]);
    const before = useDocumentStore.getState().history.past.length;
    await changeFieldTypeOption("ds_t", "region", "currency");
    expect(current().fields[0]).toMatchObject({ type: "number", semantic: "currency", currency: "EUR", decimalSeparator: ",", typeOverridden: true });
    expect(useDocumentStore.getState().history.past.length).toBe(before + 1);
    useDocumentStore.getState().undo();
    expect(current().fields[0]).toMatchObject({ type: "text" });
    expect(current().fields[0]!.semantic).toBeUndefined();
  });

  it("a later pick wins over an earlier one still reading its sample", async () => {
    let release!: (v: string[]) => void;
    mocks.sampleRaw.mockImplementation(() => new Promise<string[]>((resolve) => (release = resolve)));
    const slow = changeFieldTypeOption("ds_t", "region", "currency");
    await changeFieldTypeOption("ds_t", "region", "country");
    release(["$1"]);
    await slow;
    expect(current().fields[0]).toMatchObject({ type: "text", semantic: "country" });
  });

  it("switching only the semantic type needs no sample", async () => {
    mocks.sampleRaw.mockClear();
    await changeFieldTypeOption("ds_t", "region", "country");
    expect(mocks.sampleRaw).not.toHaveBeenCalled();
    expect(current().fields[0]).toMatchObject({ type: "text", semantic: "country" });
  });
});

describe("keeping the typed snapshot in step with the typed table", () => {
  async function opened() {
    await reportWith(true);
    startSchemaSync();
    await attachFile(current(), typedFile());
    vi.useFakeTimers();
  }

  it("regenerates it after a field edit settles, recording the reference only once it is stored", async () => {
    await opened();
    let finishStore!: () => void;
    mocks.storeFile.mockImplementation(() => new Promise<void>((resolve) => (finishStore = resolve)));
    useDocumentStore.getState().updateField("ds_t", "rev", { type: "text" });
    await vi.advanceTimersByTimeAsync(400);
    expect(mocks.exportTyped).not.toHaveBeenCalled(); // waits for the edits to settle
    await vi.advanceTimersByTimeAsync(3100);
    await vi.waitFor(() => expect(mocks.storeFile).toHaveBeenCalledOnce());
    expect(mocks.storeFile.mock.calls[0]![0]).toBe("ds_t.typed");
    expect(mocks.storeFile.mock.calls[0]![1].name).toBe("ds_t.typed.parquet");
    // Uploaded bytes are not registered yet: the report still carries the old reference, which no longer matches its fields.
    const expected = await typedSignature(current().fields);
    expect(current().snapshot!.typed!.signature).not.toBe(expected);
    finishStore();
    await vi.waitFor(() => expect(current().snapshot!.typed!.signature).toBe(expected));
    expect(current().snapshot!.hash).toBe(RAW_HASH);
    // The raw table was loaded for the rebuild, so the parse-failure counts go in too, for the fields the table was built from.
    expect(mocks.exportTyped).toHaveBeenCalledWith("ds_t", { signature: expected, rawHash: RAW_HASH }, current().fields);
    expect(mocks.flush).toHaveBeenCalled();
  });

  it("clears the reference and shows nothing to the user when storing fails", async () => {
    await opened();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.storeFile.mockRejectedValue(new Error("server down"));
    useDocumentStore.getState().updateField("ds_t", "rev", { type: "text" });
    await vi.advanceTimersByTimeAsync(3500);
    await vi.waitFor(() => expect(current().snapshot!.typed).toBeUndefined());
    expect(current().snapshot).toMatchObject({ hash: RAW_HASH, rowCount: 3 });
    expect(useDataStatus.getState().sources.ds_t?.snapshotError).toBeUndefined();
    // It does not try again on every save this session.
    mocks.storeFile.mockClear();
    await snapshotUnsnapshottedSources();
    await vi.advanceTimersByTimeAsync(4000);
    expect(mocks.storeFile).not.toHaveBeenCalled();
  });

  it("does not store one that is over the server's limit", async () => {
    await opened();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.limitMb.value = 0.000001;
    useDocumentStore.getState().updateField("ds_t", "rev", { type: "text" });
    await vi.advanceTimersByTimeAsync(3500);
    await vi.waitFor(() => expect(current().snapshot!.typed).toBeUndefined());
    expect(mocks.storeFile).not.toHaveBeenCalled();
  });

  it("does not record an upload for a table that has since changed, and does not redo work the reference already covers", async () => {
    await opened();
    let finishStore!: () => void;
    mocks.storeFile.mockImplementation(() => new Promise<void>((resolve) => (finishStore = resolve)));
    useDocumentStore.getState().updateField("ds_t", "rev", { type: "text" });
    await vi.advanceTimersByTimeAsync(3500);
    await vi.waitFor(() => expect(mocks.storeFile).toHaveBeenCalledOnce());
    // Back to the original types while that upload is still going: the typed table is the original one again.
    useDocumentStore.getState().updateField("ds_t", "rev", { type: "number", typeOverridden: true });
    await vi.advanceTimersByTimeAsync(400);
    finishStore();
    await vi.advanceTimersByTimeAsync(0);
    // The upload that finished was for the other schema: the reference (still the original, which matches) is untouched.
    expect(current().snapshot!.typed).toEqual({ hash: TYPED_HASH, signature: await typedSignature(fields) });
    // The run that edit scheduled finds the reference already matches the table, so it exports and uploads nothing more.
    await vi.advanceTimersByTimeAsync(4000);
    expect(mocks.exportTyped).toHaveBeenCalledOnce();
    expect(mocks.storeFile).toHaveBeenCalledOnce();
  });

  it("upgrades a report from before typed snapshots on its first save, never on open", async () => {
    await reportWith(false);
    await attachFile(current(), snapshotFile("ds_t.parquet"));
    expect(mocks.storeFile).not.toHaveBeenCalled();
    await snapshotUnsnapshottedSources(); // a save
    await vi.waitFor(() => expect(current().snapshot!.typed).toBeTruthy());
    expect(current().snapshot!.typed!.signature).toBe(await typedSignature(fields));
    expect(mocks.storeFile.mock.calls.map((c) => c[0])).toEqual(["ds_t.typed"]);
  });

  it("re-attaching a CSV stores a new data snapshot first, drops the old typed reference, then stores a typed one for it", async () => {
    await reportWith(true);
    await attachFile(current(), typedFile());
    const oldTyped = current().snapshot!.typed!;
    const storedIds: string[] = [];
    let typedDuringRawUpload: unknown;
    mocks.storeFile.mockImplementation(async (fileId: string) => {
      storedIds.push(fileId);
      if (fileId === "ds_t") typedDuringRawUpload = current().snapshot!.typed; // not yet replaced: the new reference follows the upload
    });
    await attachFile(current(), new File(["Region,Rev\nAPAC,1\n"], "sales.csv", { type: "text/csv" }));
    await vi.waitFor(() => expect(storedIds).toEqual(["ds_t", "ds_t.typed"]));
    expect(typedDuringRawUpload).toEqual(oldTyped);
    await vi.waitFor(() => expect(current().snapshot!.typed!.hash).not.toBe(TYPED_HASH));
    expect(current().snapshot!.hash).not.toBe(RAW_HASH);
    expect(current().snapshot!.typed!.hash).not.toBe(TYPED_HASH);
    expect(mocks.exportTyped).toHaveBeenCalledWith("ds_t", { signature: current().snapshot!.typed!.signature, rawHash: current().snapshot!.hash }, current().fields);
  });

  it("does nothing for a report whose typed snapshot is current", async () => {
    vi.useFakeTimers();
    await reportWith(true);
    await attachFile(current(), typedFile());
    await snapshotUnsnapshottedSources();
    await vi.runAllTimersAsync();
    expect(mocks.storeFile).not.toHaveBeenCalled();
    expect(mocks.exportTyped).not.toHaveBeenCalled();
  });
});

describe("loading the raw table in the background for editors", () => {
  const settle = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
  };

  it("in edit mode, loads it once the widget queries have settled", async () => {
    vi.useFakeTimers();
    useUiStore.setState({ mode: "edit" });
    await reportWith(true);
    await attachFile(current(), typedFile());
    // Attaching clears the query cache; the widgets then ask for their data again.
    useQueryStore.setState({ entries: { q1: { status: "loading", sql: "SELECT 1", startedAt: 0 } } });
    await settle(1000);
    expect(mocks.ensureRaw).not.toHaveBeenCalled(); // a widget is still waiting for its result
    useQueryStore.setState({ entries: {} });
    await settle(400);
    expect(mocks.ensureRaw).toHaveBeenCalledTimes(1);
    expect(mocks.ensureRaw).toHaveBeenCalledWith("ds_t");
  });

  it("never loads it in view mode, and loads it on switching to edit mode", async () => {
    vi.useFakeTimers();
    await reportWith(true);
    await attachFile(current(), typedFile());
    await settle(2000);
    expect(mocks.ensureRaw).not.toHaveBeenCalled();
    useUiStore.setState({ mode: "edit" });
    warmRawTables();
    await settle(400);
    expect(mocks.ensureRaw).toHaveBeenCalledTimes(1);
  });

  it("does not load it when the raw table is already there, or the author switched to view mode before it started", async () => {
    vi.useFakeTimers();
    useUiStore.setState({ mode: "edit" });
    await reportWith(true);
    await attachFile(current(), typedFile());
    useUiStore.setState({ mode: "view" });
    await settle(400);
    mocks.hasRaw.add("ds_t");
    useUiStore.setState({ mode: "edit" });
    warmRawTables();
    await settle(400);
    expect(mocks.ensureRaw).not.toHaveBeenCalled();
  });

  it("waits for the report's other sources to open, so it never holds up their first paint", async () => {
    vi.useFakeTimers();
    useUiStore.setState({ mode: "edit" });
    const report = await reportWith(true);
    const second: DataSource = { id: "ds_2", name: "Targets", kind: "csv", fileName: "t.csv", fields: [] };
    useDocumentStore.getState().loadReport({ ...report, dataSources: [...report.dataSources, second] });
    useDataStatus.getState().setSource("ds_2", { state: "none" }); // still downloading in rehydrate
    await attachFile(current(), typedFile());
    await settle(2000);
    expect(mocks.ensureRaw).not.toHaveBeenCalled();
    useDataStatus.getState().setSource("ds_2", { state: "loading" });
    await settle(2000);
    expect(mocks.ensureRaw).not.toHaveBeenCalled();
    useDataStatus.getState().setSource("ds_2", { state: "ready" });
    await settle(400);
    expect(mocks.ensureRaw).toHaveBeenCalledWith("ds_t");
  });

  it("waits while a live sheet with no cached copy is still on its first fetch", async () => {
    vi.useFakeTimers();
    useUiStore.setState({ mode: "edit" });
    const report = await reportWith(true);
    const sheet: DataSource = { id: "ds_sheet", name: "Sheet", kind: "sheets", fileName: "Google Sheet", fields: [] };
    useDocumentStore.getState().loadReport({ ...report, dataSources: [...report.dataSources, sheet] });
    useDataStatus.getState().setSource("ds_sheet", { state: "needs-file", refreshingSheet: true });
    await attachFile(current(), typedFile());
    await settle(2000);
    expect(mocks.ensureRaw).not.toHaveBeenCalled();
    useDataStatus.getState().setSource("ds_sheet", { state: "needs-file", refreshingSheet: false, needsAuth: true });
    await settle(400);
    expect(mocks.ensureRaw).toHaveBeenCalledWith("ds_t");
  });

  it("stops waiting when the source it was waiting for is removed from the report", async () => {
    vi.useFakeTimers();
    useUiStore.setState({ mode: "edit" });
    const report = await reportWith(true);
    const second: DataSource = { id: "ds_2", name: "Targets", kind: "csv", fileName: "t.csv", fields: [] };
    useDocumentStore.getState().loadReport({ ...report, dataSources: [...report.dataSources, second] });
    useDataStatus.getState().setSource("ds_2", { state: "loading" });
    await attachFile(current(), typedFile());
    await settle(1000);
    expect(mocks.ensureRaw).not.toHaveBeenCalled();
    useDocumentStore.getState().loadReport({ ...useDocumentStore.getState().report, dataSources: [current()] });
    await settle(400);
    expect(mocks.ensureRaw).toHaveBeenCalledWith("ds_t");
  });

  it("is scheduled again for another report with the same source id, even while the first one's is still waiting", async () => {
    vi.useFakeTimers();
    useUiStore.setState({ mode: "edit" });
    await reportWith(true);
    useQueryStore.setState({ entries: { q1: { status: "loading", sql: "SELECT 1", startedAt: 0 } } });
    await attachFile(current(), typedFile()); // report A: its warmup waits for the query
    useQueryStore.setState({ entries: { q1: { status: "loading", sql: "SELECT 1", startedAt: 0 } } });
    await reportWith(true); // report B (a duplicate: same source id) opens before A's warmup ran
    await attachFile(current(), typedFile());
    useQueryStore.setState({ entries: {} });
    await settle(400);
    expect(mocks.ensureRaw).toHaveBeenCalledTimes(1); // B's; A's saw that A is no longer open
  });

  it("is not started when edit mode was left, or the source removed, while it waited its turn in the queue", async () => {
    vi.useFakeTimers();
    useUiStore.setState({ mode: "edit" });
    await reportWith(true);
    await attachFile(current(), typedFile());
    // Other table work holds the queue (an attach of a source outside this report, so the report itself counts as settled).
    let finishOther!: () => void;
    mocks.attachCsv.mockImplementationOnce(() => new Promise<number>((resolve) => (finishOther = () => resolve(3))));
    const other = attachFile({ ...current(), id: "ds_other" }, new File(["a\n1\n"], "other.csv", { type: "text/csv" }));
    await vi.waitFor(() => expect(mocks.attachCsv).toHaveBeenCalledOnce());
    await settle(400); // the warmup is now queued behind it
    useUiStore.setState({ mode: "view" });
    finishOther();
    await other;
    await settle(100);
    expect(mocks.ensureRaw).not.toHaveBeenCalled();
  });

  it("only warns when the background load fails; the next feature that needs the table tries again", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.ensureRaw.mockRejectedValueOnce(new Error("offline"));
    useUiStore.setState({ mode: "edit" });
    await reportWith(true);
    await attachFile(current(), typedFile());
    await settle(400);
    expect(mocks.ensureRaw).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("original columns not preloaded"), expect.any(Error));
    expect(useDataStatus.getState().sources.ds_t?.state).toBe("ready");
    warn.mockRestore();
  });
});
