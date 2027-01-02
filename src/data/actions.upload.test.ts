/** Adding a file again on a server: the upload is stubbed, so this covers only what the editor does with its answer. */
import { beforeEach, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { useDocumentStore } from "../document/store";
import { attachFile } from "./actions";
import { useWorkbookSheetPrompt } from "../ui/workbookSheetPrompt";
import { useDataStatus } from "./status";
import { UploadError, uploadFile } from "./uploadFile";
import { listWorkbookSheets } from "./xlsx";

const mockedServerConfig = vi.fn<() => { maxSnapshotMb: number | null } | null>(() => null);
vi.mock("../app/library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app/library")>();
  return {
    ...actual,
    flushAutosave: () => undefined,
    reportSession: { ...actual.reportSession, activeId: () => "r1" },
    serverConfig: () => mockedServerConfig(),
  };
});
vi.mock("./xlsx", async (importOriginal) => ({ ...(await importOriginal<typeof import("./xlsx")>()), listWorkbookSheets: vi.fn() }));
vi.mock("./uploadFile", async (importOriginal) => ({ ...(await importOriginal<typeof import("./uploadFile")>()), uploadFile: vi.fn() }));

const snapshot = (hash: string) => ({ hash: hash.repeat(64), rowCount: 3, createdAt: "2026-12-01T00:00:00.000Z" });
const source = () => useDocumentStore.getState().report.dataSources[0]!;

beforeEach(() => {
  const report = createEmptyReport("Test");
  const field = (id: string) => ({ id, name: id, sourceName: id, type: "text" as const, role: "dimension" as const });
  report.dataSources = [{ id: "ds", name: "Sales", kind: "csv", fileName: "sales.csv", rowCount: 2, snapshot: snapshot("a"), fields: [field("Region"), field("sales")] }];
  useDocumentStore.getState().loadReport(report);
  useDataStatus.setState({ sources: { ds: { state: "ready" } } });
});

it("keeps the saved fields, shows the new rows and names columns that differ, ignoring header case", async () => {
  vi.mocked(uploadFile).mockResolvedValue({ fields: [], columns: ["region", "extra"], snapshot: snapshot("b") });
  const { fields } = source();
  await attachFile(source(), new File(["x"], "new.csv"));
  expect(source()).toMatchObject({ rowCount: 3, snapshot: snapshot("b") });
  expect(source().fields).toBe(fields);
  expect(useDataStatus.getState().sources.ds).toMatchObject({ state: "ready", warning: expect.stringContaining("(new: extra; missing: sales)") });
});

it("keeps the data from before when the new file can't be read", async () => {
  vi.mocked(uploadFile).mockRejectedValue(new UploadError("This file could not be read."));
  await attachFile(source(), new File(["x"], "bad.csv"));
  expect(source().snapshot).toEqual(snapshot("a"));
  expect(useDataStatus.getState().sources.ds).toMatchObject({ state: "ready", error: "This file could not be read." });
});

it("refuses a file over the server's maxSnapshotMb limit before starting an upload", async () => {
  mockedServerConfig.mockReturnValue({ maxSnapshotMb: 0.00001 });
  const { uploadFile: realUploadFile } = await vi.importActual<typeof import("./uploadFile")>("./uploadFile");
  const onPhase = vi.fn();
  await expect(
    realUploadFile({ reportId: "r1", dataSourceId: "ds" }, new File(["a".repeat(200)], "big.csv"), { onPhase }),
  ).rejects.toThrow(/this server can read/);
  expect(onPhase).not.toHaveBeenCalled();
  mockedServerConfig.mockReturnValue(null);
});

it("replaces a workbook with one whose sheets have other names by asking which to read", async () => {
  useDocumentStore.getState().setDataSourceSnapshot("ds", snapshot("a"), { fileName: "sales.xlsx", workbookSheet: "January" });
  vi.mocked(listWorkbookSheets).mockResolvedValue(["February", "Notes"].map((name) => ({ name, hidden: false })));
  vi.mocked(uploadFile).mockClear().mockResolvedValue({ fields: [], columns: ["region", "sales"], snapshot: snapshot("b") });
  const replace = async (sheet: string | null) => {
    const replaced = attachFile(source(), new File(["x"], "feb.xlsx"), { replaces: true });
    await vi.waitFor(() => expect(useWorkbookSheetPrompt.getState().prompt).not.toBeNull());
    useWorkbookSheetPrompt.getState().prompt!.answer(sheet);
    await replaced;
  };
  await replace(null);
  expect(uploadFile).not.toHaveBeenCalled();
  await replace("February");
  expect(uploadFile).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ sheet: "February" }));
  expect(source()).toMatchObject({ fileName: "feb.xlsx", workbookSheet: "February", snapshot: snapshot("b") });
});
