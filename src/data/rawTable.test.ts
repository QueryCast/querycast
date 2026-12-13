import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { useDocumentStore } from "../document/store";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  readHash: vi.fn(),
  create: vi.fn(),
  has: new Set<string>(),
  epochs: new Map<string, number>(),
  stored: new Map<string, Record<string, { nonNullRaw: number; nonNullTyped: number }>>(),
  stats: vi.fn(),
  getDb: vi.fn(),
  exec: vi.fn(),
}));
vi.mock("../app/library", () => ({ readCachedFile: mocks.read, readFileWithHash: mocks.readHash }));
vi.mock("./csv", () => ({
  createRawTable: mocks.create,
  hasRawTable: (id: string) => mocks.has.has(id),
  rawEpoch: (id: string) => mocks.epochs.get(id) ?? 0,
  storedParseStats: (id: string) => mocks.stored.get(id),
  fieldParseStats: mocks.stats,
  writeTypedSnapshot: vi.fn(),
  dropDataSourceTables: vi.fn(),
}));
vi.mock("./duckdb", () => ({ getDb: mocks.getDb, exec: mocks.exec, query: vi.fn() }));
import { ensureRawTable, parseStatsWithRawTable } from "./rawTable";
import { exportRawTableAsParquet } from "./snapshotEngine";

const snapshot = new File(["PAR1"], "ds_1.parquet", { type: "application/vnd.apache.parquet" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.has.clear();
  mocks.epochs.clear();
  mocks.stored.clear();
  mocks.read.mockResolvedValue(snapshot);
  mocks.readHash.mockResolvedValue(snapshot);
  mocks.create.mockImplementation(async (id: string) => {
    await Promise.resolve();
    mocks.has.add(id);
  });
  mocks.stats.mockResolvedValue({});
  // A source with no snapshot reference is read by its file id; one with a reference, by its hash (below).
  useDocumentStore.getState().loadReport({ ...createEmptyReport("R"), id: "rep_1", dataSources: [{ id: "ds_1", name: "S", kind: "csv", fileName: "s.csv", fields: [] }] });
});

describe("ensureRawTable", () => {
  it("builds the raw table from the stored data snapshot of the open report", async () => {
    await ensureRawTable("ds_1");
    expect(mocks.read).toHaveBeenCalledWith(expect.objectContaining({ id: "rep_1" }), "ds_1");
    expect(mocks.create).toHaveBeenCalledWith("ds_1", snapshot, { unlessChangedSince: 0 });
  });

  it("passes the source's raw-table epoch from when it started, so a re-attach meanwhile makes it stand down", async () => {
    mocks.epochs.set("ds_1", 4);
    await ensureRawTable("ds_1");
    expect(mocks.create).toHaveBeenCalledWith("ds_1", snapshot, { unlessChangedSince: 4 });
  });

  it("does not reuse a load that started before the source was re-attached or reopened", async () => {
    let finishFirst!: () => void;
    mocks.create.mockImplementationOnce(() => new Promise<void>((resolve) => (finishFirst = resolve)));
    const first = ensureRawTable("ds_1");
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    mocks.epochs.set("ds_1", 1); // e.g. another report with the same source id was opened from its typed snapshot
    const second = ensureRawTable("ds_1");
    await second;
    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(mocks.create).toHaveBeenLastCalledWith("ds_1", snapshot, { unlessChangedSince: 1 });
    finishFirst();
    await first;
  });

  it("reads the data snapshot by the hash the open report records", async () => {
    const report = useDocumentStore.getState().report;
    useDocumentStore.getState().loadReport({
      ...report,
      dataSources: [{ id: "ds_1", name: "S", kind: "csv", fileName: "s.csv", fields: [], snapshot: { hash: "a".repeat(64), rowCount: 1, createdAt: "2026-11-25T00:00:00Z" } }],
    });
    await ensureRawTable("ds_1");
    expect(mocks.readHash).toHaveBeenCalledWith(expect.objectContaining({ id: "rep_1" }), "ds_1", expect.objectContaining({ sha256: "a".repeat(64) }));
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("does nothing when the raw table already exists (every source not opened from a typed snapshot)", async () => {
    mocks.has.add("ds_1");
    await ensureRawTable("ds_1");
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("loads once for concurrent callers, and not again afterwards", async () => {
    await Promise.all([ensureRawTable("ds_1"), ensureRawTable("ds_1"), ensureRawTable("ds_1")]);
    await ensureRawTable("ds_1");
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("rejects, and can be retried, when the data snapshot cannot be read back", async () => {
    mocks.read.mockResolvedValueOnce(null);
    await expect(ensureRawTable("ds_1")).rejects.toThrow(/Re-attach/);
    await ensureRawTable("ds_1");
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("rejects when building the table fails", async () => {
    mocks.create.mockRejectedValueOnce(new Error("bad parquet"));
    await expect(ensureRawTable("ds_1")).rejects.toThrow("bad parquet");
  });
});

describe("the parse-failure counts", () => {
  it("load the raw table before comparing it with the typed one", async () => {
    const order: string[] = [];
    mocks.create.mockImplementation(async (id: string) => {
      order.push("raw");
      mocks.has.add(id);
    });
    mocks.stats.mockImplementation(async () => {
      order.push("stats");
      return { rev: { nonNullRaw: 3, nonNullTyped: 2 } };
    });
    expect(await parseStatsWithRawTable({ id: "ds_1", fields: [] })).toEqual({ rev: { nonNullRaw: 3, nonNullTyped: 2 } });
    expect(order).toEqual(["raw", "stats"]);
  });

  it("use the counts stored in the typed snapshot instead of loading the raw table", async () => {
    const fields = [
      { id: "rev", name: "Rev", sourceName: "Rev", type: "number" as const, role: "metric" as const },
      { id: "calc", name: "Calc", sourceName: "", type: "number" as const, role: "metric" as const, formula: "[rev] * 2" },
    ];
    mocks.stored.set("ds_1", { rev: { nonNullRaw: 3, nonNullTyped: 2 }, gone: { nonNullRaw: 1, nonNullTyped: 1 } });
    expect(await parseStatsWithRawTable({ id: "ds_1", fields })).toEqual({ rev: { nonNullRaw: 3, nonNullTyped: 2 } });
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.stats).not.toHaveBeenCalled();
  });

  it("load the raw table when the stored counts do not cover every field", async () => {
    mocks.stored.set("ds_1", { rev: { nonNullRaw: 3, nonNullTyped: 2 } });
    const fields = [
      { id: "rev", name: "Rev", sourceName: "Rev", type: "number" as const, role: "metric" as const },
      { id: "region", name: "Region", sourceName: "Region", type: "text" as const, role: "dimension" as const },
    ];
    await parseStatsWithRawTable({ id: "ds_1", fields });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.stats).toHaveBeenCalledTimes(1);
  });

  it("count live once the raw table is loaded, even with stored counts", async () => {
    mocks.has.add("ds_1");
    mocks.stored.set("ds_1", {});
    await parseStatsWithRawTable({ id: "ds_1", fields: [] });
    expect(mocks.stats).toHaveBeenCalledTimes(1);
  });

  it("do not load it when a source already has one", async () => {
    mocks.has.add("ds_1");
    await parseStatsWithRawTable({ id: "ds_1", fields: [] });
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("exporting the raw rows (data snapshot, export with data)", () => {
  it("loads the raw table first for a source opened from a typed snapshot", async () => {
    const order: string[] = [];
    mocks.create.mockImplementation(async (id: string) => {
      order.push("raw");
      mocks.has.add(id);
    });
    mocks.getDb.mockResolvedValue({ copyFileToBuffer: async () => new Uint8Array([1]), dropFile: async () => undefined });
    mocks.exec.mockImplementation(async (sql: string) => void order.push(sql.startsWith("COPY") ? "copy" : sql));
    expect(await exportRawTableAsParquet("ds_1")).toEqual(new Uint8Array([1]));
    expect(order).toEqual(["raw", "copy"]);
  });
});
