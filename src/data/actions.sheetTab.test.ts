import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { useDocumentStore } from "../document/store";
import type { DataSource } from "../document/types";
import { createFakeSheetsApi, type FakeSheetsApi } from "../test/fakeSheetsApi";
import { changeSheetTab } from "./actions";
import { clearGoogleToken, DRIVE_FILE_SCOPE, type GoogleDriveDeps } from "./googleDrive";
import { useDataStatus } from "./status";

const FILE = "1PrivTabs";

function privateSource(): DataSource {
  return {
    id: "ds_priv",
    name: "Pipeline",
    kind: "sheets",
    fileName: "Pipeline",
    rowCount: 1,
    sheet: { id: FILE, published: false, private: true, gid: "0", tabName: "Notes" },
    fields: [{ id: "note", name: "Note", sourceName: "note", type: "text", role: "dimension" }],
  };
}

let google: FakeSheetsApi;
let deps: GoogleDriveDeps;
let attached: string[];
const attach = vi.fn(async (_ds: DataSource, file: File) => {
  attached.push(await file.text());
});
const sheet = () => useDocumentStore.getState().report.dataSources[0]!.sheet;

beforeEach(() => {
  clearGoogleToken();
  attached = [];
  attach.mockClear();
  google = createFakeSheetsApi({
    [FILE]: {
      tabs: [
        { sheetId: 0, title: "Notes", values: [["note"], ["hi"]] },
        { sheetId: 512, title: "Sales", values: [["Q4 sales"], ["region", "rev"], ["EMEA", "10"], ["APAC", "20"]] },
      ],
    },
  });
  deps = {
    config: { clientId: "123456789012-x.apps.googleusercontent.com", apiKey: "key" },
    loadGis: async () => ({
      initTokenClient: (cfg) => ({ requestAccessToken: () => cfg.callback({ access_token: "tok", expires_in: 3600, scope: DRIVE_FILE_SCOPE }) }),
    }),
    fetchImpl: google.fetch,
  };
  const report = createEmptyReport("Test");
  report.dataSources = [privateSource()];
  useDocumentStore.getState().loadReport(report);
  useDataStatus.setState({ engine: "ready", sources: { ds_priv: { state: "ready" } }, versions: {} });
});

describe("changeSheetTab", () => {
  it("reloads the source from the chosen tab and range, and keeps the choice without adding an undo step", async () => {
    const outcome = await changeSheetTab("ds_priv", { tab: { sheetId: 512, title: "Sales" }, range: "a2:b" }, { google: deps, attach });

    expect(outcome).toEqual({ ok: true, rowCount: 1 });
    expect(attached).toEqual(["region,rev\nEMEA,10\nAPAC,20\n"]);
    expect(sheet()).toEqual({ id: FILE, published: false, private: true, gid: "512", tabName: "Sales", range: "A2:B" });
    expect(useDocumentStore.getState().history.past).toHaveLength(0);
  });

  it("clearing the range reads the whole tab", async () => {
    useDocumentStore.getState().setSheetTab("ds_priv", { gid: "512", tabName: "Sales", range: "A2:B" });
    await changeSheetTab("ds_priv", { tab: { sheetId: 512, title: "Sales" }, range: " " }, { google: deps, attach });
    expect(sheet()).toEqual({ id: FILE, published: false, private: true, gid: "512", tabName: "Sales" });
    expect(attached[0]).toBe("Q4 sales,column1\nregion,rev\nEMEA,10\nAPAC,20\n");
  });

  it("a tab that no longer exists leaves the source on its current tab and says why", async () => {
    google.files[FILE]!.tabs.splice(1, 1);
    const outcome = await changeSheetTab("ds_priv", { tab: { sheetId: 512, title: "Sales" } }, { google: deps, attach });

    expect(outcome).toEqual({
      ok: false,
      error: "Google could not find that tab or range. Check the link points at an existing tab and a valid range.",
    });
    expect(attach).not.toHaveBeenCalled();
    expect(sheet()).toMatchObject({ gid: "0", tabName: "Notes" });
    expect(useDataStatus.getState().sources.ds_priv?.state).toBe("ready");
  });

  it("refuses a range that names its tab without fetching", async () => {
    const outcome = await changeSheetTab("ds_priv", { tab: { sheetId: 512, title: "Sales" }, range: "Sales!A1:B2" }, { google: deps, attach });
    expect(outcome?.ok).toBe(false);
    expect(google.calls).toHaveLength(0);
    expect(sheet()).toMatchObject({ gid: "0" });
  });
});
