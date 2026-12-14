import { afterEach, describe, expect, it, vi } from "vitest";
import { clearLiveQueryCache, runLiveQuery, setLiveQueryReportIdResolver, setLiveQueryTransport } from "../data/liveQuery";
import { withSource } from "../data/sourceRequest";
import { createEmptyReport } from "../document/factory";
import type { DataSource, DataWidget } from "../document/types";
import { takeEarlyFetch } from "../persistence/earlyFetch";
import type { StoredReport } from "../persistence/repositories";
import { resolveCalendar, todayIso } from "../query/calendar";
import { filtersFromDefaults } from "../query/interaction";
import { projectWidgetForQuery, scopeWidgetInteraction } from "../query/liveProtocol";
import {
  isEmbedRoute,
  loadInitialReport,
  parseReportRouteId,
  parseShareRouteToken,
  prefetchInitialQueries,
  reportHasECharts,
  resolveBootReport,
} from "./earlyStart";

function storedOf(id = "rep_1", name = "Sales"): StoredReport {
  const report = { ...createEmptyReport(name), id };
  return { id, name, rev: 1, createdAt: "2026-11-25T00:00:00Z", updatedAt: "2026-11-25T00:00:00Z", report };
}

describe("parseReportRouteId", () => {
  it("recognizes /r/:id with optional trailing slash and decodes percent-encoding", () => {
    expect(parseReportRouteId("/r/abc-123")).toBe("abc-123");
    expect(parseReportRouteId("/r/abc-123/")).toBe("abc-123");
    expect(parseReportRouteId("/r/my%20report")).toBe("my report");
  });

  it("rejects non-report routes and malformed percent-encoding", () => {
    for (const p of ["/", "/signin", "/r", "/r/", "/r/a/b", "/api/reports/1", "/r/%E0%A4%A"]) {
      expect(parseReportRouteId(p)).toBeNull();
    }
  });
});

describe("parseShareRouteToken / isEmbedRoute", () => {
  it("recognizes /s/:token and its embed page /e/:token, with optional trailing slash", () => {
    expect(parseShareRouteToken("/s/abc_123-XYZ")).toBe("abc_123-XYZ");
    expect(parseShareRouteToken("/s/abc_123-XYZ/")).toBe("abc_123-XYZ");
    expect(isEmbedRoute("/s/abc_123-XYZ")).toBe(false);
    expect(parseShareRouteToken("/e/abc_123-XYZ")).toBe("abc_123-XYZ");
    expect(isEmbedRoute("/e/abc_123-XYZ/")).toBe(true);
  });

  it("rejects non-share routes and malformed percent-encoding", () => {
    for (const p of ["/", "/r/123", "/s", "/s/", "/s/a/b", "/s/%E0%A4%A", "/e/", "/e/a/b", "/x/abc"]) {
      expect(parseShareRouteToken(p)).toBeNull();
      expect(isEmbedRoute(p)).toBe(false);
    }
  });
});

describe("loadInitialReport + resolveBootReport (single fetch & offline recovery)", () => {
  it("fetches the report once across route resolution and boot", async () => {
    const stored = storedOf("rep_1");
    const getReport = vi.fn().mockResolvedValue(stored);
    const recoverOffline = vi.fn().mockResolvedValue(null);
    const migrateImages = vi.fn(async (s: StoredReport) => s);
    const recover = vi.fn().mockResolvedValue(null);

    const preloaded = await loadInitialReport("rep_1", { getReport, recoverOffline });
    expect(preloaded).toEqual({ stored, offline: false });
    expect(getReport).toHaveBeenCalledTimes(1);

    const resolved = await resolveBootReport("rep_1", preloaded!, {
      getReport,
      migrateImages,
      recover,
      recoverOffline,
    });
    expect(getReport).toHaveBeenCalledTimes(1);
    expect(migrateImages).toHaveBeenCalledWith(stored);
    expect(recover).toHaveBeenCalledWith(stored);
    expect(resolved).toEqual({ stored, hasUnsaved: false, error: null });
  });

  it("preserves buffered-edit recovery on top of a preloaded server report", async () => {
    const stored = storedOf("rep_1", "Server");
    const buffered = storedOf("rep_1", "Local unsaved");
    const getReport = vi.fn().mockResolvedValue(stored);
    const recover = vi.fn().mockResolvedValue(buffered);

    const preloaded = await loadInitialReport("rep_1", { getReport, recoverOffline: vi.fn().mockResolvedValue(null) });
    const resolved = await resolveBootReport("rep_1", preloaded!, {
      getReport,
      migrateImages: async (s) => s,
      recover,
      recoverOffline: vi.fn().mockResolvedValue(null),
    });
    expect(getReport).toHaveBeenCalledTimes(1);
    expect(resolved).toEqual({ stored: buffered, hasUnsaved: true, error: null });
  });

  it("preserves offline recovery without re-fetching or migrating when server is unreachable", async () => {
    const offlineCopy = storedOf("rep_1", "Offline copy");
    const getReport = vi.fn().mockRejectedValue(new Error("Failed to fetch"));
    const recoverOffline = vi.fn().mockResolvedValue(offlineCopy);
    const migrateImages = vi.fn(async (s: StoredReport) => s);
    const recover = vi.fn().mockResolvedValue(null);

    const preloaded = await loadInitialReport("rep_1", { getReport, recoverOffline });
    expect(preloaded).toEqual({ stored: offlineCopy, offline: true });
    expect(getReport).toHaveBeenCalledTimes(1);
    expect(recoverOffline).toHaveBeenCalledTimes(1);

    const resolved = await resolveBootReport("rep_1", preloaded!, {
      getReport,
      migrateImages,
      recover,
      recoverOffline,
    });
    expect(getReport).toHaveBeenCalledTimes(1);
    expect(recoverOffline).toHaveBeenCalledTimes(1);
    expect(migrateImages).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    expect(resolved).toEqual({ stored: offlineCopy, hasUnsaved: true, error: null });
  });

  it("returns null when the report does not exist and rethrows when offline with no buffered copy", async () => {
    expect(
      await loadInitialReport("missing", {
        getReport: vi.fn().mockResolvedValue(null),
        recoverOffline: vi.fn().mockResolvedValue(null),
      }),
    ).toBeNull();

    await expect(
      loadInitialReport("rep_1", {
        getReport: vi.fn().mockRejectedValue(new Error("network down")),
        recoverOffline: vi.fn().mockResolvedValue(null),
      }),
    ).rejects.toThrow("network down");
  });

  it("falls back to fetching directly when bootApp is called without preloaded data", async () => {
    const stored = storedOf("rep_2");
    const getReport = vi.fn().mockResolvedValue(stored);
    const resolved = await resolveBootReport("rep_2", undefined, {
      getReport,
      migrateImages: async (s) => s,
      recover: vi.fn().mockResolvedValue(null),
      recoverOffline: vi.fn().mockResolvedValue(null),
    });
    expect(getReport).toHaveBeenCalledTimes(1);
    expect(resolved).toEqual({ stored, hasUnsaved: false, error: null });
  });
});

describe("reportHasECharts", () => {
  it("returns true when a report contains bar, line, or pie charts and false otherwise", () => {
    const empty = createEmptyReport("Empty");
    expect(reportHasECharts(empty)).toBe(false);

    const scorecardOnly = createEmptyReport("Scorecards");
    scorecardOnly.pages[0]!.widgets.push({
      id: "w1",
      type: "scorecard",
      dataSourceId: "ds1",
      layout: { x: 0, y: 0, w: 6, h: 4 },
      query: { dimensions: [], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
      style: {},
    });
    expect(reportHasECharts(scorecardOnly)).toBe(false);

    const withBar = createEmptyReport("With bar");
    withBar.pages[0]!.widgets.push({
      id: "w2",
      type: "bar",
      dataSourceId: "ds1",
      layout: { x: 0, y: 0, w: 12, h: 8 },
      query: { dimensions: [], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
      style: {},
    });
    expect(reportHasECharts(withBar)).toBe(true);
  });
});

describe("takeEarlyFetch & prefetchInitialQueries", () => {
  afterEach(() => {
    clearLiveQueryCache();
    setLiveQueryTransport(null);
    setLiveQueryReportIdResolver(null);
    delete (globalThis as Record<string, unknown>).__qcEarlyFetch;
  });

  it("consumes an early fetch at most once so retries always issue fresh requests", () => {
    const map = new Map<string, Promise<Response>>();
    const pending = Promise.resolve(new Response("{}"));
    map.set("config", pending);
    (globalThis as Record<string, unknown>).__qcEarlyFetch = map;

    expect(takeEarlyFetch("config")).toBe(pending);
    expect(takeEarlyFetch("config")).toBeNull();
    expect(takeEarlyFetch("missing")).toBeNull();
  });

  it("prefetches page-one live charts with their default filters, under the cache key WidgetContent asks for", async () => {
    const ds: DataSource = {
      id: "ds_bq",
      name: "Events",
      kind: "bigquery",
      fileName: "p.d.t",
      fields: [
        { id: "event_ts", sourceName: "event_ts", name: "Date", type: "date", role: "dimension", nativeType: "DATE" },
        { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension", nativeType: "STRING" },
        { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", nativeType: "FLOAT64" },
      ],
      bigquery: { projectId: "p", datasetId: "d", tableId: "t" },
    };
    const bar: DataWidget = {
      id: "w_bar",
      type: "bar",
      dataSourceId: "ds_bq",
      layout: { x: 0, y: 0, w: 12, h: 6 },
      query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
      style: {},
    };
    const report = { ...createEmptyReport("Sales"), id: "rep_1", dataSources: [ds] };
    const region: DataWidget = {
      ...bar,
      id: "w_region",
      type: "dropdown",
      query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
      defaultFilter: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] },
    };
    report.pages[0]!.widgets.push(bar, region);

    const start = vi.fn(async () => ({
      status: "ready" as const,
      results: { main: { columns: ["d0", "m0"], rows: [["APAC", 42]] } },
      cached: false,
    }));
    setLiveQueryTransport({ start, poll: vi.fn() });
    setLiveQueryReportIdResolver(() => "rep_1");

    prefetchInitialQueries(report, "rep_1", { shareViewOnly: false, versionPreview: null });
    const calendar = resolveCalendar({ calendar: report.calendar });
    const widgetReq = withSource(
      ds,
      { shareViewOnly: false, versionPreview: null, parameters: {} },
      {
        kind: "widget" as const,
        widgetId: bar.id,
        widget: projectWidgetForQuery(bar),
        calendar,
        interaction: scopeWidgetInteraction(bar, { filters: filtersFromDefaults(report), drill: {}, tablePage: 0 }),
        today: todayIso(undefined, calendar.timeZone),
      },
    );
    const res = await runLiveQuery(widgetReq, { reportId: "rep_1" });
    expect(res.results.main?.rows).toEqual([["APAC", 42]]);
    expect(start).toHaveBeenCalledTimes(1);
  });
});
