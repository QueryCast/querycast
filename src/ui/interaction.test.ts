import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import { useDocumentStore } from "../document/store";
import type { DataWidget, Report, Widget } from "../document/types";
import { crossFilterKey } from "../query/effectiveSpec";
import { elementMenuActions } from "../query/interaction";
import { drillIntoElement, filterByElement, handleElementClick, handleTableSort, notePress, saveControlDefault, setControlFilter, startInteractionSync } from "./interaction";
import { useUiStore } from "./store";
import { dataWidgetsOf } from "../document/selectors";

const bar = (over: Partial<DataWidget> = {}): DataWidget => ({
  id: "bar",
  type: "bar",
  dataSourceId: "ds",
  layout: { x: 0, y: 0, w: 8, h: 6 },
  query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
  style: {},
  ...over,
});
const dropdown = (over: Partial<DataWidget> = {}): DataWidget => ({
  id: "dd",
  type: "dropdown",
  dataSourceId: "ds",
  layout: { x: 8, y: 0, w: 6, h: 2 },
  query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
  style: {},
  ...over,
});

function load(widgets: Widget[]): Report {
  const report = createEmptyReport();
  report.pages[0]!.widgets = widgets;
  useDocumentStore.getState().loadReport(report);
  return report;
}

let stop: () => void;
beforeEach(() => {
  useUiStore.setState({ mode: "view", selectedWidgetId: null, filters: {}, drill: {}, tableSort: {}, tablePage: {}, metricChoice: {} });
  stop = startInteractionSync();
});
afterEach(() => stop());

const filters = () => useUiStore.getState().filters;
const drill = () => useUiStore.getState().drill;
const drillMode = () => useUiStore.getState().drillMode;
const tableSort = () => useUiStore.getState().tableSort;
const toggleDrill = () => useUiStore.getState().toggleDrillMode("bar");

describe("handleElementClick", () => {
  it("sets a cross-filter, toggles it off, and builds additive selections", () => {
    load([bar()]);
    handleElementClick("bar", "EMEA", false);
    expect(filters()[crossFilterKey("bar")]).toEqual({
      dataSourceId: "ds",
      sourceWidgetId: "bar",
      clause: { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] },
    });
    handleElementClick("bar", "APAC", true);
    expect((filters()[crossFilterKey("bar")]!.clause as { values: unknown[] }).values).toEqual(["EMEA", "APAC"]);
    handleElementClick("bar", "APAC", true);
    handleElementClick("bar", "EMEA", false); // the only selected value, clicked again
    expect(filters()[crossFilterKey("bar")]).toBeUndefined();
  });

  it("does nothing when cross-filtering is off", () => {
    load([bar({ crossFilter: false })]);
    handleElementClick("bar", "EMEA", false);
    expect(filters()).toEqual({});
  });

  it("edit mode: the first press on an unselected widget only selects it", () => {
    load([bar()]);
    useUiStore.setState({ mode: "edit" });
    notePress("bar"); // press while unselected ...
    useUiStore.getState().selectWidget("bar"); // ... which selects it
    handleElementClick("bar", "EMEA", false);
    expect(filters()).toEqual({});
    notePress("bar"); // now it was selected at press time
    handleElementClick("bar", "EMEA", false);
    expect(Object.keys(filters())).toEqual([crossFilterKey("bar")]);
  });

  it("in view mode, drills with the toggle on and filters at the last level", () => {
    load([bar({ drill: { hierarchy: [{ fieldId: "region" }, { fieldId: "country" }] } })]);
    toggleDrill();
    handleElementClick("bar", "EMEA", false);
    expect(drill()).toEqual({ bar: ["EMEA"] });
    expect(filters()).toEqual({});
    handleElementClick("bar", "France", false);
    expect(filters()[crossFilterKey("bar")]!.clause).toEqual({ kind: "in", dimension: { fieldId: "country" }, values: ["France"] });
    useUiStore.getState().drillUp("bar", 0);
    toggleDrill();
    handleElementClick("bar", "APAC", true);
    expect(drill()).toEqual({});
    expect(filters()[crossFilterKey("bar")]!.clause).toMatchObject({ dimension: { fieldId: "region" }, values: ["APAC"] });
  });

  it("drilling clears the widget's own cross-filter (it was on the previous level)", () => {
    load([bar({ drill: { hierarchy: [{ fieldId: "region" }, { fieldId: "country" }] } })]);
    handleElementClick("bar", "EMEA", true);
    expect(filters()[crossFilterKey("bar")]).toBeDefined();
    toggleDrill();
    handleElementClick("bar", "EMEA", false);
    expect(drill()).toEqual({ bar: ["EMEA"] });
    expect(filters()[crossFilterKey("bar")]).toBeUndefined();
  });

  it("date levels keep their granularity in the cross-filter", () => {
    const hierarchy = [{ fieldId: "date", granularity: "year" as const }, { fieldId: "date", granularity: "month" as const }];
    load([bar({ query: { ...bar().query, dimensions: [hierarchy[0]!] }, drill: { hierarchy } })]);
    toggleDrill();
    handleElementClick("bar", "2024-01-01T00:00:00", false);
    handleElementClick("bar", "2024-03-01T00:00:00", false);
    expect(filters()[crossFilterKey("bar")]!.clause).toEqual({
      kind: "in",
      dimension: { fieldId: "date", granularity: "month" },
      values: ["2024-03-01T00:00:00"],
    });
  });
});

describe("context menu actions (explicit, independent of the Drill toggle)", () => {
  const hierarchy = [{ fieldId: "region" }, { fieldId: "country" }];

  it("offers Filter always for cross-filterable widgets and Drill only above the last level", () => {
    const w = bar({ drill: { hierarchy } });
    expect(elementMenuActions(w, undefined)).toEqual({ filter: true, drill: true });
    expect(elementMenuActions(w, ["EMEA"])).toEqual({ filter: true, drill: false });
    expect(elementMenuActions(bar(), undefined)).toEqual({ filter: true, drill: false });
    expect(elementMenuActions(bar({ crossFilter: false, drill: { hierarchy } }), undefined)).toEqual({ filter: false, drill: true });
    expect(elementMenuActions(bar({ crossFilter: false }), undefined)).toEqual({ filter: false, drill: false });
  });

  it("'Filter by' filters even with the Drill toggle on, and works in edit mode without a prior selection", () => {
    load([bar({ drill: { hierarchy } })]);
    useUiStore.setState({ mode: "edit" });
    toggleDrill(); // a plain click would drill now
    filterByElement("bar", "EMEA");
    expect(drill()).toEqual({});
    expect(filters()[crossFilterKey("bar")]!.clause).toEqual({ kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] });
    filterByElement("bar", "EMEA"); // the only selected value again -> cleared
    expect(filters()[crossFilterKey("bar")]).toBeUndefined();
  });

  it("'Drill into' drills with the toggle off, and stops at the last level", () => {
    load([bar({ drill: { hierarchy } })]);
    drillIntoElement("bar", "EMEA");
    expect(drill()).toEqual({ bar: ["EMEA"] });
    drillIntoElement("bar", "France"); // already at the last level
    expect(drill()).toEqual({ bar: ["EMEA"] });
  });

  it("does nothing for a widget without cross-filtering / drill", () => {
    load([bar({ crossFilter: false })]);
    filterByElement("bar", "EMEA");
    drillIntoElement("bar", "EMEA");
    expect(filters()).toEqual({});
    expect(drill()).toEqual({});
  });
});

describe("decorations", () => {
  const deco: Widget = { id: "deco", kind: "shape", layout: { x: 0, y: 0, w: 12, h: 8 } };

  it("never take part in filtering, drilling or defaults", () => {
    load([deco, bar(), dropdown({ defaultFilter: { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] } })]);
    const before = structuredClone(filters());
    expect(Object.keys(before)).toEqual(["dd"]); // only the control's saved default
    handleElementClick("deco", "EMEA", false);
    filterByElement("deco", "EMEA");
    drillIntoElement("deco", "EMEA");
    expect(filters()).toEqual(before);
    expect(drill()).toEqual({});
  });

  it("do not disturb interaction state when they are edited or removed", () => {
    load([deco, bar()]);
    handleElementClick("bar", "EMEA", false);
    useDocumentStore.getState().setWidgetLayout("deco", { x: 1, y: 1, w: 4, h: 4 });
    useDocumentStore.getState().removeWidget("deco");
    expect(filters()[crossFilterKey("bar")]).toBeDefined();
  });
});

describe("interaction sync with the document", () => {
  it("removing a widget drops its filters and drill", () => {
    load([bar(), dropdown()]);
    handleElementClick("bar", "EMEA", false);
    setControlFilter(dropdown(), { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] });
    toggleDrill();
    useUiStore.getState().drillDown("bar", "x");
    useDocumentStore.getState().removeWidget("bar");
    useDocumentStore.getState().removeWidget("dd");
    expect(filters()).toEqual({});
    expect(drill()).toEqual({});
    expect(drillMode().size).toBe(0);
  });

  it("undoing the source whose editor is open closes the editor", () => {
    load([]);
    useDocumentStore.getState().addDataSource({ id: "csv", kind: "csv", name: "Sales", fileName: "sales.csv", fields: [] });
    useUiStore.getState().openDataSource("csv");
    useDocumentStore.getState().undo();
    expect(useUiStore.getState().activeDataSourceId).toBeNull();
  });

  it("changing a chart's data config resets its drill; style edits do not", () => {
    load([bar({ drill: { hierarchy: [{ fieldId: "region" }, { fieldId: "country" }] } })]);
    toggleDrill();
    handleElementClick("bar", "EMEA", false);
    useDocumentStore.getState().updateWidget("bar", (w) => void (w.style.title = "Hello"));
    expect(drillMode().has("bar")).toBe(true);
    expect(drill()).toEqual({ bar: ["EMEA"] });
    useDocumentStore.getState().updateWidget("bar", (w) => void (w.query.limit = 5));
    expect(drill()).toEqual({});
    expect(drillMode().size).toBe(0);
  });

  it("changing the first dimension clears the widget's cross-filter; changing a metric keeps it", () => {
    load([bar()]);
    handleElementClick("bar", "EMEA", false);
    useDocumentStore.getState().updateWidget("bar", (w) => void (w.query.metrics = [{ fieldId: "units", agg: "sum" }]));
    expect(filters()[crossFilterKey("bar")]).toBeDefined();
    useDocumentStore.getState().updateWidget("bar", (w) => void (w.query.dimensions = [{ fieldId: "country" }]));
    expect(filters()[crossFilterKey("bar")]).toBeUndefined();
  });

  it("changing a control's field clears its value", () => {
    load([dropdown()]);
    setControlFilter(dropdown(), { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] });
    useDocumentStore.getState().updateWidget("dd", (w) => void (w.query.dimensions = [{ fieldId: "country" }]));
    expect(filters()).toEqual({});
  });

  it("loading a report starts controls at their defaults and clears drill / stale filters", () => {
    load([bar()]);
    handleElementClick("bar", "EMEA", false);
    toggleDrill();
    useUiStore.getState().drillDown("bar", "x");
    load([dropdown({ defaultFilter: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] } })]);
    expect(Object.keys(filters())).toEqual(["dd"]);
    expect(drill()).toEqual({});
    expect(drillMode().size).toBe(0);
  });

  it("'use current value as default' saves the control's clause in the document", () => {
    load([dropdown()]);
    setControlFilter(dropdown(), { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] });
    saveControlDefault("dd");
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.defaultFilter).toEqual({ kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] });
    useUiStore.getState().clearFilter("dd");
    saveControlDefault("dd"); // nothing selected -> removes the default
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.defaultFilter).toBeUndefined();
  });
});

describe("table header sorting", () => {
  const table = (over: Partial<DataWidget> = {}): DataWidget => ({
    id: "tbl",
    type: "table",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 6 },
    query: {
      dimensions: [{ fieldId: "region" }, { fieldId: "country" }],
      metrics: [{ fieldId: "rev", agg: "sum" }],
      filters: [],
      sort: [{ column: "m0", dir: "desc" }],
    },
    style: {},
    ...over,
  });

  it("in view mode stores temporary multi-column sort in UI state without mutating the document", () => {
    load([table()]);
    const savedBefore = structuredClone(useDocumentStore.getState().report);

    handleTableSort("tbl", "d0", true);
    expect(tableSort()).toEqual({
      tbl: [
        { column: "m0", dir: "desc" },
        { column: "d0", dir: "asc" },
      ],
    });
    expect(useDocumentStore.getState().report).toStrictEqual(savedBefore);
    expect(useDocumentStore.getState().canUndo).toBe(false);

    handleTableSort("tbl", "d1", false);
    expect(tableSort()).toEqual({ tbl: [{ column: "d1", dir: "asc" }] });

    useUiStore.getState().setMode("edit");
    expect(tableSort()).toEqual({});
  });

  it("in edit mode saves header clicks (and Shift+click multi-sort) to the document in one undo step each", () => {
    load([table()]);
    useUiStore.setState({ mode: "edit" });

    handleTableSort("tbl", "d0", true);
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.query.sort).toEqual([
      { column: "m0", dir: "desc" },
      { column: "d0", dir: "asc" },
    ]);
    expect(tableSort()).toEqual({});
    expect(useDocumentStore.getState().history.past).toHaveLength(1);

    useDocumentStore.getState().undo();
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.query.sort).toEqual([
      { column: "m0", dir: "desc" },
    ]);
  });

  it("sorts a temporary metric selection in edit mode without changing the saved column at that position", () => {
    load([table({ optionalMetrics: [{ fieldId: "cost", agg: "sum" }], style: { pageSize: 10 } })]);
    const ui = useUiStore.getState();
    ui.setMode("edit");
    ui.toggleMetricChoice("tbl", "o0");
    ui.toggleMetricChoice("tbl", "m0");
    ui.setTablePage("tbl", 2);
    const before = useDocumentStore.getState().report;
    handleTableSort("tbl", "m0", false);
    expect(useDocumentStore.getState().report).toBe(before);
    expect(tableSort().tbl).toEqual([{ column: "m0", dir: "desc" }]);
    expect(useUiStore.getState().tablePage).toEqual({});
    useDocumentStore.getState().updateWidget("tbl", (w) => void (w.optionalMetrics![0]!.numberFormat = "percent"));
    useDocumentStore.getState().updateWidget("tbl", (w) => void (w.query.metrics[0]!.numberFormat = "percent"));
    expect(tableSort().tbl).toEqual([{ column: "m0", dir: "desc" }]);
    ui.resetMetricChoice("tbl");
    expect(tableSort()).toEqual({});
  });

  it("clears view-mode tableSort on report load, widget removal, and query change (not style edits)", () => {
    load([table()]);
    handleTableSort("tbl", "d0", false);
    expect(tableSort()).toEqual({ tbl: [{ column: "d0", dir: "asc" }] });

    useDocumentStore.getState().updateWidget("tbl", (w) => void (w.style.title = "Updated"));
    expect(tableSort()).toEqual({ tbl: [{ column: "d0", dir: "asc" }] });

    useDocumentStore.getState().updateWidget("tbl", (w) => void (w.query.limit = 10));
    expect(tableSort()).toEqual({});

    handleTableSort("tbl", "d0", false);
    useDocumentStore.getState().removeWidget("tbl");
    expect(tableSort()).toEqual({});

    load([table()]);
    handleTableSort("tbl", "d0", false);
    load([table()]);
    expect(tableSort()).toEqual({});
  });

  it("handles pivot header sort: document edit in edit mode (one undo step) and temporary tableSort in view mode", () => {
    const pv = table({ id: "pv", type: "pivot", query: { dimensions: [{ fieldId: "region" }, { fieldId: "country" }], pivotColumns: 1, metrics: [{ fieldId: "rev", agg: "sum" }], filters: [], sort: [] } });
    load([pv]);
    useUiStore.setState({ mode: "edit" });

    handleTableSort("pv", "m0", false);
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.query.sort).toEqual([{ column: "m0", dir: "desc" }]);
    expect(useDocumentStore.getState().history.past).toHaveLength(1);

    handleTableSort("pv", "m0", false);
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.query.sort).toEqual([{ column: "m0", dir: "asc" }]);
    handleTableSort("pv", "m0", false);
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.query.sort).toEqual([]);

    useDocumentStore.getState().undo();
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.query.sort).toEqual([{ column: "m0", dir: "asc" }]);

    useUiStore.getState().setMode("view");
    handleTableSort("pv", "d0", false);
    expect(tableSort()).toEqual({ pv: [{ column: "d0", dir: "asc" }] });
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.query.sort).toEqual([{ column: "m0", dir: "asc" }]);

    useUiStore.getState().setMode("edit");
    expect(tableSort()).toEqual({});
  });

  it("ignores header clicks whose shown column no longer matches the current widget", () => {
    const pv = table({
      id: "pv",
      type: "pivot",
      query: { dimensions: [{ fieldId: "region" }, { fieldId: "country" }], pivotColumns: 1, metrics: [{ fieldId: "rev", agg: "sum" }], filters: [], sort: [] },
    });
    load([pv]);
    useUiStore.setState({ mode: "edit" });
    const stale = structuredClone(pv);

    // Replace d0 (region -> channel) while the old snapshot is still displayed.
    useDocumentStore.getState().updateWidget("pv", (w) => {
      w.query.dimensions[0] = { fieldId: "channel" };
    });
    const historyBefore = useDocumentStore.getState().history.past.length;
    handleTableSort("pv", "d0", false, stale);
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.query.sort).toEqual([]);
    expect(useDocumentStore.getState().history.past).toHaveLength(historyBefore);

    // Clicking a column that still matches (m0 = sum(rev)) still applies.
    handleTableSort("pv", "m0", false, stale);
    expect(dataWidgetsOf(useDocumentStore.getState().report.pages[0]!)[0]!.query.sort).toEqual([{ column: "m0", dir: "desc" }]);
  });
});

describe("table page (unsaved UI state)", () => {
  const tablePage = () => useUiStore.getState().tablePage;
  const table = (): DataWidget => ({
    id: "tbl",
    type: "table",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 6 },
    query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "rev", agg: "sum" }], filters: [], sort: [] },
    style: {},
  });

  it("clears on query change, widget removal, report load and leaving view mode, but not on style edits", () => {
    load([table()]);
    useUiStore.getState().setTablePage("tbl", 2);
    expect(tablePage()).toEqual({ tbl: 2 });

    useDocumentStore.getState().updateWidget("tbl", (w) => void (w.style.title = "Updated"));
    expect(tablePage()).toEqual({ tbl: 2 });

    useDocumentStore.getState().updateWidget("tbl", (w) => void (w.query.limit = 10));
    expect(tablePage()).toEqual({});

    useUiStore.getState().setTablePage("tbl", 1);
    useDocumentStore.getState().removeWidget("tbl");
    expect(tablePage()).toEqual({});

    load([table()]);
    useUiStore.getState().setTablePage("tbl", 1);
    load([table()]);
    expect(tablePage()).toEqual({});

    useUiStore.getState().setTablePage("tbl", 1);
    useUiStore.getState().setMode("edit");
    expect(tablePage()).toEqual({});
  });

  it("publishes a control change and its page reset together", () => {
    load([table(), dropdown()]);
    useUiStore.getState().setTablePage("tbl", 2);
    const updates: { filtered: boolean; page: number }[] = [];
    const unsubscribe = useUiStore.subscribe((state) => {
      updates.push({ filtered: !!state.filters.dd, page: state.tablePage.tbl ?? 0 });
    });
    try {
      setControlFilter(dropdown(), { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] });
      expect(updates).toEqual([{ filtered: true, page: 0 }]);
    } finally {
      unsubscribe();
    }
  });

  it("resets the page before later document subscribers read it", () => {
    load([table()]);
    useUiStore.getState().setTablePage("tbl", 2);
    const pages: number[] = [];
    const unsubscribe = useDocumentStore.subscribe(() => pages.push(tablePage().tbl ?? 0));
    try {
      useDocumentStore.getState().updateWidget("tbl", (w) => void (w.style.pageSize = 25));
      expect(pages).toEqual([0]);
    } finally {
      unsubscribe();
    }
  });

  it("treats page 0 as no entry", () => {
    useUiStore.getState().setTablePage("tbl", 3);
    useUiStore.getState().setTablePage("tbl", 0);
    expect(tablePage()).toEqual({});
  });
});

describe("optional metrics choice (unsaved UI state)", () => {
  const choice = () => useUiStore.getState().metricChoice;
  const chart = (): DataWidget =>
    bar({
      optionalMetrics: [
        { fieldId: "cost", agg: "sum" },
        { fieldId: "profit", agg: "sum" },
      ],
    });

  it("toggles without modifying the document or undo history, prunes on edit, and clears on report load", () => {
    load([chart()]);
    const savedBefore = structuredClone(useDocumentStore.getState().report);

    useUiStore.getState().toggleMetricChoice("bar", "o1");
    expect(choice()).toEqual({ bar: ["m0", "o1"] });
    expect(useDocumentStore.getState().report).toStrictEqual(savedBefore);
    expect(useDocumentStore.getState().canUndo).toBe(false);

    useDocumentStore.getState().updateWidget("bar", (w) => {
      w.optionalMetrics = [w.optionalMetrics![0]!];
    });
    expect(choice()).toEqual({ bar: ["m0"] });

    useDocumentStore.getState().updateWidget("bar", (w) => {
      delete w.optionalMetrics;
    });
    expect(choice()).toEqual({});

    load([chart()]);
    useUiStore.getState().toggleMetricChoice("bar", "o0");
    expect(choice()).toEqual({ bar: ["m0", "o0"] });
    load([chart()]);
    expect(choice()).toEqual({});
  });
});

describe("pivot expand/collapse toggles (unsaved UI state)", () => {
  const toggled = () => useUiStore.getState().pivotToggled;
  const pivot = (): DataWidget => ({
    id: "pv",
    type: "pivot",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 6 },
    query: {
      dimensions: [{ fieldId: "region" }, { fieldId: "country" }, { fieldId: "year" }],
      pivotColumns: 1,
      metrics: [{ fieldId: "rev", agg: "sum" }],
      filters: [],
      sort: [],
    },
    style: {},
  });

  it("clears when row dimensions reorder or Open down to changes (including undo), but keeps toggles on unrelated edits", () => {
    load([pivot()]);
    useUiStore.getState().togglePivotGroup("pv", '["North"]');
    expect(toggled()).toEqual({ pv: ['["North"]'] });

    // Unrelated style/metric edits keep toggles intact.
    useDocumentStore.getState().updateWidget("pv", (w) => {
      w.style.title = "Sales";
      w.style.pivotSubtotals = false;
    });
    expect(toggled()).toEqual({ pv: ['["North"]'] });

    // Reordering row dimensions clears toggles so keys can't match a different dimension.
    useDocumentStore.getState().updateWidget("pv", (w) => {
      w.query.dimensions = [{ fieldId: "country" }, { fieldId: "region" }, { fieldId: "year" }];
    });
    expect(toggled()).toEqual({});

    // Changing Open down to and undoing it both clear toggles.
    useUiStore.getState().togglePivotGroup("pv", '["France"]');
    useDocumentStore.getState().updateWidget("pv", (w) => {
      w.style.pivotExpandLevels = 1;
    });
    expect(toggled()).toEqual({});

    useUiStore.getState().togglePivotGroup("pv", '["Germany"]');
    useDocumentStore.getState().undo();
    expect(toggled()).toEqual({});
  });
});
