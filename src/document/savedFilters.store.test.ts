import { beforeEach, describe, expect, test } from "vitest";
import { createEmptyReport, createPage } from "./factory";
import { useDocumentStore } from "./store";
import type { DataSource, DataWidget, DecorationWidget, SavedFilter } from "./types";

const doc = useDocumentStore.getState;

const ds1: DataSource = {
  id: "ds1",
  kind: "csv",
  name: "Sales",
  fileName: "sales.csv",
  fields: [{ id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" }],
};

const ds2: DataSource = {
  id: "ds2",
  kind: "csv",
  name: "Costs",
  fileName: "costs.csv",
  fields: [{ id: "dept", sourceName: "Dept", name: "Dept", type: "text", role: "dimension" }],
};

const chart1: DataWidget = {
  id: "w1",
  type: "bar",
  dataSourceId: "ds1",
  layout: { x: 0, y: 0, w: 8, h: 6 },
  query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
  style: {},
};

const chart2: DataWidget = {
  id: "w2",
  type: "bar",
  dataSourceId: "ds2",
  layout: { x: 8, y: 0, w: 8, h: 6 },
  query: { dimensions: [{ fieldId: "dept" }], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
  style: {},
};

const decoration: DecorationWidget = {
  id: "d1",
  kind: "shape",
  layout: { x: 0, y: 6, w: 4, h: 4 },
};

const filter1: SavedFilter = {
  id: "f1",
  name: "Not North",
  dataSourceId: "ds1",
  mode: "exclude",
  match: "all",
  conditions: [{ fieldId: "region", op: "equals", values: ["North"] }],
};

const filter2: SavedFilter = {
  id: "f2",
  name: "Ops only",
  dataSourceId: "ds2",
  mode: "include",
  match: "all",
  conditions: [{ fieldId: "dept", op: "equals", values: ["Ops"] }],
};

const page1Id = () => doc().report.pages[0]!.id;
const page2Id = () => doc().report.pages[1]!.id;

describe("document store saved filters", () => {
  beforeEach(() => {
    const report = createEmptyReport();
    report.dataSources = [ds1, ds2];
    report.pages[0]!.widgets = [chart1, chart2, decoration];
    report.pages.push({ ...createPage("Page 2"), widgets: [{ ...chart1, id: "w3" }] });
    doc().loadReport(report);
  });

  test("addSavedFilter, updateSavedFilter, attachFilter, detachFilter and deleteSavedFilter each undo and redo in one step", () => {
    const expectOneStep = (edit: () => void) => {
      const before = structuredClone(doc().report);
      const pastBefore = doc().history.past.length;
      edit();
      const after = structuredClone(doc().report);
      expect(after).not.toStrictEqual(before);
      expect(doc().history.past.length).toBe(pastBefore + 1);
      doc().undo();
      expect(doc().report).toStrictEqual(before);
      doc().redo();
      expect(doc().report).toStrictEqual(after);
    };

    expectOneStep(() => doc().addSavedFilter(filter1));
    expect(doc().report.filters).toStrictEqual([filter1]);

    expectOneStep(() => doc().updateSavedFilter("f1", { ...filter1, name: "Exclude North" }));
    expect(doc().report.filters?.[0]?.name).toBe("Exclude North");

    expectOneStep(() => doc().attachFilter({ level: "report" }, "f1"));
    expect(doc().report.filterIds).toEqual(["f1"]);

    expectOneStep(() => doc().attachFilter({ level: "page", pageId: page1Id() }, "f1"));
    expect(doc().report.pages[0]!.filterIds).toEqual(["f1"]);

    expectOneStep(() => doc().attachFilter({ level: "widget", widgetId: "w1" }, "f1"));
    expect((doc().report.pages[0]!.widgets[0] as DataWidget).filterIds).toEqual(["f1"]);

    expectOneStep(() => doc().detachFilter({ level: "widget", widgetId: "w1" }, "f1"));
    expect(doc().report.pages[0]!.widgets[0]).not.toHaveProperty("filterIds");

    expectOneStep(() => doc().detachFilter({ level: "page", pageId: page1Id() }, "f1"));
    expect(doc().report.pages[0]).not.toHaveProperty("filterIds");

    expectOneStep(() => doc().detachFilter({ level: "report" }, "f1"));
    expect(doc().report).not.toHaveProperty("filterIds");

    doc().attachFilter({ level: "report" }, "f1");
    doc().attachFilter({ level: "page", pageId: page1Id() }, "f1");
    doc().attachFilter({ level: "page", pageId: page2Id() }, "f1");
    doc().attachFilter({ level: "widget", widgetId: "w1" }, "f1");
    doc().attachFilter({ level: "widget", widgetId: "w3" }, "f1");

    expectOneStep(() => doc().deleteSavedFilter("f1"));
    expect(doc().report).not.toHaveProperty("filters");
    expect(doc().report).not.toHaveProperty("filterIds");
    expect(doc().report.pages[0]).not.toHaveProperty("filterIds");
    expect(doc().report.pages[1]).not.toHaveProperty("filterIds");
    expect(doc().report.pages[0]!.widgets[0]).not.toHaveProperty("filterIds");
    expect(doc().report.pages[1]!.widgets[0]).not.toHaveProperty("filterIds");
  });

  test("attachFilter and detachFilter ignore unknown ids, duplicates, and decorations without recording an undo step", () => {
    doc().addSavedFilter(filter1);
    const past = doc().history.past.length;

    doc().attachFilter({ level: "report" }, "nonexistent");
    doc().attachFilter({ level: "page", pageId: "no_such_page" }, "f1");
    doc().attachFilter({ level: "widget", widgetId: decoration.id }, "f1");
    doc().detachFilter({ level: "report" }, "f1");
    expect(doc().history.past.length).toBe(past);

    doc().attachFilter({ level: "report" }, "f1");
    expect(doc().history.past.length).toBe(past + 1);
    doc().attachFilter({ level: "report" }, "f1");
    expect(doc().history.past.length).toBe(past + 1);
  });

  test("removeDataSource removes that source's saved filters and all their attachments in one undo step", () => {
    doc().addSavedFilter(filter1);
    doc().addSavedFilter(filter2);
    doc().attachFilter({ level: "report" }, "f1");
    doc().attachFilter({ level: "report" }, "f2");
    doc().attachFilter({ level: "page", pageId: page1Id() }, "f1");
    doc().attachFilter({ level: "page", pageId: page2Id() }, "f1");
    doc().attachFilter({ level: "widget", widgetId: "w2" }, "f1");
    doc().attachFilter({ level: "widget", widgetId: "w2" }, "f2");

    const before = structuredClone(doc().report);
    const pastBefore = doc().history.past.length;

    doc().removeDataSource("ds1");

    expect(doc().history.past.length).toBe(pastBefore + 1);
    expect(doc().report.dataSources.map((d) => d.id)).toEqual(["ds2"]);
    expect(doc().report.filters).toStrictEqual([filter2]);
    expect(doc().report.filterIds).toEqual(["f2"]);
    expect(doc().report.pages[0]).not.toHaveProperty("filterIds");
    expect(doc().report.pages[1]).not.toHaveProperty("filterIds");
    const w2 = doc().report.pages[0]!.widgets.find((w) => w.id === "w2") as DataWidget;
    expect(w2.filterIds).toEqual(["f2"]);

    doc().undo();
    expect(doc().report).toStrictEqual(before);

    doc().redo();
    doc().removeDataSource("ds2");
    expect(doc().report).not.toHaveProperty("filters");
    expect(doc().report).not.toHaveProperty("filterIds");
  });

  test("addSavedFilter with attachTo adds and attaches in a single undo step", () => {
    const before = structuredClone(doc().report);
    const pastBefore = doc().history.past.length;

    doc().addSavedFilter(filter1, { level: "widget", widgetId: "w1" });

    expect(doc().history.past.length).toBe(pastBefore + 1);
    expect(doc().report.filters).toStrictEqual([filter1]);
    expect((doc().report.pages[0]!.widgets[0] as DataWidget).filterIds).toEqual(["f1"]);

    doc().undo();
    expect(doc().report).toStrictEqual(before);

    doc().redo();
    expect(doc().report.filters).toStrictEqual([filter1]);
    expect((doc().report.pages[0]!.widgets[0] as DataWidget).filterIds).toEqual(["f1"]);

    const filterPage: SavedFilter = { ...filter1, id: "f_page", name: "Page filter" };
    const filterReport: SavedFilter = { ...filter2, id: "f_rep", name: "Report filter" };
    doc().addSavedFilter(filterPage, { level: "page", pageId: page1Id() });
    expect(doc().report.pages[0]!.filterIds).toEqual(["f_page"]);
    doc().addSavedFilter(filterReport, { level: "report" });
    expect(doc().report.filterIds).toEqual(["f_rep"]);
  });
});
