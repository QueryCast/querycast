import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { useDocumentStore } from "../document/store";
import type { DataSource } from "../document/types";
import { useBoundSources } from "../app/sheetBindings";
import { createFakeSheetsApi, type FakeSheetsApi } from "../test/fakeSheetsApi";
import { clearGoogleToken, DRIVE_FILE_SCOPE, type GoogleDriveDeps } from "./googleDrive";
import { useDataStatus } from "./status";

// A bound private sheet whose tab changes while the server binds it. The browser's fetch saw the tab with every column
// twice; by the time the server read it the header was fixed. The browser must end up with the server's rows, not keep the
// stale ones under the server's hash.

/**
 * A stand-in engine: the "raw table" of a source is the header of the file last attached to it (deduplicated like DuckDB's
 * CSV reader: a repeated `date` becomes `date_1`), and a "Parquet" file is just that header as text.
 */
const engine = vi.hoisted(() => {
  const raw = new Map<string, string[]>();
  const epochs = new Map<string, number>(); // bumped when a raw table is created, like csv.ts's rawEpoch
  const stored = new Map<string, File>(); // by hash: what this browser and the server have stored
  const typedExports: { rawHash: string; columns: string[] }[] = [];
  const header = (text: string): string[] => {
    const seen = new Map<string, number>();
    return (text.split("\n")[0] ?? "").split(",").map((name) => {
      const n = seen.get(name) ?? 0;
      seen.set(name, n + 1);
      return n === 0 ? name : `${name}_${n}`;
    });
  };
  const attached = new Map<string, string[]>(); // the header of the file each raw table was built from
  const rebuilds = new Map<string, number>();
  return { raw, epochs, attached, rebuilds, stored, typedExports, header };
});

const PARQUET = "application/vnd.apache.parquet";
const parquet = (columns: string[], id: string) => new File([`${columns.join(",")}\n1`], `${id}.parquet`, { type: PARQUET });
async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

vi.mock("../app/library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app/library")>();
  return {
    ...actual,
    libraryMode: () => "server",
    snapshotsEnabled: () => true,
    snapshotLimitMb: () => null,
    googleConnectOffered: () => true,
    googleConnectionDeps: () => ({ fetch: (url: string, init?: RequestInit) => fetch(url, init) }),
    flushAutosave: () => undefined,
    cacheFile: () => undefined,
    storeFile: async (_id: string, file: File) => {
      engine.stored.set(await sha256(new Uint8Array(await file.arrayBuffer())), file);
    },
    readCachedFile: async () => null,
    readFileWithHash: async (_report: unknown, _id: string, expected: { sha256: string }) => engine.stored.get(expected.sha256) ?? null,
    reportSession: { ...actual.reportSession, activeId: () => "r1", deleteFile: async () => undefined },
  };
});
vi.mock("./duckdb", () => ({
  getDb: async () => ({}),
  // Adding a column to, or dropping one from, a raw table.
  exec: async (sql: string) => {
    const alter = /^ALTER TABLE "raw_([^"]+)" (ADD|DROP) COLUMN (?:IF EXISTS )?"([^"]+)"/.exec(sql);
    if (!alter) return;
    const [, id, op, name] = alter as unknown as [string, string, string, string];
    const columns = engine.raw.get(id) ?? [];
    engine.raw.set(id, op === "ADD" ? [...columns, name] : columns.filter((c) => c !== name));
  },
  query: async (sql: string) => ({ columns: engine.raw.get(/"raw_([^"]+)"/.exec(sql)?.[1] ?? "") ?? [], rows: [[1]] }),
}));
vi.mock("./csv", () => ({
  rawEpoch: (id: string) => engine.epochs.get(id) ?? 0,
  // Like the real one: the raw table is the file's, and building the typed table fails when a saved field's column is missing.
  attachCsv: async (ds: { id: string; fields: { sourceName: string }[] }, file: File, onPhase: (phase: string) => void) => {
    const columns = engine.header(await file.text());
    engine.raw.set(ds.id, columns);
    engine.attached.set(ds.id, columns);
    engine.epochs.set(ds.id, (engine.epochs.get(ds.id) ?? 0) + 1);
    onPhase("building");
    const lower = new Set(columns.map((c) => c.toLowerCase()));
    if (ds.fields.some((f) => !lower.has(f.sourceName.toLowerCase()))) throw new Error("Binder Error: column not found");
    return 1;
  },
  attachTypedSnapshot: vi.fn(),
  loadCsv: vi.fn(),
  rebuildTypedTable: async (ds: { id: string; fields: { sourceName: string }[] }) => {
    const lower = new Set((engine.raw.get(ds.id) ?? []).map((c) => c.toLowerCase()));
    const absent = ds.fields.find((f) => !lower.has(f.sourceName.toLowerCase()));
    if (absent) throw new Error(`Binder Error: column "${absent.sourceName}" not found`);
    engine.rebuilds.set(ds.id, (engine.rebuilds.get(ds.id) ?? 0) + 1);
  },
  inferRawFields: async (id: string) =>
    (engine.raw.get(id) ?? []).map((c) => ({ id: c, name: c, sourceName: c, type: "text", role: "dimension" })),
  sampleRawColumn: async () => [],
  typedTableInfo: (id: string) => ({ columns: engine.raw.get(id) ?? [], enums: {} }),
  hasRawTable: (id: string) => engine.raw.has(id),
}));
// Like the real one: a source opened from its typed snapshot gets its raw table from the data snapshot the report records.
vi.mock("./rawTable", () => ({
  ensureRawTable: async (id: string) => {
    if (engine.raw.has(id)) return;
    const { useDocumentStore } = await import("../document/store");
    const hash = useDocumentStore.getState().report.dataSources.find((d) => d.id === id)?.snapshot?.hash;
    const file = hash ? engine.stored.get(hash) : undefined;
    if (!file) throw new Error("The stored data for this source could not be read back.");
    engine.raw.set(id, engine.header(await file.text()));
    engine.epochs.set(id, (engine.epochs.get(id) ?? 0) + 1);
  },
}));
vi.mock("./snapshotEngine", () => ({
  exportRawTableAsParquet: async (id: string) => new Uint8Array(await parquet(engine.raw.get(id) ?? [], id).arrayBuffer()),
  // Like writeTypedSnapshot: the raw header it stores is the one given, else the raw table's.
  exportTypedTableAsParquet: async (id: string, meta: { rawHash: string; columns?: string[] }) => {
    engine.typedExports.push({ rawHash: meta.rawHash, columns: [...(meta.columns ?? engine.raw.get(id) ?? [])] });
    return new Uint8Array([1, 2, 3]);
  },
}));

import { attachFile, changeSheetTab, refreshDataSourceFields, refreshSheet, startSchemaSync } from "./actions";

const FILE = "1PrivSales";
const DS = "ds_sales";
const CLEAN = ["date", "region"];

function boundSheet(): DataSource {
  return {
    id: DS,
    name: "sales-50k",
    kind: "sheets",
    fileName: "sales-50k",
    rowCount: 1,
    sheet: { id: FILE, published: false, private: true, gid: "0", tabName: "Old" },
    fields: CLEAN.map((c) => ({ id: c, name: c, sourceName: c, type: "text" as const, role: "dimension" as const })),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const source = () => useDocumentStore.getState().report.dataSources.find((d) => d.id === DS)!;
const sourceNames = () => source().fields.map((f) => f.sourceName);

let google: FakeSheetsApi;
let deps: GoogleDriveDeps;
let serverHash: string;
let bindReply: ReturnType<typeof deferred<Response>>;
let bindRequested: ReturnType<typeof deferred<void>>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  clearGoogleToken();
  engine.raw.clear();
  engine.stored.clear();
  engine.typedExports.length = 0;
  google = createFakeSheetsApi({
    [FILE]: {
      tabs: [
        { sheetId: 0, title: "Old", values: [CLEAN, ["2026-01-01", "EMEA"]] },
        // The copied tab, its header row by accident with every column twice.
        { sheetId: 9, title: "Copy", values: [[...CLEAN, ...CLEAN], ["2026-01-01", "EMEA", "2026-01-01", "EMEA"]] },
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
  // What the server stored when it read the tab: the fixed header.
  const clean = parquet(CLEAN, DS);
  serverHash = await sha256(new Uint8Array(await clean.arrayBuffer()));
  engine.stored.set(serverHash, clean);
  bindReply = deferred<Response>();
  bindRequested = deferred<void>();
  fetchMock = vi.fn(async (url: string) => {
    if (url === `/api/reports/r1/bindings/${DS}`) {
      bindRequested.resolve();
      return bindReply.promise;
    }
    return answer(404, { error: "not found" });
  });
  vi.stubGlobal("fetch", fetchMock);

  const report = createEmptyReport("Test");
  report.dataSources = [boundSheet()];
  startSchemaSync(); // as the app does: opening a report starts its sources afresh
  useDocumentStore.getState().loadReport(report);
  engine.raw.set(DS, CLEAN);
  useDataStatus.setState({ engine: "ready", sources: { [DS]: { state: "ready" } }, versions: {} });
  useBoundSources.getState().reset({ [DS]: { snapshot: null, refreshing: false, freshnessSeconds: 3600 } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a bound sheet whose tab changes while the server binds it", () => {
  it("ends with the server's rows, and Refresh fields then drops the duplicate columns", async () => {
    const changing = changeSheetTab(DS, { tab: { sheetId: 9, title: "Copy" } }, { google: deps });

    // The browser's fetch saw the double header: the banner shows, and Refresh fields adds the `_1` fields.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/reports/r1/bindings/${DS}`, expect.anything()));
    expect(useDataStatus.getState().sources[DS]?.warning).toMatch(/columns differ/);
    await refreshDataSourceFields(DS);
    expect(sourceNames()).toEqual(["date", "region", "date_1", "region_1"]);

    // Meanwhile the author fixed the header in Google Sheets, so the server's bind read the clean tab.
    bindReply.resolve(answer(200, { snapshot: { hash: serverHash, rowCount: 1, asOf: "2026-11-29T02:02:41.000Z" }, refresh: { ok: true, outcome: "updated" } }));
    expect(await changing).toEqual({ ok: true, rowCount: 1 });

    expect(source().snapshot?.hash).toBe(serverHash);
    expect(engine.attached.get(DS)).toEqual(CLEAN);
    // The `_1` fields stay queryable, as NULL columns the file does not have, until the fields are refreshed.
    expect(engine.raw.get(DS)).toEqual([...CLEAN, "date_1", "region_1"]);
    // Its typed snapshot stores the file's header, without those NULL columns, so reopening it still says the columns differ.
    await vi.waitFor(() => expect(engine.typedExports.find((t) => t.rawHash === serverHash)?.columns).toEqual(CLEAN));

    vi.useFakeTimers();
    expect(await refreshDataSourceFields(DS)).toEqual({ ok: true, changed: 2 });
    expect(sourceNames()).toEqual(CLEAN);
    expect(useDataStatus.getState().sources[DS]?.warning).toBeUndefined();

    // Every typed snapshot names as its raw hash the data it was built from.
    await vi.advanceTimersByTimeAsync(300); // Refresh fields' own rebuild (debounced 250 ms) runs first
    expect(engine.typedExports.some((t) => t.rawHash === serverHash)).toBe(true);
    for (const t of engine.typedExports) {
      const stored = engine.stored.get(t.rawHash);
      expect(stored && engine.header(await stored.text())).toEqual(t.columns);
    }

    // Undo brings the `_1` fields back onto their NULL columns, and the notice with them; Redo clears both again.
    const builds = engine.rebuilds.get(DS) ?? 0;
    useDocumentStore.getState().undo();
    expect(sourceNames()).toEqual(["date", "region", "date_1", "region_1"]);
    await vi.advanceTimersByTimeAsync(300);
    expect(engine.rebuilds.get(DS)).toBe(builds + 1);
    expect(useDataStatus.getState().sources[DS]).toMatchObject({ state: "ready", error: undefined });
    expect(useDataStatus.getState().sources[DS]?.warning).toMatch(/missing: date_1, region_1/);
    useDocumentStore.getState().redo();
    await vi.advanceTimersByTimeAsync(300);
    expect(engine.rebuilds.get(DS)).toBe(builds + 2);
    expect(useDataStatus.getState().sources[DS]).toMatchObject({ state: "ready", error: undefined, warning: undefined });
    expect(sourceNames()).toEqual(CLEAN);
  });

  it("reopened from its typed snapshot, Refresh fields then Undo keeps the `_1` fields queryable", async () => {
    vi.useFakeTimers();
    const changing = changeSheetTab(DS, { tab: { sheetId: 9, title: "Copy" } }, { google: deps });
    await bindRequested.promise;
    await refreshDataSourceFields(DS);
    bindReply.resolve(answer(200, { snapshot: { hash: serverHash, rowCount: 1, asOf: "2026-11-29T02:02:41.000Z" }, refresh: { ok: true, outcome: "updated" } }));
    await changing;
    expect(sourceNames()).toEqual(["date", "region", "date_1", "region_1"]);
    await vi.advanceTimersByTimeAsync(300);
    // The typed snapshot export holds the queue on a real SHA-256 that fake timers don't drive; later rebuilds wait behind it.
    await vi.waitFor(() => expect(engine.typedExports.some((t) => t.rawHash === serverHash)).toBe(true));

    // Reopened: the typed table comes from the typed snapshot, so there is no raw table until something needs it.
    engine.raw.delete(DS);
    expect(await refreshDataSourceFields(DS)).toEqual({ ok: true, changed: 2 });
    expect(engine.raw.get(DS)).toEqual(CLEAN);
    await vi.advanceTimersByTimeAsync(300);
    const builds = engine.rebuilds.get(DS) ?? 0;
    useDocumentStore.getState().undo();
    await vi.advanceTimersByTimeAsync(300);
    expect(engine.rebuilds.get(DS)).toBe(builds + 1);
    expect(useDataStatus.getState().sources[DS]).toMatchObject({ state: "ready", error: undefined });
    expect(useDataStatus.getState().sources[DS]?.warning).toMatch(/missing: date_1, region_1/);
  });

  it("an Undo inside the rebuild's debounce brings the notice back too", async () => {
    vi.useFakeTimers();
    await attachFile(source(), new File(["date,region,channel\n1,EMEA,web\n"], "sheet.csv", { type: "text/csv" }));
    await vi.advanceTimersByTimeAsync(300);
    expect(await refreshDataSourceFields(DS)).toEqual({ ok: true, changed: 1 });
    expect(useDataStatus.getState().sources[DS]?.warning).toBeUndefined();
    useDocumentStore.getState().undo(); // before the 250 ms rebuild: the signature is the one already built
    await vi.advanceTimersByTimeAsync(300);
    expect(useDataStatus.getState().sources[DS]?.warning).toMatch(/new: channel/);
  });
});

describe("recovering a source whose rows are not its recorded snapshot", () => {
  // The state the bug left behind: the report records the server's clean snapshot, the rows on screen are the double header.
  async function staleRows() {
    await attachFile(source(), new File(["date,region,date,region\n1,EMEA,1,EMEA\n"], "sheet.csv", { type: "text/csv" }));
    await vi.waitFor(() => expect(useDataStatus.getState().sources[DS]?.snapshotting).toBe(false));
    useDocumentStore.getState().replaceFields(
      DS,
      ["date", "region", "date_1", "region_1"].map((c) => ({ id: c, name: c, sourceName: c, type: "text" as const, role: "dimension" as const })),
    );
    useDocumentStore.getState().setDataSourceSnapshot(DS, { hash: serverHash, rowCount: 1, createdAt: "2026-11-29T02:02:41.000Z" });
    expect(engine.raw.get(DS)).toEqual(["date", "region", "date_1", "region_1"]);
  }

  it("Refresh fields on a bound source reads its recorded snapshot again first", async () => {
    await staleRows();
    expect(await refreshDataSourceFields(DS)).toEqual({ ok: true, changed: 2, data: "reloaded" });
    expect(engine.attached.get(DS)).toEqual(CLEAN);
    expect(sourceNames()).toEqual(CLEAN);
    expect(useDataStatus.getState().sources[DS]).toMatchObject({ state: "ready", refreshingFields: false, warning: undefined });
  });

  it("Refresh now reloads even when the server's hash is the one the report records", async () => {
    await staleRows();
    fetchMock.mockImplementation(async (url: string) =>
      url === `/api/reports/r1/bindings/${DS}/refresh`
        ? answer(200, { outcome: "unchanged", snapshot: { hash: serverHash, rowCount: 1, asOf: "2026-11-29T02:10:00.000Z" } })
        : answer(404, { error: "not found" }),
    );
    expect(await refreshSheet(DS)).toEqual({ ok: true, rowCount: 1 });
    expect(engine.attached.get(DS)).toEqual(CLEAN);
    expect(await refreshDataSourceFields(DS)).toEqual({ ok: true, changed: 2 });
    expect(sourceNames()).toEqual(CLEAN);
  });

  it("Refresh fields on an unbound sheet fetches it first", async () => {
    useBoundSources.getState().reset({});
    const report = createEmptyReport("Test");
    report.dataSources = [{ ...boundSheet(), sheet: { id: "2PACX-pub", published: true } }];
    useDocumentStore.getState().loadReport(report);
    fetchMock.mockImplementation(async () => new Response("date,region,channel\n2026-01-01,EMEA,web\n", { status: 200, headers: { "content-type": "text/csv" } }));
    expect(await refreshDataSourceFields(DS)).toEqual({ ok: true, changed: 1, data: "fetched" });
    expect(sourceNames()).toEqual([...CLEAN, "channel"]);
    expect(useDataStatus.getState().sources[DS]?.warning).toBeUndefined();

    // Google unreachable: the fields come from the copy loaded, and the result says so.
    fetchMock.mockImplementation(async () => {
      throw new Error("offline");
    });
    expect(await refreshDataSourceFields(DS)).toEqual({ ok: true, changed: 0, data: "last-copy" });
  });
});

describe("the columns-differ banner", () => {
  const attachCsvText = (text: string) => attachFile(source(), new File([text], "sheet.csv", { type: "text/csv" }));

  it("names the new and missing columns, and Refresh fields clears it", async () => {
    await attachCsvText("date,date,channel\n1,1,web\n");
    expect(useDataStatus.getState().sources[DS]?.warning).toBe(
      "The file's columns differ from the saved fields (new: date_1, channel; missing: region). Matching columns were attached by name.",
    );
    await refreshDataSourceFields(DS);
    expect(sourceNames()).toEqual(["date", "date_1", "channel"]);
    expect(useDataStatus.getState().sources[DS]?.warning).toBeUndefined();
  });

  it("is not shown when only the header's case differs", async () => {
    await attachCsvText("Date,REGION\n1,EMEA\n");
    expect(useDataStatus.getState().sources[DS]).toMatchObject({ state: "ready", warning: undefined });
  });
});
