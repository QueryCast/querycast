import { beforeEach, describe, expect, it } from "vitest";
import { MAX_NAMED_PERIODS } from "../query/namedPeriods";
import { createEmptyReport } from "./factory";
import { mergeReports } from "./merge";
import { parseReport, serializeReport } from "./serialize";
import { useDocumentStore } from "./store";
import type { DataWidget, Report, WidgetLayout } from "./types";

const chart = (id: string, layout: WidgetLayout, title = id): DataWidget => ({
  id,
  type: "scorecard",
  dataSourceId: "ds1",
  layout,
  query: { dimensions: [], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
  style: { title },
});

const base: Report = {
  ...createEmptyReport(),
  id: "r1",
  name: "Sales",
  dataSources: [{ id: "ds1", name: "Orders", kind: "csv", fileName: "orders.csv", fields: [{ id: "f1", sourceName: "f1", name: "Region", type: "text", role: "dimension" }] }],
  pages: [
    { id: "p1", name: "One", widgets: [chart("a", { x: 0, y: 0, w: 12, h: 6 }), chart("b", { x: 12, y: 0, w: 12, h: 6 })] },
    { id: "p2", name: "Two", widgets: [chart("c", { x: 0, y: 0, w: 12, h: 6 })] },
  ],
};

const edit = (recipe: (report: Report) => void, from = base): Report => {
  const next = structuredClone(from);
  recipe(next);
  return next;
};
const widget = (report: Report, id: string) => report.pages.flatMap((page) => page.widgets).find((w) => w.id === id) as DataWidget | undefined;
const titled = (id: string, title: string) => (report: Report) => void (widget(report, id)!.style.title = title);

describe("mergeReports", () => {
  it("keeps edits to different things from both sides", () => {
    const local = edit((r) => {
      titled("a", "Mine")(r);
      r.pages[1]!.name = "Second";
      r.dataSources[0]!.fields[0]!.name = "Area";
    });
    const remote = edit((r) => {
      titled("b", "Theirs")(r);
      r.pages.push({ id: "p3", name: "Three", widgets: [] });
      r.dataSources[0]!.fields.push({ id: "f2", sourceName: "", name: "Margin", type: "number", role: "metric", formula: "1" });
    });
    const { report, conflicts } = mergeReports(base, local, remote);
    expect(conflicts).toEqual([]);
    expect([widget(report, "a")!.style.title, widget(report, "b")!.style.title]).toEqual(["Mine", "Theirs"]);
    expect(report.pages.map((page) => page.name)).toEqual(["One", "Second", "Three"]);
    expect(report.dataSources[0]!.fields.map((field) => field.name)).toEqual(["Area", "Margin"]);
  });

  it("merges moving a chart with editing it", () => {
    const { report, conflicts } = mergeReports(base, edit((r) => void (widget(r, "a")!.layout.y = 20)), edit(titled("a", "Theirs")));
    expect(conflicts).toEqual([]);
    expect(widget(report, "a")).toMatchObject({ layout: { y: 20 }, style: { title: "Theirs" } });
  });

  it("reports what both sides changed, resolved to the preferred side and merging the rest", () => {
    const local = edit(titled("a", "Mine"));
    const remote = edit((r) => {
      titled("a", "Theirs")(r);
      titled("b", "Theirs")(r);
    });
    for (const [prefer, title] of [["local", "Mine"], ["remote", "Theirs"]] as const) {
      const { report, conflicts } = mergeReports(base, local, remote, prefer);
      expect(conflicts).toEqual([{ kind: "widget", id: "a" }]);
      expect([widget(report, "a")!.style.title, widget(report, "b")!.style.title]).toEqual([title, "Theirs"]);
    }
  });

  it("asks when both sides put the pages in a different order, and keeps the preferred one", () => {
    const three = edit((r) => void r.pages.push({ id: "p3", name: "Three", widgets: [] }));
    const ordered = (...ids: string[]) => edit((r) => void (r.pages = ids.map((id) => r.pages.find((page) => page.id === id)!)), three);
    const [local, remote] = [ordered("p2", "p1", "p3"), ordered("p1", "p3", "p2")];
    const orderOf = (prefer: "local" | "remote") => mergeReports(three, local, remote, prefer).report.pages.map((page) => page.id);
    expect(mergeReports(three, local, remote).conflicts).toEqual([{ kind: "setting", id: "pageOrder" }]);
    expect([orderOf("local"), orderOf("remote")]).toEqual([["p2", "p1", "p3"], ["p1", "p3", "p2"]]);
    expect(mergeReports(three, three, remote).conflicts).toEqual([]);
  });

  it("asks when one side removed what the other edited", () => {
    const removed = edit((r) => void r.pages[0]!.widgets.shift());
    expect(mergeReports(base, removed, edit(titled("a", "Theirs")))).toMatchObject({ conflicts: [{ kind: "widget", id: "a" }] });
    const noPage = edit((r) => void r.pages.pop());
    const added = edit((r) => void r.pages[1]!.widgets.push(chart("d", { x: 20, y: 0, w: 12, h: 6 })));
    const kept = mergeReports(base, noPage, added, "remote");
    expect(kept.conflicts).toEqual([{ kind: "page", id: "p2" }]);
    expect(kept.report.pages[1]!.widgets.map((w) => w.id)).toEqual(["c", "d"]);
    expect(mergeReports(base, noPage, added, "local").report.pages.map((page) => page.id)).toEqual(["p1"]);
  });

  it("moves an arriving chart off a spot this side has since used", () => {
    const spot = { x: 24, y: 0, w: 12, h: 6 };
    const { report } = mergeReports(base, edit((r) => void r.pages[0]!.widgets.push(chart("mine", spot))), edit((r) => void r.pages[0]!.widgets.push(chart("theirs", spot))));
    expect(widget(report, "mine")!.layout).toEqual(spot);
    expect(widget(report, "theirs")!.layout).toEqual({ ...spot, x: 36 });
  });

  it("keeps a source the other side removed while a new chart uses it", () => {
    const removed = edit((r) => {
      r.dataSources = [];
      for (const page of r.pages) page.widgets = [];
    });
    const { report } = mergeReports(base, edit((r) => void r.pages[0]!.widgets.push(chart("new", { x: 0, y: 30, w: 12, h: 6 }))), removed);
    expect(widget(report, "new")).toBeDefined();
    expect(report.dataSources.map((source) => source.id)).toEqual(["ds1"]);
  });

  it("takes the newer data of a source without asking", () => {
    const withData = (createdAt: string) => edit((r) => void Object.assign(r.dataSources[0]!, { snapshot: { hash: createdAt, rowCount: 1, createdAt }, rowCount: 1 }));
    const { report, conflicts } = mergeReports(base, withData("2026-01-02"), withData("2026-01-01"));
    expect(conflicts).toEqual([]);
    expect(report.dataSources[0]!.snapshot!.createdAt).toBe("2026-01-02");
  });

  it("undoes one change and keeps later edits", () => {
    const after = edit((r) => {
      titled("a", "AI")(r);
      r.pages[0]!.widgets.push(chart("ai", { x: 24, y: 0, w: 12, h: 6 }));
    });
    const current = edit(titled("b", "Later"), after);
    const { report, conflicts } = mergeReports(after, current, base);
    expect(conflicts).toEqual([]);
    expect(report).toEqual(edit(titled("b", "Later")));
  });
});

describe("a merged report", () => {
  const control = (id: string, extra: Partial<DataWidget>): DataWidget => ({ ...chart(id, { x: 0, y: 30, w: 6, h: 2 }), type: "dropdown", query: { dimensions: [{ fieldId: "f1" }], metrics: [], filters: [], sort: [] }, ...extra });
  const from = edit((r) => {
    r.dataSources[0]!.fields.push({ id: "margin", sourceName: "", name: "Margin", type: "number", role: "metric", formula: "sum([@rate])" });
    r.dataSources[0]!.parameters = [{ id: "rate", name: "Rate", type: "number", defaultValue: 1 }, { id: "goal", name: "Goal", type: "number", defaultValue: 1 }];
    r.pages[0]!.widgets.push(control("everywhere", { reportControl: true }));
    r.filters = ["f", "g"].map((id) => ({ id, name: id, dataSourceId: "ds1", mode: "include", match: "all", conditions: [{ fieldId: "f1", op: "contains", value: "x" }] }));
  });
  const period = (id: string) => ({ id, name: id === "mine" ? "Campaign" : "campaign", from: "2026-01-01", to: "2026-01-31" });

  it("can always be saved, whatever one side removed while the other used it", () => {
    const local = edit((r) => {
      r.dataSources[0]!.fields.pop();
      delete r.dataSources[0]!.parameters;
      r.pages.pop();
      r.namedPeriods = [period("mine")];
      r.filters![0]!.name = "North";
    }, from);
    const remote = edit((r) => {
      widget(r, "a")!.query.metrics = [{ fieldId: "margin" }];
      r.pages[0]!.widgets.push(control("goal", { type: "parameter", parameterId: "goal", query: { dimensions: [], metrics: [], filters: [], sort: [] } }));
      Object.assign(widget(r, "everywhere")!, { hiddenPageIds: ["p1"], pageLayouts: { p2: { x: 0, y: 0, w: 6, h: 2 } } });
      r.namedPeriods = [period("theirs")];
      r.filters![1]!.name = "north";
    }, from);
    for (const [mine, theirs] of [[local, remote], [remote, local]] as const) {
      const { report } = mergeReports(from, mine, theirs);
      const read = parseReport(serializeReport(report));
      expect(read.ok ? null : read.error).toBeNull();
      expect(report.dataSources[0]!.fields.map((field) => field.id)).toContain("margin");
      expect(report.namedPeriods!.map((p) => p.name)).toEqual(expect.arrayContaining([mine.namedPeriods![0]!.name]));
    }
  });

  it("keeps the dates of a period that no longer fits once both sides added some", () => {
    const full = edit((r) => void (r.namedPeriods = Array.from({ length: MAX_NAMED_PERIODS - 1 }, (_, i) => ({ ...period(`p${i}`), name: `P${i}` }))));
    const using = (id: string, widgetId: string) => edit((r) => {
      r.namedPeriods!.push(period(id));
      widget(r, widgetId)!.dateRange = { kind: "named", periodId: id };
    }, full);
    const { report, conflicts } = mergeReports(full, using("mine", "a"), using("theirs", "b"));
    expect(parseReport(serializeReport(report)).ok).toBe(true);
    expect(conflicts).toEqual([{ kind: "setting", id: "namedPeriods" }]);
    expect([widget(report, "a")!.dateRange, widget(report, "b")!.dateRange]).toEqual([{ kind: "named", periodId: "mine" }, { kind: "fixed", from: "2026-01-01", to: "2026-01-31" }]);
  });

  it("prunes deleted targets from a control's targetWidgetIds during merge", () => {
    const withCtl = edit((r) => {
      r.pages[0]!.widgets.push(control("pick", { targetWidgetIds: ["a", "b"] }));
    });
    const local = edit((r) => {
      r.pages[0]!.widgets = r.pages[0]!.widgets.filter((w) => w.id !== "b");
    }, withCtl);
    const remote = edit((r) => {
      widget(r, "pick")!.style.title = "Region filter";
    }, withCtl);
    const { report } = mergeReports(withCtl, local, remote);
    expect(parseReport(serializeReport(report)).ok).toBe(true);
    expect(widget(report, "pick")!.targetWidgetIds).toEqual(["a"]);
  });
});

describe("taking in another save", () => {
  const store = useDocumentStore.getState;
  beforeEach(() => store().loadReport(base));

  it("keeps undo and redo to this person's own edits", () => {
    store().updateWidget("a", (w) => void (w.style.title = "Mine"));
    const epoch = store().loadEpoch;
    const remote = edit(titled("b", "Theirs"));
    store().takeInRemote(base, remote, mergeReports(base, store().report, remote).report);
    expect(store().loadEpoch).toBe(epoch);
    store().undo();
    expect([widget(store().report, "a")!.style.title, widget(store().report, "b")!.style.title]).toEqual(["a", "Theirs"]);
    store().redo();
    expect([widget(store().report, "a")!.style.title, widget(store().report, "b")!.style.title]).toEqual(["Mine", "Theirs"]);
  });

  it("drops a step the other save replaced, so undo never does nothing", () => {
    store().updateWidget("a", (w) => void (w.style.title = "Mine"));
    const saved = store().report;
    const remote = edit(titled("a", "Theirs"), saved);
    store().takeInRemote(saved, remote, remote);
    expect(store().canUndo).toBe(false);
  });
});
