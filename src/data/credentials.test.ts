import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDocumentStore } from "../document/store";
import { defaultTheme } from "../document/themes";
import { useDataStatus } from "./status";

const mocks = vi.hoisted(() => ({ store: vi.fn(), remove: vi.fn(), fetch: vi.fn(), export: vi.fn() }));
vi.mock("../app/library", () => ({
  cacheFile: vi.fn(), flushAutosave: vi.fn(), libraryMode: () => "server", snapshotsEnabled: () => true,
  snapshotLimitMb: () => null, storeFile: mocks.store, reportSession: { deleteFile: mocks.remove },
}));
vi.mock("./snapshotEngine", () => ({ exportRawTableAsParquet: mocks.export }));
vi.mock("./googleDrive", async (importOriginal) => ({
  ...await importOriginal<typeof import("./googleDrive")>(), fetchPrivateSheetWithAuth: mocks.fetch,
}));
import { changeSheetCredentials } from "./actions";

describe("changing private sheet credentials", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.remove.mockResolvedValue(undefined);
    mocks.fetch.mockRejectedValue(new Error("offline"));
    mocks.store.mockResolvedValue(undefined);
    mocks.export.mockResolvedValue(new Uint8Array([1, 2, 3]));
    useDocumentStore.getState().loadReport({ version: 3, id: "report", name: "Report", theme: defaultTheme, pages: [], dataSources: [{
      id: "sheet", name: "Sheet", kind: "sheets", fileName: "Sheet", fields: [], rowCount: 1,
      sheet: { id: "123", published: false, private: true },
      snapshot: { hash: "a".repeat(64), rowCount: 1, createdAt: "2026-01-01T00:00:00.000Z" },
    }] });
    useDataStatus.getState().setSource("sheet", { state: "ready" });
  });
  it("drops the snapshot and fetches live after selecting Viewer's", async () => {
    changeSheetCredentials("sheet", "viewer");
    expect(useDocumentStore.getState().report.dataSources[0]?.snapshot).toBeUndefined();
    expect(mocks.remove).toHaveBeenCalledWith("sheet");
    expect(mocks.remove).toHaveBeenCalledWith("sheet.typed"); // the typed snapshot derived from the owner's data goes too
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
  });
  it("snapshots the loaded data after selecting Owner's", async () => {
    useDocumentStore.getState().setSheetCredentials("sheet", "viewer");
    changeSheetCredentials("sheet", "owner");
    await vi.waitFor(() => expect(useDocumentStore.getState().report.dataSources[0]?.snapshot?.hash).toBeTruthy());
    expect(mocks.store).toHaveBeenCalledOnce();
  });
});
