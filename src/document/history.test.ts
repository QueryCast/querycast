import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canRedo, canUndo, createHistory, pushState, redo, undo, HISTORY_CAP } from "./history";
import { useDocumentStore } from "./store";
import { createEmptyReport } from "./factory";
import type { DataSource, Widget } from "./types";
import { dataWidgetsOf } from "./selectors";

describe("history (pure)", () => {
  it("push / undo / redo", () => {
    let h = createHistory(0);
    h = pushState(h, 1, { now: 0 });
    h = pushState(h, 2, { now: 10_000 });
    expect(h.present).toBe(2);
    expect(canUndo(h)).toBe(true);
    h = undo(h);
    expect(h.present).toBe(1);
    h = undo(h);
    expect(h.present).toBe(0);
    expect(canUndo(h)).toBe(false);
    expect(undo(h)).toBe(h);
    h = redo(h);
    h = redo(h);
    expect(h.present).toBe(2);
    expect(canRedo(h)).toBe(false);
    expect(redo(h)).toBe(h);
  });

  it("ignores no-op pushes, including rebuilt but equal values, so redo survives", () => {
    const h = createHistory({ a: 1 });
    expect(pushState(h, h.present)).toBe(h);
    const withRedo = undo(pushState(h, { a: 2 }));
    expect(pushState(withRedo, { a: 1 })).toBe(withRedo);
  });

  it("clears redo on a new edit", () => {
    let h = createHistory(0);
    h = pushState(h, 1, { now: 0 });
    h = pushState(h, 2, { now: 5000 });
    h = undo(h);
    expect(canRedo(h)).toBe(true);
    h = pushState(h, 9, { now: 9000 });
    expect(canRedo(h)).toBe(false);
    expect(h.present).toBe(9);
    expect(undo(h).present).toBe(1);
  });

  it("coalesces same-key pushes inside the window into one step", () => {
    let h = createHistory("");
    h = pushState(h, "a", { coalesceKey: "t", now: 1000 });
    h = pushState(h, "ab", { coalesceKey: "t", now: 1300 });
    h = pushState(h, "abc", { coalesceKey: "t", now: 1900 }); // 600ms after previous: still merges (sliding window)
    expect(h.past).toEqual([""]);
    expect(undo(h).present).toBe("");
    h = pushState(h, "", { coalesceKey: "t", now: 2000 }); // deleted back to the start: no step left
    expect(h.past).toEqual([]);
    expect(pushState(h, "x", { coalesceKey: "t", now: 2100 }).past).toEqual([""]);
  });

  it("starts a new step when the key differs or the window elapsed", () => {
    let h = createHistory("");
    h = pushState(h, "a", { coalesceKey: "t", now: 1000 });
    h = pushState(h, "ab", { coalesceKey: "t", now: 2000 }); // 1000ms gap > 800
    expect(h.past).toEqual(["", "a"]);
    h = pushState(h, "abc", { coalesceKey: "other", now: 2100 });
    expect(h.past).toEqual(["", "a", "ab"]);
    h = pushState(h, "abcd", { now: 2150 }); // no key never merges
    h = pushState(h, "abcde", { now: 2160 });
    expect(h.past).toHaveLength(5);
  });

  it("does not coalesce across an undo", () => {
    let h = createHistory("");
    h = pushState(h, "a", { coalesceKey: "t", now: 1000 });
    h = undo(h);
    h = pushState(h, "z", { coalesceKey: "t", now: 1100 });
    expect(h.past).toEqual([""]);
    expect(h.present).toBe("z");
    expect(undo(h).present).toBe("");
  });

  it("caps the stack, dropping the oldest", () => {
    let h = createHistory(0);
    for (let i = 1; i <= 5; i++) h = pushState(h, i, { now: i * 10_000, cap: 3 });
    expect(h.past).toEqual([2, 3, 4]);
    expect(h.present).toBe(5);
    let big = createHistory(0);
    for (let i = 1; i <= HISTORY_CAP + 50; i++) big = pushState(big, i, { now: i * 10_000 });
    expect(big.past).toHaveLength(HISTORY_CAP);
    expect(big.past[0]).toBe(50);
  });
});

const ds = (id: string): DataSource => ({
  id,
  name: id,
  kind: "csv",
  fileName: `${id}.csv`,
  fields: [{ id: "a", sourceName: "A", name: "A", type: "text", role: "dimension" }],
});

const widget = (id: string, dataSourceId = "s1"): Widget => ({
  id,
  type: "bar",
  dataSourceId,
  layout: { x: 0, y: 0, w: 4, h: 4 },
  query: { dimensions: [], metrics: [], filters: [], sort: [] },
  style: {},
});

describe("document store", () => {
  const s = () => useDocumentStore.getState();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
    s().loadReport(createEmptyReport("Test"));
  });
  afterEach(() => vi.useRealTimers());

  it("undo/redo of a basic edit", () => {
    s().addDataSource(ds("s1"));
    expect(s().report.dataSources).toHaveLength(1);
    expect(s().canUndo).toBe(true);
    s().undo();
    expect(s().report.dataSources).toHaveLength(0);
    expect(s().canRedo).toBe(true);
    s().redo();
    expect(s().report.dataSources).toHaveLength(1);
  });

  it("typing a title is one undo step; a pause starts a new one", () => {
    for (const t of ["T", "Ta", "Tak", "Take"]) {
      s().setReportName(t);
      vi.advanceTimersByTime(100);
    }
    expect(s().report.name).toBe("Take");
    vi.advanceTimersByTime(1000);
    s().setReportName("Takeoff");
    s().undo();
    expect(s().report.name).toBe("Take");
    s().undo();
    expect(s().report.name).toBe("Test");
    expect(s().canUndo).toBe(false);
  });

  it("loadReport resets history", () => {
    s().setReportName("x");
    s().loadReport(createEmptyReport("Fresh"));
    expect(s().canUndo).toBe(false);
    expect(s().canRedo).toBe(false);
    expect(s().report.name).toBe("Fresh");
  });

  it("redo is cleared by a new edit", () => {
    s().setReportName("one");
    vi.advanceTimersByTime(2000);
    s().setReportName("two");
    s().undo();
    expect(s().canRedo).toBe(true);
    vi.advanceTimersByTime(2000);
    s().setReportName("three");
    expect(s().canRedo).toBe(false);
  });

  it("no-op recipes are not recorded", () => {
    s().apply(() => {});
    expect(s().canUndo).toBe(false);
    s().updateField("nope", "nope", { name: "x" });
    expect(s().canUndo).toBe(false);
  });

  it("updateField clears keys patched to undefined and coalesces with a key", () => {
    s().addDataSource(ds("s1"));
    vi.advanceTimersByTime(2000);
    s().updateField("s1", "a", { type: "date", dateFormat: "%d/%m/%Y" });
    vi.advanceTimersByTime(2000);
    s().updateField("s1", "a", { dateFormat: undefined });
    expect("dateFormat" in s().report.dataSources[0]!.fields[0]!).toBe(false);
    for (const n of ["N", "Na", "Nam"]) {
      s().updateField("s1", "a", { name: n }, { coalesceKey: "f:a:name" });
      vi.advanceTimersByTime(50);
    }
    s().undo();
    expect(s().report.dataSources[0]!.fields[0]!.name).toBe("A");
  });

  it("setLayouts is a single undo step and ignores unknown ids", () => {
    s().addPage();
    const pageId = s().report.pages[0]!.id;
    vi.advanceTimersByTime(2000);
    s().addWidget(pageId, widget("w1"));
    vi.advanceTimersByTime(2000);
    s().addWidget(pageId, widget("w2"));
    vi.advanceTimersByTime(2000);
    s().setLayouts(pageId, {
      w1: { x: 1, y: 1, w: 2, h: 2 },
      w2: { x: 5, y: 5, w: 3, h: 3 },
      ghost: { x: 0, y: 0, w: 1, h: 1 },
    });
    const widgets = () => s().report.pages[0]!.widgets;
    expect(widgets()[0]!.layout).toEqual({ x: 1, y: 1, w: 2, h: 2 });
    expect(widgets()[1]!.layout).toEqual({ x: 5, y: 5, w: 3, h: 3 });
    s().undo();
    expect(widgets()[0]!.layout).toEqual({ x: 0, y: 0, w: 4, h: 4 });
    expect(widgets()[1]!.layout).toEqual({ x: 0, y: 0, w: 4, h: 4 });
    expect(widgets()).toHaveLength(2);
  });

  it("updateWidget coalesces by key; removeDataSource removes its widgets in one step", () => {
    const pageId = s().report.pages[0]!.id;
    s().addDataSource(ds("s1"));
    s().addWidget(pageId, widget("w1"));
    s().addWidget(pageId, widget("w2", "other"));
    vi.advanceTimersByTime(2000);
    for (const t of ["a", "ab", "abc"]) {
      s().updateWidget("w1", (w) => void (w.style.title = t), "title");
      vi.advanceTimersByTime(100);
    }
    s().undo();
    expect(dataWidgetsOf(s().report.pages[0]!)[0]!.style.title).toBeUndefined();
    vi.advanceTimersByTime(2000);
    s().removeDataSource("s1");
    expect(s().report.dataSources).toHaveLength(0);
    expect(s().report.pages[0]!.widgets.map((w) => w.id)).toEqual(["w2"]);
    s().undo();
    expect(s().report.dataSources).toHaveLength(1);
    expect(s().report.pages[0]!.widgets.map((w) => w.id)).toEqual(["w1", "w2"]);
  });

  it("pages: add / rename / remove (never the last one)", () => {
    const first = s().report.pages[0]!.id;
    const second = s().addPage("Second");
    expect(s().report.pages.map((p) => p.name)).toEqual(["Page 1", "Second"]);
    s().renamePage(second, "Renamed");
    s().removePage(second);
    s().removePage(first); // last page: ignored
    expect(s().report.pages).toHaveLength(1);
    expect(s().report.pages[0]!.id).toBe(first);
  });

  it("a row count refresh is not an undo step and survives undo and redo", () => {
    s().addDataSource({ ...ds("s1"), rowCount: 10 });
    s().setReportName("Renamed");
    const before = s().history.past.length;
    s().setDataSourceRowCount("s1", 25);
    expect(s().report.dataSources[0]!.rowCount).toBe(25);
    expect(s().history.past).toHaveLength(before);
    expect(s().canRedo).toBe(false);
    s().undo(); // undoes the rename, not the refresh
    expect(s().report.name).toBe("Test");
    expect(s().report.dataSources[0]!.rowCount).toBe(25);
    s().redo();
    expect(s().report.dataSources[0]!.rowCount).toBe(25);
    s().undo();
    s().undo(); // removes the source; redoing brings it back with the fresh count
    s().redo();
    expect(s().report.dataSources[0]!.rowCount).toBe(25);
  });

  it("a data snapshot reference is not an undo step either, and survives undo and redo", () => {
    const snapshot = { hash: "cd".repeat(32), rowCount: 10, createdAt: "2026-11-25T10:00:00.000Z" };
    s().addDataSource({ ...ds("s1"), rowCount: 10 });
    s().setReportName("Renamed");
    const before = s().history.past.length;
    s().setDataSourceSnapshot("s1", snapshot);
    expect(s().report.dataSources[0]!.snapshot).toEqual(snapshot);
    expect(s().history.past).toHaveLength(before);
    s().undo();
    expect(s().report.dataSources[0]!.snapshot).toEqual(snapshot);
    s().undo(); // removes the source; redoing brings it back with its snapshot
    s().redo();
    expect(s().report.dataSources[0]!.snapshot).toEqual(snapshot);
    s().setDataSourceSnapshot("s1", undefined);
    expect(s().report.dataSources[0]!.snapshot).toBeUndefined();
  });

  it("ignores a row count refresh for an unknown source or an unchanged count", () => {
    s().addDataSource({ ...ds("s1"), rowCount: 10 });
    const report = s().report;
    s().setDataSourceRowCount("nope", 5);
    s().setDataSourceRowCount("s1", 10);
    expect(s().report).toBe(report);
  });

  it("history is capped at 200 steps", () => {
    for (let i = 0; i < 260; i++) {
      s().apply((r) => void (r.name = `n${i}`));
    }
    let steps = 0;
    while (s().canUndo) {
      s().undo();
      steps++;
    }
    expect(steps).toBe(HISTORY_CAP);
  });
});
