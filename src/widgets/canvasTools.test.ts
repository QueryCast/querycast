import { describe, expect, it } from "vitest";
import type { DataWidget, DecorationWidget, Widget, WidgetLayout } from "../document/types";
import {
  alignLayouts,
  alignmentGuides,
  copyableStyle,
  dataOverlaps,
  decorationPaintOrder,
  distributeLayouts,
  moveGroup,
  pasteStyle,
  pasteWidgets,
  rectsOverlap,
  reorderDecoration,
  summarizeSelection,
  validateGrouping,
} from "./canvasTools";

const rect = (x: number, y: number, w: number, h: number): WidgetLayout => ({ x, y, w, h });

const makeChart = (
  id: string,
  layout: WidgetLayout,
  overrides: Partial<DataWidget> = {},
): DataWidget => ({
  id,
  type: "bar",
  dataSourceId: "ds1",
  layout,
  query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "rev", agg: "sum" }], filters: [], sort: [] },
  style: {},
  ...overrides,
});

const makeDeco = (
  id: string,
  kind: DecorationWidget["kind"],
  layout: WidgetLayout,
  overrides: Partial<DecorationWidget> = {},
): DecorationWidget => ({
  id,
  kind,
  layout,
  ...overrides,
});

describe("decorationPaintOrder & reorderDecoration", () => {
  it("draws shapes and lines behind text and images by default, preserving array order", () => {
    const decos = [
      makeDeco("t1", "text", rect(0, 0, 10, 4)),
      makeDeco("s1", "shape", rect(0, 0, 10, 4)),
      makeDeco("i1", "image", rect(0, 0, 10, 4)),
      makeDeco("l1", "line", rect(0, 0, 10, 2)),
      makeDeco("s2", "shape", rect(0, 0, 10, 4)),
    ];
    expect(decorationPaintOrder(decos).map((d) => d.id)).toEqual(["s1", "l1", "s2", "t1", "i1"]);
  });

  it("honours explicit z values across decoration kinds", () => {
    const decos = [
      makeDeco("t1", "text", rect(0, 0, 10, 4), { z: -1 }),
      makeDeco("s1", "shape", rect(0, 0, 10, 4), { z: 5 }),
      makeDeco("l1", "line", rect(0, 0, 10, 2)), // default 0
      makeDeco("i1", "image", rect(0, 0, 10, 4)), // default 1
    ];
    expect(decorationPaintOrder(decos).map((d) => d.id)).toEqual(["t1", "l1", "i1", "s1"]);
  });

  it("reorders front, forward, backward and back, normalising to small integers", () => {
    const decos = [
      makeDeco("a", "shape", rect(0, 0, 10, 4)),
      makeDeco("b", "shape", rect(0, 0, 10, 4)),
      makeDeco("c", "text", rect(0, 0, 10, 4)),
    ];
    const applyZ = (list: DecorationWidget[], changes: Record<string, number>) =>
      list.map((d) => (changes[d.id] !== undefined ? { ...d, z: changes[d.id] } : d));

    const toFront = reorderDecoration(decos, "a", "front");
    expect(toFront).toEqual({ b: 0, c: 1, a: 2 });
    const afterFront = applyZ(decos, toFront);
    expect(decorationPaintOrder(afterFront).map((d) => d.id)).toEqual(["b", "c", "a"]);

    expect(reorderDecoration(afterFront, "a", "front")).toEqual({});
    expect(reorderDecoration(afterFront, "a", "forward")).toEqual({});

    const back1 = reorderDecoration(afterFront, "a", "backward");
    expect(back1).toEqual({ a: 1, c: 2 });
    const afterBack1 = applyZ(afterFront, back1);
    expect(decorationPaintOrder(afterBack1).map((d) => d.id)).toEqual(["b", "a", "c"]);

    const fwd1 = reorderDecoration(afterBack1, "b", "forward");
    expect(fwd1).toEqual({ a: 0, b: 1 });
    const afterFwd1 = applyZ(afterBack1, fwd1);
    expect(decorationPaintOrder(afterFwd1).map((d) => d.id)).toEqual(["a", "b", "c"]);

    const toBack = reorderDecoration(afterFwd1, "c", "back");
    expect(toBack).toEqual({ c: 0, a: 1, b: 2 });
    const afterBack = applyZ(afterFwd1, toBack);
    expect(decorationPaintOrder(afterBack).map((d) => d.id)).toEqual(["c", "a", "b"]);

    expect(reorderDecoration(afterBack, "c", "back")).toEqual({});
    expect(reorderDecoration(afterBack, "c", "backward")).toEqual({});
  });

  it("normalises large/duplicate z values and returns {} for unknown or lone decorations", () => {
    const decos = [
      makeDeco("a", "shape", rect(0, 0, 10, 4), { z: 100 }),
      makeDeco("b", "shape", rect(0, 0, 10, 4), { z: 100 }),
    ];
    expect(reorderDecoration(decos, "a", "forward")).toEqual({ b: 0, a: 1 });
    expect(reorderDecoration(decos, "missing", "front")).toEqual({});
    expect(reorderDecoration([decos[0]!], "a", "front")).toEqual({});
  });
});

describe("rectsOverlap & dataOverlaps", () => {
  it("treats touching edges as non-overlapping and intersecting areas as overlapping", () => {
    expect(rectsOverlap(rect(0, 0, 10, 6), rect(10, 0, 10, 6))).toBe(false);
    expect(rectsOverlap(rect(0, 0, 10, 6), rect(0, 6, 10, 6))).toBe(false);
    expect(rectsOverlap(rect(0, 0, 10, 6), rect(9, 5, 10, 6))).toBe(true);
  });

  it("checks overlap only among dataIds and ignores decorations", () => {
    const layouts = {
      c1: rect(0, 0, 12, 8),
      c2: rect(12, 0, 12, 8),
      bg: rect(0, 0, 24, 12),
    };
    expect(dataOverlaps(layouts, new Set(["c1", "c2"]))).toBe(false);
    expect(dataOverlaps({ ...layouts, c2: rect(10, 0, 12, 8) }, ["c1", "c2"])).toBe(true);
    expect(dataOverlaps(layouts, new Set(["c1"]))).toBe(false);
  });
});

describe("moveGroup", () => {
  const widgets: Widget[] = [
    makeChart("c1", rect(4, 4, 12, 6)),
    makeChart("c2", rect(16, 4, 12, 6)),
    makeDeco("s1", "shape", rect(2, 2, 28, 10)),
    makeChart("other", rect(32, 4, 12, 6)),
  ];

  it("moves every member by (dx, dy) when inside the grid and clear of other data widgets", () => {
    const moved = moveGroup(widgets, ["c1", "s1"], 0, 10);
    expect(moved).toEqual({
      c1: rect(4, 14, 12, 6),
      s1: rect(2, 12, 28, 10),
    });
  });

  it("allows decoration members to overlap non-member data widgets", () => {
    expect(moveGroup(widgets, ["s1"], 10, 0)).toEqual({
      s1: rect(12, 2, 28, 10),
    });
  });

  it("returns null when any member would leave the grid bounds", () => {
    expect(moveGroup(widgets, ["c1", "s1"], -3, 0)).toBeNull(); // s1.x = -1
    expect(moveGroup(widgets, ["c1", "s1"], 0, -3)).toBeNull(); // s1.y = -1
    expect(moveGroup(widgets, ["c1", "s1"], 20, 0, 48)).toBeNull(); // s1.x + s1.w = 50 > 48
  });

  it("returns null when a data member would overlap a non-member data widget", () => {
    expect(moveGroup(widgets, ["c1", "c2"], 5, 0)).toBeNull();
  });

  it("returns {} when no matching members exist", () => {
    expect(moveGroup(widgets, ["missing"], 2, 2)).toEqual({});
  });
});

describe("alignmentGuides", () => {
  it("marks only edges and centres that line up exactly, including half-unit centres", () => {
    expect(alignmentGuides(rect(0, 10, 12, 8), [rect(0, 0, 12, 8)])).toEqual([
      { axis: "x", at: 0 },
      { axis: "x", at: 6 },
      { axis: "x", at: 12 },
    ]);
    expect(alignmentGuides(rect(13, 20, 3, 5), [rect(10, 20, 9, 6)])).toEqual([
      { axis: "x", at: 14.5 },
      { axis: "y", at: 20 },
    ]);
    expect(alignmentGuides(rect(11, 0, 8, 6), [rect(10, 20, 12, 8)])).toEqual([]);
  });
});

describe("alignLayouts & distributeLayouts", () => {
  it("aligns left, center, right, top, middle and bottom when no data widgets overlap", () => {
    const stacked = {
      a: rect(2, 0, 10, 6),
      b: rect(8, 8, 14, 6),
    };
    const dataIds = new Set(["a", "b"]);
    expect(alignLayouts(stacked, ["a", "b"], "left", dataIds)).toEqual({
      a: rect(2, 0, 10, 6),
      b: rect(2, 8, 14, 6),
    });
    expect(alignLayouts(stacked, ["a", "b"], "right", dataIds)).toEqual({
      a: rect(12, 0, 10, 6),
      b: rect(8, 8, 14, 6),
    });
    expect(alignLayouts(stacked, ["a", "b"], "center", dataIds)).toEqual({
      a: rect(7, 0, 10, 6),
      b: rect(5, 8, 14, 6),
    });

    const sideBySide = {
      a: rect(0, 2, 10, 6),
      b: rect(12, 6, 10, 10),
    };
    expect(alignLayouts(sideBySide, ["a", "b"], "top", dataIds)).toEqual({
      a: rect(0, 2, 10, 6),
      b: rect(12, 2, 10, 10),
    });
    expect(alignLayouts(sideBySide, ["a", "b"], "bottom", dataIds)).toEqual({
      a: rect(0, 10, 10, 6),
      b: rect(12, 6, 10, 10),
    });
    expect(alignLayouts(sideBySide, ["a", "b"], "middle", dataIds)).toEqual({
      a: rect(0, 6, 10, 6),
      b: rect(12, 4, 10, 10),
    });
  });

  it("refuses alignment when data widgets would overlap, but allows decorations to overlap", () => {
    const sideBySide = {
      a: rect(0, 0, 10, 6),
      b: rect(12, 0, 10, 6),
    };
    expect(alignLayouts(sideBySide, ["a", "b"], "left", new Set(["a", "b"]))).toBeNull();
    const withBlocker = {
      a: rect(0, 0, 10, 6),
      b: rect(14, 8, 10, 6),
      blocker: rect(0, 8, 10, 6),
    };
    expect(alignLayouts(withBlocker, ["a", "b"], "left", (id) => id !== "deco")).toBeNull();
    expect(alignLayouts(sideBySide, ["a", "b"], "left", new Set())).toEqual({
      a: rect(0, 0, 10, 6),
      b: rect(0, 0, 10, 6),
    });
    expect(alignLayouts(sideBySide, ["a"], "left", new Set(["a", "b"]))).toEqual({});
  });

  it("distributes 3+ widgets horizontally and vertically with deterministic integer gaps", () => {
    const horiz = {
      a: rect(0, 0, 4, 6),
      b: rect(5, 0, 4, 6),
      c: rect(20, 0, 4, 6),
    };
    expect(distributeLayouts(horiz, ["c", "a", "b"], "horizontal", new Set(["a", "b", "c"]))).toEqual({
      a: rect(0, 0, 4, 6),
      b: rect(10, 0, 4, 6),
      c: rect(20, 0, 4, 6),
    });

    // Non-divisible gap: 4 widgets of width 4 across x=0..24 => totalGap=8 across 3 gaps -> [3, 2, 3]
    const four = {
      a: rect(0, 0, 4, 6),
      b: rect(4, 0, 4, 6),
      c: rect(8, 0, 4, 6),
      d: rect(20, 0, 4, 6),
    };
    expect(distributeLayouts(four, ["a", "b", "c", "d"], "horizontal", new Set(["a", "b", "c", "d"]))).toEqual({
      a: rect(0, 0, 4, 6),
      b: rect(7, 0, 4, 6),
      c: rect(13, 0, 4, 6),
      d: rect(20, 0, 4, 6),
    });

    const vert = {
      a: rect(0, 0, 10, 4),
      b: rect(0, 5, 10, 4),
      c: rect(0, 18, 10, 4),
    };
    expect(distributeLayouts(vert, ["a", "b", "c"], "vertical", new Set(["a", "b", "c"]))).toEqual({
      a: rect(0, 0, 10, 4),
      b: rect(0, 9, 10, 4),
      c: rect(0, 18, 10, 4),
    });

    expect(distributeLayouts(horiz, ["a", "b"], "horizontal", new Set(["a", "b"]))).toEqual({});
  });

  it("refuses distribute when the moved widget would overlap an unselected data widget", () => {
    const layouts = {
      a: rect(0, 0, 4, 6),
      b: rect(5, 0, 4, 6),
      c: rect(20, 0, 4, 6),
      blocker: rect(10, 0, 4, 6),
    };
    expect(distributeLayouts(layouts, ["a", "b", "c"], "horizontal", new Set(["a", "b", "c", "blocker"]))).toBeNull();
  });
});

describe("copyableStyle & pasteStyle", () => {
  it("copies chart style minus title, keeping field-bound rules only for the same chart type", () => {
    const src = makeChart("src", rect(0, 0, 12, 8), {
      type: "bar",
      style: {
        title: "Source Title",
        showLegend: true,
        legendPosition: "bottom",
        color: "palette:2",
        conditionalFormatting: [
          { kind: "metric", target: "cell", field: { fieldId: "rev", agg: "sum" }, condition: { op: "gt", value: 10 }, background: "positive" },
        ],
        heatmaps: [{ field: { fieldId: "rev", agg: "sum" }, low: "surface", high: "accent" }],
        comboSeries: [{ type: "bar", axis: "left" }],
        referenceLines: [{ kind: "average", label: "Avg" }],
      },
    });
    const sameTarget = makeChart("t1", rect(12, 0, 12, 8), {
      type: "bar",
      style: { title: "Keep My Title", showLegend: false },
    });
    const diffTarget = makeChart("t2", rect(24, 0, 12, 8), {
      type: "line",
      style: {
        title: "Line Title",
        referenceLines: [{ kind: "constant", value: 42 }],
      },
    });

    const copied = copyableStyle(src);
    expect(copied).not.toBeNull();
    expect(copied?.kind).toBe("chart");
    if (copied?.kind !== "chart") throw new Error("expected chart style");
    expect(copied.style.title).toBeUndefined();

    const samePatch = pasteStyle(src, sameTarget);
    expect(samePatch).toEqual({
      kind: "chart",
      style: {
        ...src.style,
        title: "Keep My Title",
      },
    });

    const diffPatch = pasteStyle(copied!, diffTarget);
    expect(diffPatch).toEqual({
      kind: "chart",
      style: {
        title: "Line Title",
        showLegend: true,
        legendPosition: "bottom",
        color: "palette:2",
        referenceLines: [{ kind: "constant", value: 42 }],
      },
    });
  });

  it("copies decoration styles within the same kind and rejects incompatible pairs", () => {
    const shapeSrc = makeDeco("s1", "shape", rect(0, 0, 10, 6), {
      shape: { form: "ellipse", fill: "accent", border: "#112233", borderWidth: 3, radius: 12 },
    });
    const shapeDst = makeDeco("s2", "shape", rect(10, 0, 10, 6));
    expect(pasteStyle(shapeSrc, shapeDst)).toEqual({
      kind: "shape",
      shape: { form: "ellipse", fill: "accent", border: "#112233", borderWidth: 3, radius: 12 },
    });

    const lineSrc = makeDeco("l1", "line", rect(0, 0, 10, 2), {
      line: { form: "arrow", color: "positive", width: 4 },
    });
    const lineDst = makeDeco("l2", "line", rect(10, 0, 10, 2));
    expect(pasteStyle(lineSrc, lineDst)).toEqual({
      kind: "line",
      line: { form: "arrow", color: "positive", width: 4 },
    });

    const textSrc = makeDeco("t1", "text", rect(0, 0, 10, 4), {
      text: { blocks: [{ type: "paragraph", runs: [{ text: "Secret" }] }], color: "accent", background: "surface" },
    });
    const textDst = makeDeco("t2", "text", rect(10, 0, 10, 4), {
      text: { blocks: [{ type: "paragraph", runs: [{ text: "Keep me" }] }] },
    });
    const textPatch = pasteStyle(textSrc, textDst);
    expect(textPatch).toEqual({ kind: "text", color: "accent", background: "surface" });
    expect(textPatch && "blocks" in textPatch).toBe(false);

    const control = makeChart("ctl", rect(0, 0, 12, 3), { type: "dropdown" });
    const image = makeDeco("img", "image", rect(0, 0, 10, 6), { image: { fileId: "img_1", fit: "fit", alt: "" } });
    const bar = makeChart("b", rect(0, 0, 12, 8));

    expect(copyableStyle(control)).toBeNull();
    expect(copyableStyle(image)).toBeNull();
    expect(pasteStyle(bar, control)).toBeNull();
    expect(pasteStyle(bar, shapeDst)).toBeNull();
    expect(pasteStyle(shapeSrc, lineDst)).toBeNull();
    expect(pasteStyle(shapeSrc, textDst)).toBeNull();
    expect(pasteStyle(lineSrc, image)).toBeNull();
  });
});

describe("pasteWidgets", () => {
  it("assigns fresh ids, remaps groups, drops reportControl and singleton groupIds, and avoids data overlap", () => {
    let wSeq = 0;
    let gSeq = 0;
    const nextW = () => `w_new_${++wSeq}`;
    const nextG = () => `grp_new_${++gSeq}`;

    const existing: Widget[] = [
      makeChart("existing", rect(0, 0, 12, 6)),
    ];
    const clipboard: Widget[] = [
      makeChart("c1", rect(0, 0, 12, 6), { groupId: "g_old" }),
      makeDeco("s1", "shape", rect(0, 0, 12, 6), { groupId: "g_old" }),
      makeChart("c2", rect(20, 0, 12, 6), { groupId: "g_solo" }),
      makeChart("ctl", rect(0, 0, 12, 3), { type: "dropdown", urlName: "region", reportControl: true }),
    ];

    const pasted = pasteWidgets(clipboard, existing, nextW, nextG, { takenUrlNames: new Set(["region"]) });
    expect(pasted.map((w) => w.id)).toEqual(["w_new_1", "w_new_2", "w_new_3", "w_new_4"]);

    expect((pasted[3] as DataWidget).reportControl).toBeUndefined();

    expect(pasted[0]!.groupId).toBe("grp_new_1");
    expect(pasted[1]!.groupId).toBe("grp_new_1");
    expect(pasted[2]!.groupId).toBeUndefined();

    expect(pasted[0]!.layout).toEqual(rect(12, 0, 12, 6));
    expect(pasted[1]!.layout).toEqual(rect(0, 0, 12, 6));
    expect(pasted[2]!.layout).toEqual(rect(24, 0, 12, 6));
    expect((pasted[3] as DataWidget).urlName).toBe("region_2");
    expect(rectsOverlap(pasted[3]!.layout, existing[0]!.layout)).toBe(false);
    expect(rectsOverlap(pasted[3]!.layout, pasted[0]!.layout)).toBe(false);
    expect(rectsOverlap(pasted[3]!.layout, pasted[2]!.layout)).toBe(false);
  });
});

describe("validateGrouping & summarizeSelection", () => {
  const c1 = makeChart("c1", rect(0, 0, 12, 6), { locked: true });
  const c2 = makeChart("c2", rect(12, 0, 12, 6), { locked: true, groupId: "g1" });
  const s1 = makeDeco("s1", "shape", rect(0, 8, 12, 6), { groupId: "g1" });
  const rc = makeChart("rc", rect(0, 0, 12, 3), { type: "dropdown", reportControl: true });
  const p2Chart = makeChart("p2_c", rect(0, 0, 12, 6));
  const pages = [
    { id: "p1", widgets: [c1, c2, s1, rc] },
    { id: "p2", widgets: [p2Chart] },
  ];

  it("enforces every grouping rule consistently", () => {
    expect(validateGrouping(pages, ["c1"])).toEqual({ ok: false, reason: "Select 2 or more widgets to group" });
    expect(validateGrouping(pages, ["c1", "c1"])).toEqual({ ok: false, reason: "Select 2 or more widgets to group" });
    expect(validateGrouping(pages, ["c1", "missing"])).toEqual({ ok: false, reason: "Widget not found" });
    expect(validateGrouping(pages, ["rc", "c1"])).toEqual({
      ok: false,
      reason: "Report controls in the filter bar can't be grouped",
    });
    expect(validateGrouping(pages, ["c1", "p2_c"])).toEqual({
      ok: false,
      reason: "Widgets must belong to the same page to group",
    });
    expect(validateGrouping(pages, ["c1", "s1"])).toEqual({ ok: true, homePageId: "p1", ids: ["c1", "s1"] });
  });

  it("summarizes lock, shared group, grouping block reason, and style compatibility", () => {
    const copiedChart = copyableStyle(c1);
    const copiedShape = copyableStyle(s1);

    expect(summarizeSelection(pages, [c1, c2], copiedChart)).toEqual({
      allLocked: true,
      sharedGroupId: null,
      groupBlockReason: null,
      canPasteStyle: true,
    });

    expect(summarizeSelection(pages, [c2, s1], copiedShape)).toEqual({
      allLocked: false,
      sharedGroupId: "g1",
      groupBlockReason: null,
      canPasteStyle: true,
    });

    expect(summarizeSelection(pages, [s1, p2Chart], copiedShape)).toEqual({
      allLocked: false,
      sharedGroupId: null,
      groupBlockReason: "Widgets must belong to the same page to group",
      canPasteStyle: true,
    });

    expect(summarizeSelection(pages, [c1], null)).toEqual({
      allLocked: true,
      sharedGroupId: null,
      groupBlockReason: "Select 2 or more widgets to group",
      canPasteStyle: false,
    });
  });
});
