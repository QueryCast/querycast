import { describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import type { StoredReport } from "../persistence/repositories";
import {
  isReportRoute,
  isShareRoute,
  kickOffEarlyBoot,
  loadInitialReport,
  parseReportRouteId,
  parseShareRouteToken,
  reportHasECharts,
  resolveBootReport,
} from "./earlyStart";

function storedOf(id = "rep_1", name = "Sales"): StoredReport {
  const report = { ...createEmptyReport(name), id };
  return { id, name, rev: 1, createdAt: "2026-11-25T00:00:00Z", updatedAt: "2026-11-25T00:00:00Z", report };
}

describe("parseReportRouteId / isReportRoute", () => {
  it("recognizes /r/:id with optional trailing slash and decodes percent-encoding", () => {
    expect(parseReportRouteId("/r/abc-123")).toBe("abc-123");
    expect(parseReportRouteId("/r/abc-123/")).toBe("abc-123");
    expect(parseReportRouteId("/r/my%20report")).toBe("my report");
    expect(isReportRoute("/r/abc-123")).toBe(true);
  });

  it("rejects non-report routes and malformed percent-encoding", () => {
    for (const p of ["/", "/signin", "/r", "/r/", "/r/a/b", "/api/reports/1", "/r/%E0%A4%A"]) {
      expect(parseReportRouteId(p)).toBeNull();
      expect(isReportRoute(p)).toBe(false);
    }
  });
});

describe("parseShareRouteToken / isShareRoute", () => {
  it("recognizes /s/:token with optional trailing slash", () => {
    expect(parseShareRouteToken("/s/abc_123-XYZ")).toBe("abc_123-XYZ");
    expect(parseShareRouteToken("/s/abc_123-XYZ/")).toBe("abc_123-XYZ");
    expect(isShareRoute("/s/abc_123-XYZ")).toBe(true);
  });

  it("rejects non-share routes and malformed percent-encoding", () => {
    for (const p of ["/", "/r/123", "/s", "/s/", "/s/a/b", "/s/%E0%A4%A"]) {
      expect(parseShareRouteToken(p)).toBeNull();
      expect(isShareRoute(p)).toBe(false);
    }
  });
});

describe("kickOffEarlyBoot", () => {
  it("starts both library init and DuckDB engine on a report route", () => {
    const prepareLibrary = vi.fn().mockResolvedValue("server");
    const startEngine = vi.fn().mockResolvedValue(undefined);
    kickOffEarlyBoot({ pathname: "/r/rep-1", prepareLibrary, startEngine });
    expect(prepareLibrary).toHaveBeenCalledTimes(1);
    expect(startEngine).toHaveBeenCalledTimes(1);
  });

  it("starts library init but does not boot DuckDB on a view link, whose queries run on the server, or the library", () => {
    const prepareLibrary = vi.fn().mockResolvedValue("server");
    const startEngine = vi.fn().mockResolvedValue(undefined);
    kickOffEarlyBoot({ pathname: "/s/tok-1", prepareLibrary, startEngine });
    kickOffEarlyBoot({ pathname: "/", prepareLibrary, startEngine });
    expect(prepareLibrary).toHaveBeenCalledTimes(2);
    expect(startEngine).not.toHaveBeenCalled();
  });

  it("swallows early-start rejections so sign-in redirects and error screens are unaffected", async () => {
    const prepareLibrary = vi.fn().mockRejectedValue(new Error("offline"));
    const startEngine = vi.fn().mockRejectedValue(new Error("unauthorized"));
    kickOffEarlyBoot({ pathname: "/r/rep-1", prepareLibrary, startEngine });
    await Promise.resolve();
    expect(prepareLibrary).toHaveBeenCalledTimes(1);
    expect(startEngine).toHaveBeenCalledTimes(1);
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
