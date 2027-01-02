import { beforeEach, describe, expect, it } from "vitest";
import { deleteWidget, nudgeWidget } from "../widgets/actions";
import { decorationPaintOrder } from "../widgets/canvasTools";
import { placeReportControls, widgetsOnPage } from "../widgets/reportControls";
import { useUiStore } from "../ui/store";
import { createEmptyReport, createPage } from "./factory";
import { canvasWidgets, findWidget, isDecoration, reportControls } from "./selectors";
import { parseReport, serializeReport } from "./serialize";
import { useDocumentStore } from "./store";
import type { DataSource, DataWidget, DecorationWidget, Widget } from "./types";

const doc = useDocumentStore.getState;

const source: DataSource = {
  id: "ds1",
  kind: "csv",
  name: "Sales",
  fileName: "sales.csv",
  fields: [
    { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" },
    { id: "rev", sourceName: "rev", name: "Revenue", type: "number", role: "metric" },
  ],
};

const makeChart = (
  id: string,
  layout: { x: number; y: number; w: number; h: number },
  overrides: Partial<DataWidget> = {},
): DataWidget => ({
  id,
  type: "bar",
  dataSourceId: source.id,
  layout,
  query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "rev", agg: "sum" }], filters: [], sort: [] },
  style: {},
  ...overrides,
});

const makeDeco = (
  id: string,
  kind: DecorationWidget["kind"],
  layout: { x: number; y: number; w: number; h: number },
  overrides: Partial<DecorationWidget> = {},
): DecorationWidget => ({
  id,
  kind,
  layout,
  ...overrides,
});

describe("canvas tools store actions & undo", () => {
  let page1Id: string;
  let page2Id: string;

  beforeEach(() => {
    const report = createEmptyReport("Canvas Tools");
    report.dataSources.push(source);
    const p2 = createPage("Page 2");
    report.pages.push(p2);
    page1Id = report.pages[0]!.id;
    page2Id = p2.id;
    report.pages[0]!.widgets = [
      makeChart("c1", { x: 0, y: 0, w: 12, h: 6 }, { style: { title: "Bar 1", showLegend: true, color: "palette:2" } }),
      makeChart("c2", { x: 12, y: 0, w: 12, h: 6 }, { type: "line", style: { title: "Line 1" } }),
      makeDeco("s1", "shape", { x: 0, y: 0, w: 20, h: 10 }, { shape: { form: "rectangle", fill: "accent", border: "border", borderWidth: 2, radius: 4 } }),
      makeDeco("s2", "shape", { x: 4, y: 4, w: 20, h: 10 }),
      makeDeco("t1", "text", { x: 0, y: 0, w: 24, h: 4 }, { text: { blocks: [{ type: "paragraph", runs: [{ text: "Header" }] }], color: "accent", background: "surface" } }),
      makeDeco("t2", "text", { x: 0, y: 12, w: 24, h: 4 }, { text: { blocks: [{ type: "paragraph", runs: [{ text: "Keep this text" }] }] } }),
    ];
    report.pages[1]!.widgets = [
      makeChart("p2_c1", { x: 0, y: 0, w: 24, h: 6 }),
      makeChart("p2_c2", { x: 0, y: 6, w: 24, h: 6 }),
      makeDeco("p2_bg", "shape", { x: 0, y: 0, w: 48, h: 12 }),
    ];
    doc().loadReport(report);
    useUiStore.getState().setMode("edit");
    useUiStore.getState().setActivePage(page1Id);
  });

  it("setDecorationOrder reorders decorations in one undo step and ignores data widgets or no-ops", () => {
    const before = structuredClone(doc().report);
    doc().setDecorationOrder("c1", "front");
    expect(doc().history.past).toHaveLength(0);

    doc().setDecorationOrder("t2", "front");
    expect(doc().history.past).toHaveLength(0);

    doc().setDecorationOrder("s1", "front");
    expect(doc().history.past).toHaveLength(1);
    const decos = doc().report.pages[0]!.widgets.filter(isDecoration);
    expect(decorationPaintOrder(decos).map((d) => d.id)).toEqual(["s2", "t1", "t2", "s1"]);
    expect(parseReport(serializeReport(doc().report)).ok).toBe(true);

    doc().undo();
    expect(doc().report).toStrictEqual(before);
  });

  it("setLocked locks/unlocks multiple widgets in one undo step, and deleteWidget/nudgeWidget skip locked widgets while removeWidget stays plain", () => {
    const before = structuredClone(doc().report);
    doc().setLocked(["c1", "s1"], true);
    expect(doc().history.past).toHaveLength(1);
    expect(findWidget(doc().report, "c1")?.locked).toBe(true);
    expect(findWidget(doc().report, "s1")?.locked).toBe(true);

    doc().setLocked(["c1", "s1"], true);
    expect(doc().history.past).toHaveLength(1);

    useUiStore.getState().selectWidget("c1");
    const lockedSnapshot = structuredClone(doc().report);
    nudgeWidget("c1", 2, 2);
    deleteWidget("c1");
    expect(doc().report).toStrictEqual(lockedSnapshot);
    expect(doc().history.past).toHaveLength(1);
    expect(useUiStore.getState().selectedWidgetId).toBe("c1");

    doc().removeWidget("s1");
    expect(findWidget(doc().report, "s1")).toBeUndefined();
    doc().undo();
    expect(findWidget(doc().report, "s1")?.locked).toBe(true);

    doc().setLocked(["c1", "s1"], false);
    expect(findWidget(doc().report, "c1")).not.toHaveProperty("locked");
    expect(findWidget(doc().report, "s1")).not.toHaveProperty("locked");
    expect(doc().report).toStrictEqual(before);

    nudgeWidget("c1", 2, 0);
    expect(findWidget(doc().report, "c1")?.layout.x).toBe(2);
    deleteWidget("c1");
    expect(findWidget(doc().report, "c1")).toBeUndefined();
  });

  it("groupWidgets and ungroup work in one undo step and refuse invalid groupings", () => {
    expect(doc().groupWidgets(["c1"])).toBeNull();
    expect(doc().groupWidgets(["c1", "c1"])).toBeNull();
    expect(doc().groupWidgets(["c1", "missing"])).toBeNull();
    expect(doc().groupWidgets(["c1", "p2_c1"])).toBeNull();
    expect(doc().history.past).toHaveLength(0);

    const before = structuredClone(doc().report);
    const gid = doc().groupWidgets(["c1", "s1"]);
    expect(gid).toBeTruthy();
    expect(doc().history.past).toHaveLength(1);
    expect(findWidget(doc().report, "c1")?.groupId).toBe(gid);
    expect(findWidget(doc().report, "s1")?.groupId).toBe(gid);
    expect(parseReport(serializeReport(doc().report)).ok).toBe(true);

    doc().removeWidget("s1");
    expect(findWidget(doc().report, "c1")?.groupId).toBeUndefined();
    doc().undo();
    expect(findWidget(doc().report, "c1")?.groupId).toBe(gid);

    doc().ungroup(gid!);
    expect(findWidget(doc().report, "c1")).not.toHaveProperty("groupId");
    expect(findWidget(doc().report, "s1")).not.toHaveProperty("groupId");
    expect(doc().report).toStrictEqual(before);
  });

  it("applyLayouts commits multi-widget positions in one step and never touches other pages", () => {
    const stepsBefore = doc().history.past.length;
    const page2Before = structuredClone(doc().report.pages[1]);

    doc().applyLayouts(page1Id, {
      c1: { x: 2, y: 2, w: 12, h: 6 },
      t1: { x: 0, y: 0, w: 24, h: 8 },
      p2_c1: { x: 30, y: 30, w: 6, h: 6 }, // not on page 1: ignored
    });
    expect(doc().history.past).toHaveLength(stepsBefore + 1);
    expect(findWidget(doc().report, "c1")?.layout).toEqual({ x: 2, y: 2, w: 12, h: 6 });
    expect(findWidget(doc().report, "t1")?.layout.h).toBe(8);
    expect(doc().report.pages[1]).toStrictEqual(page2Before);
  });

  describe("report controls (Show on every page)", () => {
    beforeEach(() => {
      doc().apply((r) => {
        r.pages[0]!.widgets.push(makeChart("dd", { x: 30, y: 0, w: 12, h: 3 }, { type: "dropdown", query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] } }));
      });
      doc().apply((r) => {
        const s = r.pages[0]!.widgets.find((w) => w.id === "s1")!;
        s.groupId = "g1";
        const dd = r.pages[0]!.widgets.find((w) => w.id === "dd")!;
        dd.groupId = "g1";
        dd.locked = true;
      });
    });

    const page = (i: number) => doc().report.pages[i]!;
    const placementOn = (i: number, id = "dd") => placeReportControls(doc().report, page(i)).find((p) => p.control.id === id);
    const stored = () => findWidget(doc().report, "dd") as DataWidget;

    it("Show on every page keeps the control stored on its page at its spot, leaves its group, keeps its lock, in one undo step", () => {
      const before = structuredClone(doc().report);
      doc().setReportControl("dd", null);
      expect(doc().history.past).toHaveLength(3);
      expect(stored().reportControl).toBe(true);
      expect(stored().groupId).toBeUndefined();
      expect(stored().locked).toBe(true);
      expect(findWidget(doc().report, "s1")?.groupId).toBeUndefined();
      expect(page(0).widgets.some((w) => w.id === "dd")).toBe(true);
      expect(reportControls(doc().report).map((w) => w.id)).toEqual(["dd"]);
      expect(placementOn(0)).toMatchObject({ placement: "shared", layout: { x: 30, y: 0, w: 12, h: 3 } });
      expect(placementOn(1)).toMatchObject({ placement: "shared", layout: { x: 30, y: 0, w: 12, h: 3 } });
      expect(widgetsOnPage(doc().report, page(1)).map((w) => w.id)).toContain("dd");
      expect(canvasWidgets(page(1)).map((w) => w.id)).not.toContain("dd");
      expect(parseReport(serializeReport(doc().report)).ok).toBe(true);

      doc().undo();
      expect(doc().report).toStrictEqual(before);
    });

    it("on a page whose widgets take its usual spot it sits at the nearest free spot, and that page's widgets don't move", () => {
      doc().apply((r) => {
        r.pages[1]!.widgets.push(makeChart("p2_c3", { x: 24, y: 0, w: 24, h: 6 }));
      });
      const page2Before = structuredClone(page(1).widgets);
      doc().setReportControl("dd", null);
      expect(page(1).widgets).toStrictEqual(page2Before);
      const placed = placementOn(1)!;
      expect(placed.placement).toBe("fallback");
      const others = canvasWidgets(page(1)).filter((w) => "type" in w);
      expect(others.every((w) => placed.layout.x >= w.layout.x + w.layout.w || placed.layout.y >= w.layout.y + w.layout.h || placed.layout.x + placed.layout.w <= w.layout.x)).toBe(true);
      expect(placementOn(0)!.placement).toBe("shared");
    });

    it("moving it from its usual spot moves it on every page; being pushed aside, or moving it from a fallback spot, only changes that page", () => {
      doc().setReportControl("dd", null);
      doc().setLayouts(page2Id, { dd: { x: 30, y: 12, w: 12, h: 3 } }, { moved: ["dd"] });
      expect(stored().layout).toEqual({ x: 30, y: 12, w: 12, h: 3 });
      expect(placementOn(0)!.layout).toEqual({ x: 30, y: 12, w: 12, h: 3 });
      expect(stored().pageLayouts).toBeUndefined();

      doc().setLayouts(page2Id, { dd: { x: 30, y: 15, w: 12, h: 3 }, p2_c1: { x: 0, y: 0, w: 24, h: 6 } }, { moved: ["p2_c1"] });
      expect(stored().layout).toEqual({ x: 30, y: 12, w: 12, h: 3 });
      expect(stored().pageLayouts).toEqual({ [page2Id]: { x: 30, y: 15, w: 12, h: 3 } });
      expect(placementOn(1)).toMatchObject({ placement: "page", layout: { x: 30, y: 15, w: 12, h: 3 } });

      doc().setLayouts(page2Id, { dd: { x: 24, y: 15, w: 12, h: 3 } }, { moved: ["dd"] });
      expect(stored().layout).toEqual({ x: 30, y: 12, w: 12, h: 3 });
      expect(stored().pageLayouts?.[page2Id]).toEqual({ x: 24, y: 15, w: 12, h: 3 });
      doc().resetReportControlLayout("dd", page2Id);
      expect(stored().pageLayouts).toBeUndefined();
      expect(placementOn(1)!.placement).toBe("shared");
      doc().undo();
      expect(stored().pageLayouts?.[page2Id]).toEqual({ x: 24, y: 15, w: 12, h: 3 });
    });

    it("can be hidden on a page but never on every page, and removing a page drops it from the control's page lists", () => {
      doc().setReportControl("dd", null);
      const shownEverywhere = structuredClone(doc().report);
      doc().setReportControlHidden("dd", page2Id, true);
      expect(stored().hiddenPageIds).toEqual([page2Id]);
      doc().undo();
      expect(doc().report).toStrictEqual(shownEverywhere);
      doc().redo();
      expect(placementOn(1)).toBeUndefined();
      expect(widgetsOnPage(doc().report, page(1)).map((w) => w.id)).not.toContain("dd");
      const steps = doc().history.past.length;
      doc().setReportControlHidden("dd", page1Id, true);
      expect(doc().history.past).toHaveLength(steps);
      doc().setReportControlHidden("dd", page2Id, false);
      expect(stored().hiddenPageIds).toBeUndefined();

      doc().setReportControlHidden("dd", page2Id, true);
      doc().removePage(page2Id);
      expect(stored().hiddenPageIds).toBeUndefined();
      expect(parseReport(serializeReport(doc().report)).ok).toBe(true);
    });

    it("refuses charts and fixed-size lists; turning it off places it on the given page and drops its page fields, in one step", () => {
      doc().setReportControl("c1", null);
      expect((findWidget(doc().report, "c1") as DataWidget).reportControl).toBeUndefined();

      doc().setReportControl("dd", null);
      doc().setReportControlHidden("dd", page1Id, true);
      const before = structuredClone(doc().report);
      doc().setReportControl("dd", { pageId: page2Id, layout: { x: 0, y: 12, w: 12, h: 3 } });
      expect(page(0).widgets.some((w) => w.id === "dd")).toBe(false);
      const moved = page(1).widgets.find((w) => w.id === "dd") as DataWidget;
      expect(moved.reportControl).toBeUndefined();
      expect(moved.hiddenPageIds).toBeUndefined();
      expect(moved.layout).toEqual({ x: 0, y: 12, w: 12, h: 3 });
      doc().undo();
      expect(doc().report).toStrictEqual(before);
    });

    it("nudging a report control at its usual spot moves it everywhere; removing its page keeps it on the others", () => {
      doc().setReportControl("dd", null);
      doc().setLocked(["dd"], false);
      useUiStore.getState().setActivePage(page2Id);
      nudgeWidget("dd", 1, 0);
      nudgeWidget("dd", 1, 0);
      expect(stored().layout).toEqual({ x: 32, y: 0, w: 12, h: 3 });

      doc().removePage(page1Id);
      expect(doc().report.pages).toHaveLength(1);
      expect(reportControls(doc().report).map((w) => w.id)).toEqual(["dd"]);
      expect(page(0).widgets.some((w) => w.id === "c1")).toBe(false);
    });

    it("refuses grouping a report control", () => {
      doc().setReportControl("dd", null);
      expect(doc().groupWidgets(["dd", "c1"])).toBeNull();
    });
  });

  it("pasteStyle patches compatible targets in one undo step and skips incompatible ones", () => {
    const c1 = findWidget(doc().report, "c1")!;
    const before = structuredClone(doc().report);
    const ok = doc().pasteStyle(c1, ["c2", "s1"]);
    expect(ok).toBe(true);
    expect(doc().history.past).toHaveLength(1);
    const c2After = findWidget(doc().report, "c2") as DataWidget;
    expect(c2After.style).toEqual({ title: "Line 1", showLegend: true, color: "palette:2" });
    expect(findWidget(doc().report, "s1")).toStrictEqual(before.pages[0]!.widgets.find((w) => w.id === "s1"));

    const t1 = findWidget(doc().report, "t1")!;
    expect(doc().pasteStyle(t1, ["t2"])).toBe(true);
    const t2After = findWidget(doc().report, "t2") as DecorationWidget;
    expect(t2After.text).toEqual({
      blocks: [{ type: "paragraph", runs: [{ text: "Keep this text" }] }],
      color: "accent",
      background: "surface",
    });

    const steps = doc().history.past.length;
    expect(doc().pasteStyle(c1, ["s1", "t2"])).toBe(false);
    expect(doc().history.past).toHaveLength(steps);

    doc().undo();
    doc().undo();
    expect(doc().report).toStrictEqual(before);
  });

  it("pasteWidgets adds cloned widgets with fresh ids and group ids in one undo step", () => {
    const gid = doc().groupWidgets(["c1", "s1"])!;
    const clipboard: Widget[] = [
      findWidget(doc().report, "c1")!,
      findWidget(doc().report, "s1")!,
    ];
    const before = structuredClone(doc().report);
    const newIds = doc().pasteWidgets(page2Id, clipboard);
    expect(newIds).toHaveLength(2);
    expect(newIds[0]).not.toBe("c1");
    expect(newIds[1]).not.toBe("s1");
    expect(doc().history.past).toHaveLength(2); // 1 for groupWidgets + 1 for pasteWidgets

    const pastedA = findWidget(doc().report, newIds[0]!)!;
    const pastedB = findWidget(doc().report, newIds[1]!)!;
    expect(pastedA.groupId).toBeTruthy();
    expect(pastedA.groupId).toBe(pastedB.groupId);
    expect(pastedA.groupId).not.toBe(gid);
    expect(pastedA.layout.x).toBe(24);
    expect(pastedA.layout.y).toBe(0);
    expect(pastedB.layout).toEqual({ x: 0, y: 0, w: 20, h: 10 });
    expect(parseReport(serializeReport(doc().report)).ok).toBe(true);

    doc().undo();
    expect(doc().report).toStrictEqual(before);
  });

  it("setNavigation and setPageWidth delete default-only layout objects cleanly in one undo step", () => {
    expect(doc().report.layout).toBeUndefined();

    doc().setNavigation("tabs");
    expect(doc().history.past).toHaveLength(0);

    doc().setNavigation("left");
    expect(doc().history.past).toHaveLength(1);
    expect(doc().report.layout).toEqual({ width: "fixed", navigation: "left" });

    doc().setPageWidth("full");
    expect(doc().history.past).toHaveLength(2);
    expect(doc().report.layout).toEqual({ width: "full", navigation: "left" });

    doc().setPageWidth("fixed");
    expect(doc().report.layout).toEqual({ width: "fixed", navigation: "left" });

    doc().setNavigation("tabs");
    expect(doc().report.layout).toBeUndefined();
    expect("layout" in doc().report).toBe(false);

    doc().setPageWidth("full");
    doc().setNavigation("top");
    expect(doc().report.layout).toEqual({ width: "full", navigation: "top" });
    doc().setNavigation("tabs");
    expect(doc().report.layout).toEqual({ width: "full" });
    expect("navigation" in doc().report.layout!).toBe(false);
  });

  it("setPageHidden toggles hidden in one step, refuses hiding the last visible page, and removePage never leaves only hidden pages", () => {
    const before = structuredClone(doc().report);
    doc().setPageHidden(page2Id, true);
    expect(doc().history.past).toHaveLength(1);
    expect(doc().report.pages[1]!.hidden).toBe(true);

    doc().setPageHidden(page1Id, true);
    expect(doc().history.past).toHaveLength(1);
    expect(doc().report.pages[0]!.hidden).toBeUndefined();

    doc().removePage(page1Id);
    expect(doc().report.pages).toHaveLength(1);
    expect(doc().report.pages[0]!.id).toBe(page2Id);
    expect(doc().report.pages[0]!.hidden).toBeUndefined();
    doc().undo();

    doc().setPageHidden(page2Id, false);
    expect(doc().report.pages[1]!).not.toHaveProperty("hidden");
    expect(doc().report).toStrictEqual(before);
  });

  it("keeps control targetWidgetIds clean across delete, removePage, data-source change, copy/paste, and undo", () => {
    const ctl: DataWidget = {
      id: "ctl_scope",
      type: "dropdown",
      dataSourceId: "ds1",
      layout: { x: 0, y: 20, w: 12, h: 3 },
      query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
      style: { showTitle: true },
    };
    const chartP2: DataWidget = {
      id: "chart_p2",
      type: "bar",
      dataSourceId: "ds1",
      layout: { x: 0, y: 0, w: 12, h: 8 },
      query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "rev", agg: "sum" }], filters: [], sort: [] },
      style: { showTitle: true },
    };
    doc().addWidget(page1Id, ctl);
    doc().addWidget(page2Id, chartP2);

    const beforeScope = doc().history.past.length;
    doc().updateWidget(ctl.id, (w) => {
      w.targetWidgetIds = ["c1", "c2", "chart_p2"];
    });
    expect(doc().history.past.length).toBe(beforeScope + 1);

    // Deleting a targeted chart removes only that id; undo restores it.
    doc().removeWidgets(["c2"]);
    expect((doc().report.pages[0]!.widgets.find((w) => w.id === ctl.id) as DataWidget).targetWidgetIds).toEqual(["c1", "chart_p2"]);
    doc().undo();
    expect((doc().report.pages[0]!.widgets.find((w) => w.id === ctl.id) as DataWidget).targetWidgetIds).toEqual(["c1", "c2", "chart_p2"]);

    // Deleting a page prunes targets that lived on that page.
    doc().removePage(page2Id);
    expect((doc().report.pages[0]!.widgets.find((w) => w.id === ctl.id) as DataWidget).targetWidgetIds).toEqual(["c1", "c2"]);

    // Copying control + targeted chart together remaps the pasted control to the pasted chart.
    const copiedCtl = structuredClone(doc().report.pages[0]!.widgets.find((w) => w.id === ctl.id)!);
    const copiedBar = structuredClone(doc().report.pages[0]!.widgets.find((w) => w.id === "c1")!);
    const pastedIds = doc().pasteWidgets(page1Id, [copiedCtl, copiedBar]);
    const pastedCtl = doc().report.pages[0]!.widgets.find((w) => w.id === pastedIds[0]) as DataWidget;
    expect(pastedCtl.targetWidgetIds).toEqual([pastedIds[1], "c2"]);

    // Deleting a target then pasting a stale clipboard snapshot prunes the missing target id.
    doc().removeWidgets(["c2"]);
    const pastedSolo = doc().pasteWidgets(page1Id, [copiedCtl]);
    const soloCtl = doc().report.pages[0]!.widgets.find((w) => w.id === pastedSolo[0]) as DataWidget;
    expect(soloCtl.targetWidgetIds).toEqual(["c1"]);

    // Deleting the last target keeps targetWidgetIds as [] (does not silently widen to all charts).
    doc().removeWidgets(["c1"]);
    expect((doc().report.pages[0]!.widgets.find((w) => w.id === ctl.id) as DataWidget).targetWidgetIds).toEqual([]);

    // Changing a chart's data source prunes it from controls on the old source; changing the control's clears its own.
    doc().undo(); // restore c1
    doc().updateWidget("c1", (w) => {
      w.dataSourceId = "ds_other";
    });
    expect((doc().report.pages[0]!.widgets.find((w) => w.id === ctl.id) as DataWidget).targetWidgetIds).toEqual([]);
    doc().undo();
    doc().updateWidget(ctl.id, (w) => {
      w.dataSourceId = "ds_other";
    });
    expect((doc().report.pages[0]!.widgets.find((w) => w.id === ctl.id) as DataWidget).targetWidgetIds).toBeUndefined();
  });
});
