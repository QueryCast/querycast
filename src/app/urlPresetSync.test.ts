import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { useDocumentStore } from "../document/store";
import type { DataWidget, Field, Report } from "../document/types";
import { filtersFromUrlPresets } from "../query/urlPresets";
import { useUiStore } from "../ui/store";
import { startUrlPresetSync } from "./urlPresetSync";

const fields: Field[] = [
  { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
  { id: "channel", sourceName: "Channel", name: "Channel", type: "text", role: "dimension" },
];

const control = (id: string, fieldId: string, urlName: string): DataWidget => ({
  id,
  type: "dropdown",
  dataSourceId: "ds1",
  layout: { x: 0, y: 0, w: 6, h: 2 },
  query: { dimensions: [{ fieldId }], metrics: [], filters: [], sort: [] },
  style: {},
  urlName,
});

function makeReport(widgets: DataWidget[]): Report {
  const report = createEmptyReport("Sync");
  report.dataSources = [{ id: "ds1", name: "Sales", kind: "csv", fileName: "sales.csv", fields }];
  report.pages[0]!.widgets = widgets;
  return report;
}

function fakeWindow(start: { pathname: string; search?: string; hash?: string }) {
  const location = { pathname: start.pathname, search: start.search ?? "", hash: start.hash ?? "" };
  const listeners = new Map<string, Array<() => void>>();
  const writes: string[] = [];
  const win = {
    location,
    history: {
      state: null,
      replaceState: (_state: unknown, _title: string, url: string) => {
        writes.push(url);
        const parsed = new URL(url, "http://app.test");
        location.pathname = parsed.pathname;
        location.search = parsed.search;
        location.hash = parsed.hash;
      },
    },
    addEventListener: (type: string, fn: () => void) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    removeEventListener: (type: string, fn: () => void) => listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn)),
  };
  vi.stubGlobal("window", win);
  return { location, writes, address: () => `${location.pathname}${location.search}${location.hash}` };
}

const setRegion = (report: Report, value: string) =>
  useUiStore.getState().replaceFilters(filtersFromUrlPresets(report, `?region=${encodeURIComponent(value)}`));

describe("startUrlPresetSync", () => {
  let stop: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    useUiStore.getState().replaceFilters({});
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("writes control values into the query, keeping the path, #view and unrelated params", () => {
    const report = makeReport([control("c1", "region", "region")]);
    useDocumentStore.getState().loadReport(report);
    const win = fakeWindow({ pathname: "/r/rep_1", search: "?utm_source=mail", hash: "#view" });
    stop = startUrlPresetSync();

    setRegion(report, "EMEA");
    vi.advanceTimersByTime(150);
    expect(win.address()).toBe("/r/rep_1?utm_source=mail&region=EMEA#view");
  });

  it("coalesces a burst of changes into one address change", () => {
    const report = makeReport([control("c1", "region", "region")]);
    useDocumentStore.getState().loadReport(report);
    const win = fakeWindow({ pathname: "/r/rep_1" });
    stop = startUrlPresetSync();
    const before = win.writes.length;

    setRegion(report, "APAC");
    vi.advanceTimersByTime(40);
    setRegion(report, "EMEA");
    vi.advanceTimersByTime(40);
    setRegion(report, "LATAM");
    vi.advanceTimersByTime(150);

    expect(win.writes.length - before).toBe(1);
    expect(win.address()).toBe("/r/rep_1?region=LATAM");
  });

  it("drops a renamed control's old key", () => {
    const report = makeReport([control("c1", "region", "region")]);
    useDocumentStore.getState().loadReport(report);
    const win = fakeWindow({ pathname: "/r/rep_1" });
    stop = startUrlPresetSync();
    setRegion(report, "EMEA");
    vi.advanceTimersByTime(150);
    expect(win.address()).toBe("/r/rep_1?region=EMEA");

    const renamed = makeReport([control("c1", "region", "area")]);
    useDocumentStore.getState().loadReport(renamed);
    vi.advanceTimersByTime(150);
    expect(win.location.search).not.toContain("region=");
    expect(win.location.search).toBe("?area=EMEA");
  });

  it("stops rewriting the address once stopped", () => {
    const report = makeReport([control("c1", "region", "region")]);
    useDocumentStore.getState().loadReport(report);
    const win = fakeWindow({ pathname: "/r/rep_1" });
    stop = startUrlPresetSync();
    stop();
    stop = undefined;
    const before = win.writes.length;

    setRegion(report, "EMEA");
    vi.advanceTimersByTime(500);
    expect(win.writes.length).toBe(before);
  });
});
