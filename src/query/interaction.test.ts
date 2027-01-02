import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import type { ActiveFilter, DataWidget } from "../document/types";
import { addDays, DATE_PRESETS, matchPreset, presetRange, toIsoDate } from "./calendar";
import { crossFilterKey } from "./effectiveSpec";
import { canCrossFilter, clickAction, crossFilterEnabled, dateRangeDefaultFor, filtersFromDefaults, initializeInteraction, nextSelection, nextTableSort, reconcileInteraction, relativeDefaultFor, transitionInteraction, type InteractionState } from "./interaction";

const bar: DataWidget = {
  id: "w1",
  type: "bar",
  dataSourceId: "ds",
  layout: { x: 0, y: 0, w: 6, h: 4 },
  query: { dimensions: [{ fieldId: "a" }], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
  style: {},
};
const drillable: DataWidget = { ...bar, drill: { hierarchy: [{ fieldId: "a" }, { fieldId: "b" }, { fieldId: "c" }] } };

describe("nextSelection", () => {
  it("selects a value on a plain click", () => {
    expect(nextSelection([], "A", false)).toEqual(["A"]);
    expect(nextSelection(["A"], "B", false)).toEqual(["B"]);
  });
  it("clears when the only selected value is clicked again", () => {
    expect(nextSelection(["A"], "A", false)).toEqual([]);
  });
  it("narrows to one value when a plain click hits one of several", () => {
    expect(nextSelection(["A", "B"], "A", false)).toEqual(["A"]);
  });
  it("toggles values on additive clicks", () => {
    expect(nextSelection(["A"], "B", true)).toEqual(["A", "B"]);
    expect(nextSelection(["A", "B"], "A", true)).toEqual(["B"]);
    expect(nextSelection(["A"], "A", true)).toEqual([]);
  });
  it("handles null and numbers", () => {
    expect(nextSelection([], null, false)).toEqual([null]);
    expect(nextSelection([null], null, false)).toEqual([]);
    expect(nextSelection([1], 2, true)).toEqual([1, 2]);
  });
  it("never mutates its input", () => {
    const cur = ["A"];
    nextSelection(cur, "B", true);
    expect(cur).toEqual(["A"]);
  });
});

describe("click rules", () => {
  it("cross-filtering is on by default for bar/line/pie/table, off for scorecards and controls", () => {
    for (const t of ["bar", "line", "pie", "table"] as const) expect(canCrossFilter(t)).toBe(true);
    for (const t of ["scorecard", "dropdown", "multiselect", "daterange"] as const) expect(canCrossFilter(t)).toBe(false);
    expect(crossFilterEnabled(bar)).toBe(true);
    expect(crossFilterEnabled({ ...bar, crossFilter: false })).toBe(false);
    expect(crossFilterEnabled({ ...bar, type: "scorecard", crossFilter: true })).toBe(false);
  });

  it("filters on click without drill, and does nothing when cross-filtering is off", () => {
    expect(clickAction(bar, [], false)).toBe("filter");
    expect(clickAction({ ...bar, crossFilter: false }, [], false)).toBe("none");
  });

  it("filters at every level when Drill is off", () => {
    for (const path of [undefined, ["x"], ["x", "y"]]) {
      expect(clickAction(drillable, path, false)).toBe("filter");
      expect(clickAction({ ...drillable, crossFilter: false }, path, false)).toBe("none");
    }
  });

  it("descends with Drill on only while a deeper level exists", () => {
    expect(clickAction(drillable, [], true)).toBe("drill");
    expect(clickAction(drillable, ["x"], true)).toBe("drill");
    expect(clickAction(drillable, ["x", "y"], true)).toBe("filter");
    const drillOnly = { ...drillable, crossFilter: false };
    expect(clickAction(drillOnly, [], true)).toBe("drill");
    expect(clickAction(drillOnly, ["x", "y"], true)).toBe("none");
    expect(clickAction(bar, [], true)).toBe("filter");
  });

  it("ignores a one-level hierarchy", () => {
    expect(clickAction({ ...bar, drill: { hierarchy: [{ fieldId: "a" }] } }, [], true)).toBe("filter");
  });
});

describe("date presets (relative to the data's latest date)", () => {
  const anchor = "2024-03-15";

  it("computes inclusive trailing windows", () => {
    expect(presetRange("last7", anchor)).toEqual({ from: "2024-03-09", to: "2024-03-15" });
    expect(presetRange("last30", anchor)).toEqual({ from: "2024-02-15", to: "2024-03-15" });
    expect(presetRange("last90", anchor)).toEqual({ from: "2023-12-17", to: "2024-03-15" });
  });
  it("this month / this year start at the beginning of the latest date's period", () => {
    expect(presetRange("thisMonth", anchor)).toEqual({ from: "2024-03-01", to: "2024-03-15" });
    expect(presetRange("thisYear", anchor)).toEqual({ from: "2024-01-01", to: "2024-03-15" });
  });
  it("all time has no ends", () => {
    expect(presetRange("all", anchor)).toEqual({});
  });
  it("matches a range back to its preset", () => {
    // In Q1 "this quarter" and "this year" are the same range, so the first one listed wins.
    for (const p of DATE_PRESETS) {
      const matched = matchPreset(presetRange(p.id, anchor), anchor);
      expect(presetRange(matched!, anchor)).toEqual(presetRange(p.id, anchor));
    }
    expect(matchPreset({ from: "2024-01-02", to: "2024-01-03" }, anchor)).toBeNull();
  });
  it("handles month and year boundaries", () => {
    expect(addDays("2024-03-01", -1)).toBe("2024-02-29");
    expect(addDays("2023-12-31", 1)).toBe("2024-01-01");
    expect(toIsoDate("2024-03-01T00:00:00")).toBe("2024-03-01");
    expect(toIsoDate(5)).toBeNull();
  });
});

describe("filtersFromDefaults", () => {
  it("starts each control at its saved default, scoped to its data source", () => {
    const report = createEmptyReport();
    const control: DataWidget = {
      ...bar,
      id: "ctl",
      type: "dropdown",
      dataSourceId: "ds1",
      query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
      defaultFilter: { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] },
    };
    const noDefault: DataWidget = { ...control, id: "ctl2", defaultFilter: undefined };
    const chartWithStray: DataWidget = { ...bar, id: "chart", defaultFilter: { kind: "in", dimension: { fieldId: "a" }, values: ["x"] } };
    report.pages[0]!.widgets.push(control, noDefault, chartWithStray);
    const filters = filtersFromDefaults(report);
    expect(Object.keys(filters)).toEqual(["ctl"]);
    expect(filters.ctl).toEqual({ dataSourceId: "ds1", sourceWidgetId: "ctl", clause: control.defaultFilter });
    // a copy: mutating the state must not touch the document
    expect(filters.ctl!.clause).not.toBe(control.defaultFilter);
  });
});

describe("relative date range control defaults", () => {
  const report = createEmptyReport();
  report.dataSources = [{ id: "ds1", name: "Sales", kind: "csv", fileName: "sales.csv", fields: [{ id: "d", name: "Date", sourceName: "Date", type: "date", role: "dimension" }] }];
  const control = (id: string, over: Partial<DataWidget>): DataWidget => ({
    ...bar,
    id,
    type: "daterange",
    dataSourceId: "ds1",
    query: { dimensions: [{ fieldId: "d" }], metrics: [], filters: [], sort: [] },
    ...over,
  });
  const relative = control("relative", { defaultDateRange: { kind: "relative", preset: "last7" } });
  const fixed = control("fixed", { defaultFilter: { kind: "range", dimension: { fieldId: "d" }, from: "2024-01-01", to: "2024-01-31" } });
  report.pages[0]!.widgets.push(relative, fixed);

  it("resolves a relative default at once, counting back from today", () => {
    const filters = filtersFromDefaults(report, "2024-03-15");
    expect(filters.relative?.clause).toEqual({ kind: "range", dimension: { fieldId: "d" }, from: "2024-03-09", to: "2024-03-15" });
  });

  it("keeps fixed defaults from older reports exactly as saved", () => {
    expect(filtersFromDefaults(report, "2024-03-15").fixed?.clause).toEqual(fixed.defaultFilter);
  });

  it("ignores a default whose date field is gone", () => {
    const orphan = control("orphan", { query: { dimensions: [{ fieldId: "gone" }], metrics: [], filters: [], sort: [] }, defaultDateRange: { kind: "relative", preset: "last7" } });
    const other = { ...report, pages: [{ ...report.pages[0]!, widgets: [orphan] }] };
    expect(filtersFromDefaults(other, "2024-03-15")).toEqual({});
  });

  it("saves the current range as a relative default only when it is exactly a preset", () => {
    const today = "2024-02-10";
    expect(relativeDefaultFor(presetRange("last30", today), today)).toEqual({ kind: "relative", preset: "last30" });
    expect(relativeDefaultFor(presetRange("thisMonth", today), today)).toEqual({ kind: "relative", preset: "thisMonth" });
    expect(relativeDefaultFor({ from: "2024-01-02", to: "2024-01-09" }, today)).toBeNull();
    expect(relativeDefaultFor({}, today)).toBeNull();
  });

  it("resolves a named period control default and ignores a missing named period without throwing", () => {
    const namedCtl = control("named", { defaultDateRange: { kind: "named", periodId: "p_promo" } });
    const missingCtl = control("missing", { defaultDateRange: { kind: "named", periodId: "p_gone" } });
    const withNamed = {
      ...report,
      namedPeriods: [{ id: "p_promo", name: "Promo season", from: "2026-03-01", to: "2026-05-31" }],
      pages: [{ ...report.pages[0]!, widgets: [namedCtl, missingCtl] }],
    };
    const filters = filtersFromDefaults(withNamed, "2026-04-01");
    expect(filters.named?.clause).toEqual({
      kind: "range",
      dimension: { fieldId: "d" },
      from: "2026-03-01",
      to: "2026-05-31",
    });
    expect(filters.missing).toBeUndefined();
  });

  it("dateRangeDefaultFor prefers exact named period match before relative presets", () => {
    const periods = [{ id: "p_mar", name: "March sprint", from: "2024-03-01", to: "2024-03-31" }];
    const today = "2024-04-15";
    expect(dateRangeDefaultFor({ from: "2024-03-01", to: "2024-03-31" }, today, undefined, periods)).toEqual({
      kind: "named",
      periodId: "p_mar",
    });
    expect(dateRangeDefaultFor(presetRange("last7", today), today, undefined, periods)).toEqual({
      kind: "relative",
      preset: "last7",
    });
    expect(dateRangeDefaultFor({ from: "2024-01-02", to: "2024-01-09" }, today, undefined, periods)).toBeNull();
  });
});

describe("nextTableSort", () => {
  it("cycles a dimension asc -> desc -> cleared on plain clicks", () => {
    expect(nextTableSort([], "d0", false)).toEqual([{ column: "d0", dir: "asc" }]);
    expect(nextTableSort([{ column: "d0", dir: "asc" }], "d0", false)).toEqual([{ column: "d0", dir: "desc" }]);
    expect(nextTableSort([{ column: "d0", dir: "desc" }], "d0", false)).toEqual([]);
  });

  it("cycles a metric desc -> asc -> cleared on plain clicks", () => {
    expect(nextTableSort([], "m0", false)).toEqual([{ column: "m0", dir: "desc" }]);
    expect(nextTableSort([{ column: "m0", dir: "desc" }], "m0", false)).toEqual([{ column: "m0", dir: "asc" }]);
    expect(nextTableSort([{ column: "m0", dir: "asc" }], "m0", false)).toEqual([]);
  });

  it("replaces the sort list when plain-clicking another column or when multi-sorted", () => {
    expect(nextTableSort([{ column: "m0", dir: "desc" }], "d0", false)).toEqual([{ column: "d0", dir: "asc" }]);
    expect(
      nextTableSort(
        [
          { column: "d0", dir: "asc" },
          { column: "m0", dir: "desc" },
        ],
        "d0",
        false,
      ),
    ).toEqual([{ column: "d0", dir: "asc" }]);
  });

  it("appends, flips in place, and removes columns on Shift+click without mutating input", () => {
    const start = [{ column: "d0", dir: "asc" as const }];
    const withSecond = nextTableSort(start, "m0", true);
    expect(withSecond).toEqual([
      { column: "d0", dir: "asc" },
      { column: "m0", dir: "desc" },
    ]);
    expect(start).toEqual([{ column: "d0", dir: "asc" }]);

    // Shift+clicking the primary column flips it in place while keeping its priority
    const flippedFirst = nextTableSort(withSecond, "d0", true);
    expect(flippedFirst).toEqual([
      { column: "d0", dir: "desc" },
      { column: "m0", dir: "desc" },
    ]);

    // Shift+clicking a second time removes it and promotes the remaining column
    const removedFirst = nextTableSort(flippedFirst, "d0", true);
    expect(removedFirst).toEqual([{ column: "m0", dir: "desc" }]);
  });
});

describe("cell clicks filter by both dimensions (heatmap)", () => {
  const heatmap: DataWidget = { ...bar, id: "hm", type: "heatmap", query: { ...bar.query, dimensions: [{ fieldId: "a" }, { fieldId: "b" }] } };
  const report = createEmptyReport();
  report.pages[0]!.widgets = [heatmap, { ...bar, id: "plain" }];
  const state: InteractionState = { mode: "view", filters: {}, drill: {}, drillMode: new Set(), tableSort: {}, tablePage: {}, parameters: {}, metricChoice: {} };

  it("sets one entry with both clauses, and clears it when the same cell is clicked again", () => {
    const next = transitionInteraction(state, report, { kind: "filterByCell", widgetId: "hm", value: "Mon", second: 9 });
    expect(next.filters["xf:hm"]?.clauses).toEqual([
      { kind: "in", dimension: { fieldId: "a" }, values: ["Mon"] },
      { kind: "in", dimension: { fieldId: "b" }, values: [9] },
    ]);
    const other = transitionInteraction(next, report, { kind: "filterByCell", widgetId: "hm", value: "Tue", second: 9 });
    expect(other.filters["xf:hm"]?.clauses?.[0]).toMatchObject({ values: ["Tue"] });
    expect(transitionInteraction(next, report, { kind: "filterByCell", widgetId: "hm", value: "Mon", second: 9 }).filters).toEqual({});
  });

  it("the right-click menu filters by the cell or by its Y value", () => {
    const both = transitionInteraction(state, report, { kind: "filterByBreakdown", widgetId: "hm", breakdown: 9, category: "Mon" });
    expect(both.filters["xf:hm"]?.clauses).toHaveLength(2);
    const yOnly = transitionInteraction(state, report, { kind: "filterByBreakdown", widgetId: "hm", breakdown: 9 });
    expect(yOnly.filters["xf:hm"]?.clauses).toEqual([{ kind: "in", dimension: { fieldId: "b" }, values: [9] }]);
  });

  it("is ignored on charts without cell filtering", () => {
    expect(transitionInteraction(state, report, { kind: "filterByCell", widgetId: "plain", value: "x", second: "y" })).toBe(state);
  });
});

describe("range clicks filter by a numeric bin (histogram)", () => {
  const hist: DataWidget = {
    ...bar,
    id: "hist",
    type: "histogram",
    query: { dimensions: [{ fieldId: "amount" }, { fieldId: "region" }], metrics: [], filters: [], sort: [] },
  };
  const report = createEmptyReport();
  report.pages[0]!.widgets = [hist, { ...bar, id: "plain" }];
  const state: InteractionState = { mode: "view", filters: {}, drill: {}, drillMode: new Set(), tableSort: {}, tablePage: {}, parameters: {}, metricChoice: {} };

  it("sets a range clause on d0 and clears it when the same bin is clicked again", () => {
    const next = transitionInteraction(state, report, {
      kind: "filterByRange",
      widgetId: "hist",
      range: { from: 10, to: 20, toExclusive: true },
    });
    expect(next.filters["xf:hist"]?.clause).toEqual({
      kind: "range",
      dimension: { fieldId: "amount" },
      from: 10,
      to: 20,
      toExclusive: true,
    });
    const cleared = transitionInteraction(next, report, {
      kind: "filterByRange",
      widgetId: "hist",
      range: { from: 10, to: 20, toExclusive: true },
    });
    expect(cleared.filters).toEqual({});
  });

  it("supports range + breakdown filtering from the right-click menu", () => {
    const both = transitionInteraction(state, report, {
      kind: "filterByBreakdown",
      widgetId: "hist",
      breakdown: "West",
      range: { from: 10, to: 20, toExclusive: true },
    });
    expect(both.filters["xf:hist"]?.clauses).toEqual([
      { kind: "range", dimension: { fieldId: "amount" }, from: 10, to: 20, toExclusive: true },
      { kind: "in", dimension: { fieldId: "region" }, values: ["West"] },
    ]);
  });

  it("is ignored on charts without range filtering", () => {
    expect(transitionInteraction(state, report, { kind: "filterByRange", widgetId: "plain", range: { from: 0, to: 10 } })).toBe(state);
  });
});

describe("table pagination transitions", () => {
  const table: DataWidget = { ...drillable, id: "tbl", type: "table", style: { pageSize: 10 } };
  const report = createEmptyReport();
  report.pages[0]!.widgets = [table];
  const paged: InteractionState = {
    mode: "view", filters: {}, drill: {}, drillMode: new Set(), tableSort: {}, tablePage: { tbl: 2 }, parameters: {}, metricChoice: {},
  };
  const control: ActiveFilter = {
    dataSourceId: "ds", sourceWidgetId: "dd", clause: { kind: "in", dimension: { fieldId: "a" }, values: ["East"] },
  };

  it("resets the page on a same-source control change", () => {
    const next = transitionInteraction(paged, report, { kind: "setFilter", key: "dd", filter: control });
    expect(next.filters.dd).toBe(control);
    expect(next.tablePage).toEqual({});
    expect(paged.tablePage).toEqual({ tbl: 2 });
  });

  it("preserves the page on the table's own cross-filter", () => {
    const next = transitionInteraction(paged, report, { kind: "filterByElement", widgetId: "tbl", value: "East", additive: false });
    expect(crossFilterKey("tbl")).toBe("xf:tbl");
    expect(next.filters[crossFilterKey("tbl")]?.clause).toEqual(control.clause);
    expect(next.tablePage).toBe(paged.tablePage);
  });

  it("preserves the page on a different data source's filter", () => {
    const next = transitionInteraction(paged, report, {
      kind: "setFilter", key: "dd", filter: { ...control, dataSourceId: "other" },
    });
    expect(next.tablePage).toBe(paged.tablePage);
  });

  it.each<[string, Partial<DataWidget>]>([
    ["date range", { dateRange: { kind: "fixed", from: "2024-01-01" } }],
    ["date range dimension", { dateRangeDimension: "day" }],
    ["page size", { style: { pageSize: 25 } }],
    ["query", { query: { ...table.query, limit: 10 } }],
  ])("resets the page on a document edit to the %s", (_, edit) => {
    const after = { ...report, pages: [{ ...report.pages[0]!, widgets: [{ ...table, ...edit }] }] };
    expect(reconcileInteraction(paged, report, after).tablePage).toEqual({});
  });

  it("resets the page when a table changes type and back", () => {
    const asBar = { ...report, pages: [{ ...report.pages[0]!, widgets: [{ ...table, type: "bar" as const }] }] };
    const bar = reconcileInteraction(paged, report, asBar);
    expect(bar.tablePage).toEqual({});
    expect(reconcileInteraction({ ...bar, tablePage: { tbl: 2 } }, asBar, report).tablePage).toEqual({});
  });

  it("resets the page on drill down and drill up", () => {
    const filtered = transitionInteraction(paged, report, { kind: "filterByElement", widgetId: "tbl", value: "East", additive: false });
    const drilled = transitionInteraction(filtered, report, { kind: "drillDown", widgetId: "tbl", value: "East" });
    expect(drilled.drill.tbl).toEqual(["East"]);
    expect(drilled.filters).toEqual({});
    expect(drilled.tablePage).toEqual({});

    const next = transitionInteraction({ ...drilled, tablePage: { tbl: 1 } }, report, { kind: "drillUp", widgetId: "tbl" });
    expect(next.drill).toEqual({});
    expect(next.tablePage).toEqual({});
  });

  it("resets the page on a view-mode sort change", () => {
    const next = transitionInteraction(paged, report, { kind: "setTableSort", widgetId: "tbl", sort: [{ column: "d0", dir: "asc" }] });
    expect(next.tableSort.tbl).toEqual([{ column: "d0", dir: "asc" }]);
    expect(next.tablePage).toEqual({});
  });

  it("clears temporary sort and pages when switching back to edit mode", () => {
    const state: InteractionState = { ...paged, tableSort: { tbl: [{ column: "d0", dir: "asc" }] } };
    const next = transitionInteraction(state, report, { kind: "setMode", mode: "edit" });
    expect(next).toMatchObject({ mode: "edit", tableSort: {}, tablePage: {} });
  });

  it("preserves state identity for missing filters, missing drill, and pages already at zero", () => {
    const firstPage = { ...paged, tablePage: {} };
    expect(transitionInteraction(firstPage, report, { kind: "clearFilters", keys: ["missing"] })).toBe(firstPage);
    expect(transitionInteraction(firstPage, report, { kind: "resetDrill", widgetId: "tbl" })).toBe(firstPage);
    expect(transitionInteraction(firstPage, report, { kind: "clearTablePage", widgetId: "tbl" })).toBe(firstPage);
    expect(transitionInteraction(firstPage, report, { kind: "setTablePage", widgetId: "tbl", page: 0 })).toBe(firstPage);

    const next = transitionInteraction(firstPage, report, { kind: "drillDown", widgetId: "tbl", value: "East" });
    expect(next.filters).toBe(firstPage.filters);
    expect(next.tablePage).toBe(firstPage.tablePage);
  });
});

describe("parameter interaction state", () => {
  const report = createEmptyReport();
  report.dataSources = [{
    id: "ds",
    name: "Sales",
    kind: "csv",
    fileName: "sales.csv",
    fields: [{ id: "rev", sourceName: "Rev", name: "Rev", type: "number", role: "metric" }],
    parameters: [
      { id: "p_disc", name: "Discount", type: "number", defaultValue: 0, allowed: { kind: "range", min: 0, max: 1, step: 0.1 } },
      { id: "p_reg", name: "Region", type: "text", defaultValue: "EMEA", allowed: { kind: "list", values: ["EMEA", "APAC"] } },
    ],
  }];
  report.pages[0]!.widgets = [{
    id: "w_param",
    type: "parameter",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 3 },
    query: { dimensions: [], metrics: [], filters: [], sort: [] },
    style: { showTitle: true },
    parameterId: "p_disc",
  }];
  const base: InteractionState = { mode: "view", filters: {}, drill: {}, drillMode: new Set(), tableSort: {}, tablePage: {}, parameters: {}, metricChoice: {} };

  it("sets and resets runtime parameter values and skips parameter controls in filtersFromDefaults", () => {
    expect(filtersFromDefaults(report)).toEqual({});
    const s1 = transitionInteraction(base, report, { kind: "setParameter", parameterId: "p_disc", value: 0.25 });
    expect(s1.parameters).toEqual({ p_disc: 0.25 });
    expect(transitionInteraction(s1, report, { kind: "setParameter", parameterId: "p_disc", value: 0.25 })).toBe(s1);
    const loaded = initializeInteraction(s1, report);
    expect(loaded.parameters).toEqual({});
  });

  it("reconciles parameter overrides when a parameter is removed or its constraints tighten", () => {
    const s1 = transitionInteraction(
      transitionInteraction(base, report, { kind: "setParameter", parameterId: "p_disc", value: 0.8 }),
      report,
      { kind: "setParameter", parameterId: "p_reg", value: "APAC" },
    );
    const tightened = {
      ...report,
      dataSources: [{
        ...report.dataSources[0]!,
        parameters: [
          { id: "p_disc", name: "Discount", type: "number" as const, defaultValue: 0, allowed: { kind: "range" as const, min: 0, max: 0.5, step: 0.1 } },
        ],
      }],
    };
    const reconciled = reconcileInteraction(s1, report, tightened);
    expect(reconciled.parameters).toEqual({});
  });
});

describe("optional metrics interaction state", () => {
  const chart: DataWidget = {
    ...bar,
    id: "b1",
    query: {
      dimensions: [{ fieldId: "a" }],
      metrics: [{ fieldId: "rev", agg: "sum" }],
      filters: [],
      sort: [],
    },
    optionalMetrics: [
      { fieldId: "cost", agg: "sum" },
      { fieldId: "profit", agg: "sum" },
    ],
  };
  const table: DataWidget = {
    ...chart,
    id: "t1",
    type: "table",
    style: { pageSize: 10 },
  };
  const report = createEmptyReport();
  report.pages[0]!.widgets = [chart, table];
  const base: InteractionState = {
    mode: "view",
    filters: {},
    drill: {},
    drillMode: new Set(),
    tableSort: {},
    tablePage: {},
    parameters: {},
    metricChoice: {},
  };

  it("toggles, resets, and clears metricChoice on report load while keeping it across mode switches", () => {
    const s1 = transitionInteraction(base, report, { kind: "toggleMetricChoice", widgetId: "b1", key: "o0" });
    expect(s1.metricChoice).toEqual({ b1: ["m0", "o0"] });

    const inEdit = transitionInteraction(s1, report, { kind: "setMode", mode: "edit" });
    expect(inEdit.metricChoice).toEqual({ b1: ["m0", "o0"] });

    const s2 = transitionInteraction(s1, report, { kind: "toggleMetricChoice", widgetId: "b1", key: "o0" });
    expect(s2.metricChoice).toEqual({});

    const loaded = initializeInteraction(s1, report);
    expect(loaded.metricChoice).toEqual({});
  });

  it("clears tableSort and resets tablePage when a table's metricChoice changes", () => {
    const start: InteractionState = {
      ...base,
      tableSort: { t1: [{ column: "m0", dir: "desc" }] },
      tablePage: { t1: 2 },
    };
    const next = transitionInteraction(start, report, { kind: "toggleMetricChoice", widgetId: "t1", key: "o0" });
    expect(next.metricChoice).toEqual({ t1: ["m0", "o0"] });
    expect(next.tableSort).toEqual({});
    expect(next.tablePage).toEqual({});
  });

  it("prunes stale keys when optionalMetrics shrink, drops entry when empty or widget removed", () => {
    const chosen: InteractionState = { ...base, metricChoice: { b1: ["m0", "o1"] } };

    const shrunk = {
      ...report,
      pages: [{ ...report.pages[0]!, widgets: [{ ...chart, optionalMetrics: [chart.optionalMetrics![0]!] }, table] }],
    };
    expect(reconcileInteraction(chosen, report, shrunk).metricChoice).toEqual({ b1: ["m0"] });

    const onlyO1: InteractionState = { ...base, metricChoice: { b1: ["o1"] } };
    expect(reconcileInteraction(onlyO1, report, shrunk).metricChoice).toEqual({});

    const noOpt = {
      ...report,
      pages: [{ ...report.pages[0]!, widgets: [{ ...chart, optionalMetrics: undefined }, table] }],
    };
    expect(reconcileInteraction(chosen, report, noOpt).metricChoice).toEqual({});

    const removed = { ...report, pages: [{ ...report.pages[0]!, widgets: [table] }] };
    expect(reconcileInteraction(chosen, report, removed).metricChoice).toEqual({});
  });
});

describe("named period reconciliation", () => {
  const periodA = { id: "np_promo", name: "Promo", from: "2024-06-01", to: "2024-06-15" };
  const periodB = { id: "np_h1", name: "H1", from: "2024-01-01", to: "2024-06-30" };
  const dateField = { id: "d_date", sourceName: "date", name: "Date", type: "date" as const, role: "dimension" as const };
  const makeDateControl = (id: string, defaultDateRange?: DataWidget["defaultDateRange"]): DataWidget => ({
    ...bar,
    id,
    type: "daterange",
    query: { dimensions: [{ fieldId: "d_date" }], metrics: [], filters: [], sort: [] },
    ...(defaultDateRange ? { defaultDateRange } : {}),
  });
  const table: DataWidget = { ...drillable, id: "tbl", type: "table", style: { pageSize: 10 } };

  const makeReport = (namedPeriods: typeof periodA[]) => {
    const r = createEmptyReport();
    r.dataSources = [{ id: "ds", name: "Sales", kind: "csv", fileName: "s.csv", fields: [dateField] }];
    r.namedPeriods = namedPeriods;
    r.pages[0]!.widgets = [
      makeDateControl("dr_promo", { kind: "named", periodId: "np_promo" }),
      makeDateControl("dr_h1", { kind: "named", periodId: "np_h1" }),
      makeDateControl("dr_fixed"),
      table,
    ];
    return r;
  };

  it("updates a date range control whose default is the edited period when the viewer has not changed it", () => {
    const before = makeReport([periodA, periodB]);
    const initial = initializeInteraction(
      { mode: "view", filters: {}, drill: {}, drillMode: new Set(), tableSort: {}, tablePage: { tbl: 2 }, parameters: {}, metricChoice: {} },
      before,
    );
    const paged: InteractionState = { ...initial, tablePage: { tbl: 2 } };
    expect(paged.filters.dr_promo?.clause).toEqual({
      kind: "range",
      dimension: { fieldId: "d_date" },
      from: "2024-06-01",
      to: "2024-06-15",
    });

    const editedPeriodA = { ...periodA, from: "2024-06-05", to: "2024-06-20" };
    const after = makeReport([editedPeriodA, periodB]);
    after.pages = before.pages; // simulate updateNamedPeriod keeping pages reference unchanged

    const reconciled = reconcileInteraction(paged, before, after);
    expect(reconciled.filters.dr_promo?.clause).toEqual({
      kind: "range",
      dimension: { fieldId: "d_date" },
      from: "2024-06-05",
      to: "2024-06-20",
    });
    expect(reconciled.filters.dr_h1).toBe(paged.filters.dr_h1);
    expect(reconciled.tablePage).toEqual({});

    const undone = reconcileInteraction(reconciled, after, before);
    expect(undone.filters.dr_promo?.clause).toEqual({
      kind: "range",
      dimension: { fieldId: "d_date" },
      from: "2024-06-01",
      to: "2024-06-15",
    });
  });

  it("leaves the control alone if the viewer changed or cleared it, or if only the period name changed", () => {
    const before = makeReport([periodA, periodB]);
    const base = initializeInteraction(
      { mode: "view", filters: {}, drill: {}, drillMode: new Set(), tableSort: {}, tablePage: {}, parameters: {}, metricChoice: {} },
      before,
    );
    const editedPeriodA = { ...periodA, from: "2024-06-05", to: "2024-06-20" };
    const after = makeReport([editedPeriodA, periodB]);
    after.pages = before.pages;

    const custom = transitionInteraction(base, before, {
      kind: "setFilter",
      key: "dr_promo",
      filter: {
        dataSourceId: "ds",
        sourceWidgetId: "dr_promo",
        clause: { kind: "range", dimension: { fieldId: "d_date" }, from: "2024-07-01", to: "2024-07-31" },
      },
    });
    expect(reconcileInteraction(custom, before, after).filters.dr_promo).toBe(custom.filters.dr_promo);

    const cleared = transitionInteraction(base, before, { kind: "clearFilters", keys: ["dr_promo"] });
    expect(reconcileInteraction(cleared, before, after).filters.dr_promo).toBeUndefined();

    const withFixed = transitionInteraction(base, before, {
      kind: "setFilter",
      key: "dr_fixed",
      filter: {
        dataSourceId: "ds",
        sourceWidgetId: "dr_fixed",
        clause: { kind: "range", dimension: { fieldId: "d_date" }, from: "2024-06-01", to: "2024-06-15" },
      },
    });
    expect(reconcileInteraction(withFixed, before, after).filters.dr_fixed).toBe(withFixed.filters.dr_fixed);

    const renamed = makeReport([{ ...periodA, name: "Summer Promo" }, periodB]);
    renamed.pages = before.pages;
    expect(reconcileInteraction(base, before, renamed).filters).toBe(base.filters);
  });

  it("propagates targetWidgetIds from defaults and updates active filter targetWidgetIds in place on reconcile", () => {
    const baseReport = makeReport([periodA]);
    const bar: DataWidget = {
      id: "bar1",
      type: "bar",
      dataSourceId: "ds",
      layout: { x: 0, y: 4, w: 12, h: 8 },
      query: { dimensions: [{ fieldId: "d_date" }], metrics: [], filters: [], sort: [] },
      style: {},
    };
    const scopedBefore = {
      ...baseReport,
      pages: [{
        ...baseReport.pages[0]!,
        widgets: [
          { ...(baseReport.pages[0]!.widgets[0] as DataWidget), targetWidgetIds: ["bar1"] },
          bar,
        ],
      }],
    };
    const initial = initializeInteraction(
      { mode: "edit", filters: {}, drill: {}, drillMode: new Set(), tableSort: {}, tablePage: {}, parameters: {}, metricChoice: {} },
      scopedBefore,
    );
    expect(initial.filters.dr_promo?.targetWidgetIds).toEqual(["bar1"]);

    const widened = {
      ...scopedBefore,
      pages: [{
        ...scopedBefore.pages[0]!,
        widgets: [
          { ...(baseReport.pages[0]!.widgets[0] as DataWidget) },
          bar,
        ],
      }],
    };
    const reconciled = reconcileInteraction(initial, scopedBefore, widened);
    expect(reconciled.filters.dr_promo?.clause).toEqual(initial.filters.dr_promo?.clause);
    expect(reconciled.filters.dr_promo?.targetWidgetIds).toBeUndefined();

    const narrowed = reconcileInteraction(reconciled, widened, scopedBefore);
    expect(narrowed.filters.dr_promo?.clause).toEqual(initial.filters.dr_promo?.clause);
    expect(narrowed.filters.dr_promo?.targetWidgetIds).toEqual(["bar1"]);
  });
});
