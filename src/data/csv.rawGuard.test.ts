import { beforeEach, describe, expect, it, vi } from "vitest";

// The lazy raw-table load (ensureRawTable) must never put a stored snapshot's older rows back over a source that was re-attached
// or removed while it was loading. Every statement runs on DuckDB's single worker in the order it was queued, so these tests hold
// statements back with deferred promises to recreate the interleavings.

type Deferred = { promise: Promise<void>; resolve: () => void };
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

const mocks = vi.hoisted(() => ({
  register: vi.fn(),
  exec: vi.fn(),
  query: vi.fn(),
  log: [] as string[],
}));
vi.mock("./duckdb", () => ({
  registerBrowserFile: mocks.register,
  dropBrowserFile: async () => undefined,
  exec: mocks.exec,
  query: mocks.query,
}));
import { createRawTable, dropDataSourceTables, hasRawTable, rawEpoch, RawTableSupersededError } from "./csv";

const parquet = (name: string) => new File(["PAR1"], name, { type: "application/vnd.apache.parquet" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.log.length = 0;
  mocks.register.mockResolvedValue(undefined);
  mocks.exec.mockImplementation(async (sql: string) => void mocks.log.push(sql.split(" ").slice(0, 3).join(" ")));
  mocks.query.mockResolvedValue({ columns: ["Region"], rows: [[3]] });
});

describe("the lazy raw-table load", () => {
  it("builds the table and marks it loaded when nothing changed meanwhile", async () => {
    const id = "g_ok";
    await createRawTable(id, parquet("g_ok.parquet"), { unlessChangedSince: rawEpoch(id) });
    expect(hasRawTable(id)).toBe(true);
    expect(mocks.log).toContain("CREATE OR REPLACE");
  });

  it("does not change the epoch itself; an attach or a drop does", async () => {
    const id = "g_epoch";
    const start = rawEpoch(id);
    await createRawTable(id, parquet("a.parquet"), { unlessChangedSince: start });
    expect(rawEpoch(id)).toBe(start);
    await createRawTable(id, parquet("b.csv"));
    expect(rawEpoch(id)).toBe(start + 1);
    await dropDataSourceTables(id);
    expect(rawEpoch(id)).toBe(start + 2);
  });

  it("stands down without creating anything when a re-attach started while the snapshot was being registered", async () => {
    const id = "g_reattach";
    const start = rawEpoch(id);
    const held = deferred();
    mocks.register.mockImplementationOnce(() => held.promise);
    const lazy = createRawTable(id, parquet("old.parquet"), { unlessChangedSince: start });
    const attach = createRawTable(id, parquet("new.csv")); // the re-attach: bumps the epoch before its first await
    await attach;
    held.resolve();
    await expect(lazy).rejects.toBeInstanceOf(RawTableSupersededError);
    // Only the re-attach's CREATE ran.
    expect(mocks.log.filter((s) => s === "CREATE OR REPLACE")).toHaveLength(1);
    expect(hasRawTable(id)).toBe(true);
  });

  it("does not mark the table loaded when the source was removed while its CREATE ran", async () => {
    const id = "g_drop";
    const start = rawEpoch(id);
    const held = deferred();
    mocks.exec.mockImplementationOnce(async () => held.promise); // the lazy CREATE, still on the worker
    const lazy = createRawTable(id, parquet("old.parquet"), { unlessChangedSince: start });
    await vi.waitFor(() => expect(mocks.exec).toHaveBeenCalledTimes(1));
    const drop = dropDataSourceTables(id); // queued behind the CREATE, so its DROP wins
    held.resolve();
    await drop;
    await expect(lazy).rejects.toBeInstanceOf(RawTableSupersededError);
    expect(hasRawTable(id)).toBe(false);
  });

  it("copies nothing into the engine when the source changed while the snapshot was downloading", async () => {
    const id = "g_early";
    const start = rawEpoch(id);
    await createRawTable(id, parquet("new.csv"));
    mocks.register.mockClear();
    await expect(createRawTable(id, parquet("old.parquet"), { unlessChangedSince: start })).rejects.toBeInstanceOf(RawTableSupersededError);
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it("does not mark the table loaded when the source was dropped while it read the header and row count", async () => {
    const id = "g_describe";
    const start = rawEpoch(id);
    const held = deferred();
    mocks.query.mockImplementationOnce(async () => {
      await held.promise;
      return { columns: ["Region"], rows: [] };
    });
    const lazy = createRawTable(id, parquet("old.parquet"), { unlessChangedSince: start });
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalled());
    const drop = dropDataSourceTables(id); // e.g. another report with this source id opened: its DROP runs after the reads
    held.resolve();
    await drop;
    await expect(lazy).rejects.toBeInstanceOf(RawTableSupersededError);
    expect(hasRawTable(id)).toBe(false);
  });

  it("gives every load its own registered file name, so overlapping loads of one source cannot swap or drop each other's", async () => {
    const id = "g_keys";
    const held = deferred();
    mocks.register.mockImplementationOnce(() => held.promise);
    const lazy = createRawTable(id, parquet("old.parquet"), { unlessChangedSince: rawEpoch(id) });
    const attach = createRawTable(id, parquet("new.parquet"));
    await attach;
    held.resolve();
    await expect(lazy).rejects.toBeInstanceOf(RawTableSupersededError);
    const keys = mocks.register.mock.calls.map((c) => c[0] as string);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(/^g_keys\..+\.parquet$/);
  });

  it("leaves the flag to a re-attach that was queued behind its CREATE", async () => {
    const id = "g_after";
    const start = rawEpoch(id);
    const held = deferred();
    mocks.exec.mockImplementationOnce(async () => held.promise);
    const lazy = createRawTable(id, parquet("old.parquet"), { unlessChangedSince: start });
    await vi.waitFor(() => expect(mocks.exec).toHaveBeenCalledTimes(1));
    const attach = createRawTable(id, parquet("new.csv"));
    held.resolve();
    await expect(lazy).rejects.toBeInstanceOf(RawTableSupersededError);
    await attach;
    expect(hasRawTable(id)).toBe(true);
  });
});
