import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import type { Report } from "../document/types";

const mocks = vi.hoisted(() => ({ byId: vi.fn(), byHash: vi.fn() }));
vi.mock("../app/library", () => ({ readCachedFile: mocks.byId, readFileWithHash: mocks.byHash }));
import { readDataSnapshot, readReportFile } from "./storedFiles";

const RAW = "a".repeat(64);
const report = (): Report => ({
  ...createEmptyReport("Export"),
  id: "rep_1",
  dataSources: [
    { id: "ds_snap", name: "Orders", kind: "csv", fileName: "orders.csv", fields: [], snapshot: { hash: RAW, rowCount: 2, createdAt: "2026-11-25T00:00:00Z" } },
    { id: "ds_plain", name: "Targets", kind: "csv", fileName: "targets.csv", fields: [] },
  ],
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.byId.mockResolvedValue(new File(["by id"], "x"));
  mocks.byHash.mockResolvedValue(new File(["by hash"], "ds_snap.parquet"));
});

describe("reading a report's stored files", () => {
  it("reads a data snapshot by the hash the report records, named and typed as a snapshot", async () => {
    const r = report();
    expect(await (await readDataSnapshot(r, r.dataSources[0]!))!.text()).toBe("by hash");
    expect(mocks.byHash).toHaveBeenCalledWith(r, "ds_snap", { sha256: RAW, name: "ds_snap.parquet", type: "application/vnd.apache.parquet" });
    expect(mocks.byId).not.toHaveBeenCalled();
  });

  it("export with data: snapshots by hash, everything else (a cached CSV, an image) by file id", async () => {
    const r = report();
    await readReportFile(r, "ds_snap");
    await readReportFile(r, "ds_plain");
    await readReportFile(r, "img_logo");
    expect(mocks.byHash.mock.calls.map((c) => c[1])).toEqual(["ds_snap"]);
    expect(mocks.byId.mock.calls.map((c) => c[1])).toEqual(["ds_plain", "img_logo"]);
  });
});
