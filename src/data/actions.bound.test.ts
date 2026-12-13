import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import { useDocumentStore } from "../document/store";
import type { DataSource } from "../document/types";
import { canRebindSource, fetchBindingStatus, isBoundSource, useBoundSources } from "../app/sheetBindings";
import { useBigQueryBindings } from "../app/bigqueryBindings";
import { startInteractionSync } from "../ui/interaction";
import { useUiStore } from "../ui/store";
import {
  applyBoundUpdates,
  attachFile,
  changeBindingFreshness,
  changeSheetCredentials,
  changeSheetTab,
  reconnectBoundSheet,
  refreshSheet,
  updateBigQuerySourceSettings,
} from "./actions";
import { useLiveQueryStore } from "./liveQuery";
import { useDataStatus } from "./status";

const flushAutosaveMock = vi.fn();

// A report open on a server, with one bound private sheet: "Refresh now" goes to the server, never to Google.
vi.mock("../app/library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app/library")>();
  return {
    ...actual,
    libraryMode: () => "server",
    googleConnectOffered: () => true,
    googleConnectionDeps: () => ({ fetch: (url: string, init?: RequestInit) => fetch(url, init) }),
    flushAutosave: () => flushAutosaveMock(),
    reportSession: { ...actual.reportSession, activeId: () => "r1" },
  };
});
// The source's rows are loaded from its snapshot (attached below), without a real engine.
vi.mock("./duckdb", () => ({ getDb: async () => ({}), exec: async () => undefined, query: async () => ({ columns: ["region"], rows: [[2]] }) }));
vi.mock("./csv", async (importOriginal) => ({ ...(await importOriginal<typeof import("./csv")>()), attachCsv: async () => 2 }));

const HASH = "a".repeat(64);

function boundSheet(): DataSource {
  return {
    id: "ds_bound",
    name: "Sales",
    kind: "sheets",
    fileName: "Sales",
    rowCount: 2,
    sheet: { id: "file-1", published: false, private: true, gid: "7" },
    snapshot: { hash: HASH, rowCount: 2, createdAt: "2026-11-28T09:00:00.000Z" },
    fields: [{ id: "region", name: "Region", sourceName: "region", type: "text", role: "dimension" }],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
beforeEach(async () => {
  const report = createEmptyReport("Test");
  report.dataSources = [boundSheet()];
  useDocumentStore.getState().loadReport(report);
  useDataStatus.setState({ engine: "ready", sources: {}, versions: {} });
  // Opened from its data snapshot, as boot does: the rows on screen are snapshot HASH.
  await attachFile(useDocumentStore.getState().report.dataSources[0]!, new File(["PAR1"], "ds_bound.parquet", { type: "application/vnd.apache.parquet" }));
  expect(useDataStatus.getState().sources.ds_bound?.state).toBe("ready");
  useBoundSources.getState().reset({ ds_bound: { snapshot: null, refreshing: false, freshnessSeconds: 3600 } });
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Refresh now on a bound source", () => {
  it("asks the server once however often it is clicked, shows it running, then says the data is up to date", async () => {
    const reply = deferred<Response>();
    fetchMock.mockReturnValue(reply.promise);
    const clicks = [refreshSheet("ds_bound"), refreshSheet("ds_bound"), refreshSheet("ds_bound")];
    await Promise.resolve();
    expect(useDataStatus.getState().sources.ds_bound?.refreshingSheet).toBe(true);
    reply.resolve(answer(200, { outcome: "unchanged", snapshot: { hash: HASH, rowCount: 2, asOf: "2026-11-28T10:42:00.000Z" } }));
    expect(await Promise.all(clicks)).toEqual([{ ok: true, rowCount: 2 }, { ok: true, rowCount: 2 }, { ok: true, rowCount: 2 }]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/reports/r1/bindings/ds_bound/refresh");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("x-requested-with")).toBe("QueryCast");
    const status = useDataStatus.getState().sources.ds_bound!;
    expect(status.refreshingSheet).toBe(false);
    expect(status.refreshSheetResult).toEqual({ kind: "ok", message: "Already up to date" });
    // "Data as of" moves on to the time the server checked the sheet.
    expect(useDocumentStore.getState().report.dataSources[0]!.snapshot).toMatchObject({ hash: HASH, createdAt: "2026-11-28T10:42:00.000Z" });
  });

  it("a lasting failure shows on the source, and a later good Refresh now clears it (review round 1, bug 2)", async () => {
    fetchMock.mockResolvedValueOnce(answer(404, { error: "Can't read this tab any more. Pick it again.", code: "not_found", reason: "not_found" }));
    await refreshSheet("ds_bound");
    expect(useBoundSources.getState().bound.ds_bound!.failure).toEqual({ kind: "broken", reason: "not_found", failedAt: expect.any(String) });

    fetchMock.mockResolvedValueOnce(answer(200, { outcome: "unchanged", snapshot: { hash: HASH, rowCount: 2, asOf: "2026-11-28T10:42:00.000Z" } }));
    await refreshSheet("ds_bound");
    expect(useBoundSources.getState().bound.ds_bound!.failure).toBeUndefined();
  });

  it("shows the server's reason when it refuses", async () => {
    fetchMock.mockResolvedValue(answer(429, { error: "Refreshed less than a minute ago. Try again in 42 s.", code: "cooldown", retryAfterSeconds: 42 }));
    expect(await refreshSheet("ds_bound")).toEqual({ ok: false, error: "Refreshed less than a minute ago. Try again in 42 s." });
    expect(useDataStatus.getState().sources.ds_bound).toMatchObject({
      refreshingSheet: false,
      refreshSheetResult: { kind: "error", message: "Refreshed less than a minute ago. Try again in 42 s." },
    });
    expect(useDocumentStore.getState().report.dataSources[0]!.snapshot!.createdAt).toBe("2026-11-28T09:00:00.000Z");
  });

  it("is no longer marked refreshing once Refresh now has brought the new data", async () => {
    useBoundSources.getState().update("ds_bound", { refreshing: true });
    fetchMock.mockResolvedValue(answer(200, { outcome: "unchanged", snapshot: { hash: HASH, rowCount: 2, asOf: "2026-11-28T10:42:00.000Z" } }));
    await refreshSheet("ds_bound");
    expect(useBoundSources.getState().bound.ds_bound).toEqual({ freshnessSeconds: 3600, refreshing: false, canRebind: true, pendingUpdate: null });
  });
});

describe("data freshness of a bound source", () => {
  it("saves to the binding on the server, never in the report, and makes no undo step", async () => {
    const before = useDocumentStore.getState();
    fetchMock.mockResolvedValue(answer(200, { freshnessSeconds: 900 }));
    await changeBindingFreshness("ds_bound", 900);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/reports/r1/bindings/ds_bound");
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ freshnessSeconds: 900 });
    expect(new Headers(init?.headers).get("x-requested-with")).toBe("QueryCast");
    expect(useBoundSources.getState().bound.ds_bound!.freshnessSeconds).toBe(900);
    const after = useDocumentStore.getState();
    expect(after.report).toBe(before.report);
    expect(after.history).toBe(before.history);
    expect(after.canUndo).toBe(false);
  });

  it("manual only is null", async () => {
    fetchMock.mockResolvedValue(answer(200, { freshnessSeconds: null }));
    await changeBindingFreshness("ds_bound", null);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ freshnessSeconds: null });
    expect(useBoundSources.getState().bound.ds_bound!.freshnessSeconds).toBeNull();
  });

  it("throws the server's reason and keeps the setting when the change is refused", async () => {
    fetchMock.mockResolvedValue(answer(403, { error: "Forbidden" }));
    await expect(changeBindingFreshness("ds_bound", 86_400)).rejects.toThrow("Forbidden");
    expect(useBoundSources.getState().bound.ds_bound!.freshnessSeconds).toBe(3600);
  });
});

describe("fetchBindingStatus and applyBoundUpdates", () => {
  it("sends the share token header when present, and fails silently on errors", async () => {
    const H2 = "b".repeat(64);
    fetchMock.mockResolvedValueOnce(
      answer(200, { bindings: { ds_bound: { hash: H2, status: "idle", asOf: "2026-11-28T11:00:00.000Z" } } }),
    );
    const shared = await fetchBindingStatus(
      { fetch: fetchMock, shareToken: () => "tok-share" },
      "r1",
      { asView: true },
    );
    expect(shared).toEqual({ ds_bound: { hash: H2, status: "idle", asOf: "2026-11-28T11:00:00.000Z" } });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/reports/r1/bindings/status?view=1");
    expect(new Headers(init?.headers).get("x-querycast-share-token")).toBe("tok-share");

    // Non-200 and network errors return null without throwing (viewers never see errors).
    fetchMock.mockResolvedValueOnce(answer(500, { error: "boom" }));
    expect(await fetchBindingStatus({ fetch: fetchMock }, "r1")).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(await fetchBindingStatus({ fetch: fetchMock }, "r1")).toBeNull();
  });

  it("applyBoundUpdates keeps current page, control values, cross-filters and drill state intact", async () => {
    const stopSync = startInteractionSync();
    try {
      const page2 = createPage("Page 2");
      const report = createEmptyReport("Test");
      report.pages = [...report.pages, page2];
      report.dataSources = [boundSheet()];
      useDocumentStore.getState().loadReport(report);

      useUiStore.setState({
        mode: "view",
        activePageId: page2.id,
        filters: {
          ctrl_1: { dataSourceId: "ds_bound", sourceWidgetId: "ctrl_1", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] } },
          "cf:chart_1": { dataSourceId: "ds_bound", sourceWidgetId: "chart_1", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] } },
        },
        drill: { chart_1: ["EMEA"] },
      });

      // Same hash with a newer asOf exercises snapshot patching without invoking DuckDB in unit tests.
      const newAsOf = "2026-11-28T11:15:00.000Z";
      useBoundSources.getState().reset({ ds_bound: { snapshot: null, refreshing: false, freshnessSeconds: 3600 } });
      useBoundSources.getState().update("ds_bound", { pendingUpdate: { hash: HASH, asOf: newAsOf } });

      const result = await applyBoundUpdates();
      expect(result).toEqual({ updated: 1, asOf: newAsOf });
      expect(useBoundSources.getState().bound.ds_bound!.pendingUpdate).toBeNull();
      expect(useDocumentStore.getState().report.dataSources[0]!.snapshot!.createdAt).toBe(newAsOf);

      const ui = useUiStore.getState();
      expect(ui.activePageId).toBe(page2.id);
      expect(ui.filters.ctrl_1?.clause).toEqual({ kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] });
      expect(ui.filters["cf:chart_1"]?.clause).toEqual({ kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] });
      expect(ui.drill).toEqual({ chart_1: ["EMEA"] });
    } finally {
      stopSync();
    }
  });
});

describe("rebind guard and reconnect", () => {
  it("blocks changeSheetTab and changeSheetCredentials for a source bound to someone else's credential", async () => {
    useBoundSources.getState().reset({
      ds_bound: { snapshot: null, refreshing: false, freshnessSeconds: 3600, canRebind: false, owner: "ada@example.com" },
    });
    expect(canRebindSource("ds_bound")).toBe(false);
    const outcome = await changeSheetTab("ds_bound", { tab: { sheetId: 8, title: "Q2" } });
    expect(outcome).toEqual({
      ok: false,
      error: "Only the person whose Google account is connected to this source can change its sheet, tab or range.",
    });
    changeSheetCredentials("ds_bound", "viewer");
    expect(useDocumentStore.getState().report.dataSources[0]!.sheet!.dataCredentials).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("clearOwned drops only the user's own bindings while keeping co-editors' bindings", () => {
    useBoundSources.getState().reset({
      ds_mine: { snapshot: null, refreshing: false, freshnessSeconds: 3600 },
      ds_theirs: { snapshot: null, refreshing: false, freshnessSeconds: 3600, canRebind: false, owner: "ada@example.com" },
    });
    useBoundSources.getState().clearOwned();
    expect(isBoundSource("ds_mine")).toBe(false);
    expect(isBoundSource("ds_theirs")).toBe(true);
    expect(canRebindSource("ds_theirs")).toBe(false);
  });

  it("reconnectBoundSheet binds an unbound owner sheet and marks it bound", async () => {
    useBoundSources.getState().reset({});
    expect(isBoundSource("ds_bound")).toBe(false);
    fetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/google/picker-token") return answer(200, { accessToken: "ya29.tok", expiresIn: 3599 });
      if (url === "/api/reports/r1/bindings/ds_bound") {
        return answer(200, {
          snapshot: { hash: HASH, rowCount: 2, asOf: "2026-11-28T11:00:00.000Z" },
          refresh: { ok: true, outcome: "unchanged" },
        });
      }
      return answer(404, { error: "not found" });
    });
    expect(await reconnectBoundSheet("ds_bound")).toEqual({ ok: true, rowCount: 2 });
    expect(isBoundSource("ds_bound")).toBe(true);
    expect(canRebindSource("ds_bound")).toBe(true);
    expect(useDocumentStore.getState().report.dataSources[0]!.snapshot!.createdAt).toBe("2026-11-28T11:00:00.000Z");
  });
});

describe("a bind the server refuses (review round 1, bug 6)", () => {
  it("is kept on the source as a bind error to retry, not mistaken for a copy that needs Reconnect", async () => {
    useBoundSources.getState().reset({});
    useDocumentStore.getState().setSheetCredentials("ds_bound", "viewer");
    fetchMock.mockResolvedValue(answer(403, { error: "You don't have permission to do that" }));
    changeSheetCredentials("ds_bound", "owner");
    await vi.waitFor(() => expect(useDataStatus.getState().sources.ds_bound?.bindError).toBe("You don't have permission to do that"));
    expect(useDataStatus.getState().sources.ds_bound?.snapshotError).toBeUndefined();
    expect(isBoundSource("ds_bound")).toBe(false);
  });
});

describe("updateBigQuerySourceSettings", () => {
  it("invalidates live queries when maxBytesBilled changes or freshness switches to Live, and saves the doc only for billingProjectId", async () => {
    const report = createEmptyReport("BigQuery");
    report.dataSources = [
      {
        id: "ds_bq",
        name: "Orders",
        kind: "bigquery",
        fileName: "proj.ds.tbl",
        bigquery: { projectId: "proj", datasetId: "ds", tableId: "tbl" },
        fields: [{ id: "region", name: "Region", sourceName: "region", type: "text", role: "dimension" }],
      },
    ];
    useDocumentStore.getState().loadReport(report);
    useBigQueryBindings.getState().reset({});
    flushAutosaveMock.mockClear();

    const reply = (overrides: Record<string, unknown>) =>
      answer(200, {
        binding: {
          freshnessSeconds: 900,
          maxBytesBilled: 10_737_418_240,
          billingProjectId: null,
          location: "US",
          revision: 1,
          lastSyncedAt: "2026-12-01T00:00:00.000Z",
          canRebind: true,
          ...overrides,
        },
      });

    const epoch = () => useLiveQueryStore.getState().sourceEpochs.ds_bq ?? 0;
    const start = epoch();

    // Raising the byte cap invalidates live queries so charts showing a bytes-limit error refresh, without saving the doc.
    fetchMock.mockResolvedValueOnce(reply({ maxBytesBilled: null }));
    await updateBigQuerySourceSettings("ds_bq", { maxBytesBilled: null });
    expect(epoch()).toBe(start + 1);
    expect(flushAutosaveMock).not.toHaveBeenCalled();

    // Switching to Live (freshnessSeconds: 0) invalidates live queries without saving the doc.
    fetchMock.mockResolvedValueOnce(reply({ freshnessSeconds: 0 }));
    await updateBigQuerySourceSettings("ds_bq", { freshnessSeconds: 0 });
    expect(epoch()).toBe(start + 2);
    expect(flushAutosaveMock).not.toHaveBeenCalled();

    // Switching to a cached freshness interval does not invalidate live queries or save the doc.
    fetchMock.mockResolvedValueOnce(reply({ freshnessSeconds: 3600 }));
    await updateBigQuerySourceSettings("ds_bq", { freshnessSeconds: 3600 });
    expect(epoch()).toBe(start + 2);
    expect(flushAutosaveMock).not.toHaveBeenCalled();

    // Changing the billing project invalidates live queries, updates the report's ref, and flushes autosave.
    fetchMock.mockResolvedValueOnce(reply({ billingProjectId: "billing-proj" }));
    await updateBigQuerySourceSettings("ds_bq", { billingProjectId: "billing-proj" });
    expect(epoch()).toBe(start + 3);
    expect(useDocumentStore.getState().report.dataSources[0]!.bigquery?.billingProjectId).toBe("billing-proj");
    expect(flushAutosaveMock).toHaveBeenCalledTimes(1);
  });
});
