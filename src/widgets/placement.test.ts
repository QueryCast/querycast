import { describe, expect, it } from "vitest";
import { clampLayout, findFreeSpot, holdIntentAt, imageGridSize, resolveMove, resolveResize, settleDrop } from "./placement";

const box = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });

describe("imageGridSize", () => {
  it("sizes a square image to a roughly square block of cells", () => {
    // Columns and rows are both about 24 px apart, so a square image is about as many rows as columns.
    const { w, h } = imageGridSize({ width: 600, height: 600 });
    expect(w).toBe(16);
    expect(h).toBeGreaterThanOrEqual(14);
    expect(h).toBeLessThanOrEqual(18);
  });

  it("keeps a landscape image landscape, and gives a banner more width", () => {
    const logo = imageGridSize({ width: 800, height: 400 });
    expect(logo.w).toBe(16);
    expect(logo.h).toBeLessThan(logo.w);
    const banner = imageGridSize({ width: 1600, height: 300 });
    expect(banner.w).toBeGreaterThan(16);
    expect(banner.h).toBeGreaterThanOrEqual(3);
    expect(banner.h).toBeLessThanOrEqual(8);
  });

  it("bounds a very tall image so it does not run off the page", () => {
    const tall = imageGridSize({ width: 100, height: 1600 });
    expect(tall.h).toBeLessThanOrEqual(24);
    expect(tall.w).toBeLessThanOrEqual(16);
    expect(tall.w).toBeGreaterThanOrEqual(4);
  });
});

// The placement rules do not depend on the grid's size; these cases use a 24-column grid.
const cols = 24;

describe("findFreeSpot", () => {
  it("uses the top-left corner on an empty page", () => {
    expect(findFreeSpot([], { w: 6, h: 4 })).toEqual(box(0, 0, 6, 4));
  });

  it("places next to existing widgets on the same row", () => {
    expect(findFreeSpot([box(0, 0, 6, 4)], { w: 6, h: 4 })).toEqual(box(6, 0, 6, 4));
  });

  it("wraps to the next row when the row is full", () => {
    const row = [box(0, 0, 12, 4), box(12, 0, 12, 4)];
    expect(findFreeSpot(row, { w: 6, h: 4 }, { cols })).toEqual(box(0, 4, 6, 4));
  });

  it("fills gaps before going below", () => {
    const existing = [box(0, 0, 6, 4), box(12, 0, 12, 9)];
    expect(findFreeSpot(existing, { w: 6, h: 4 })).toEqual(box(6, 0, 6, 4));
  });

  it("skips gaps that are too small", () => {
    const existing = [box(0, 0, 10, 4), box(12, 0, 12, 4)];
    expect(findFreeSpot(existing, { w: 6, h: 4 }, { cols })).toEqual(box(0, 4, 6, 4));
  });

  it("honours a start position and falls through when it is taken", () => {
    const existing = [box(0, 0, 12, 4)];
    expect(findFreeSpot(existing, { w: 6, h: 4 }, { from: { x: 2, y: 0 }, cols })).toEqual(box(12, 0, 6, 4));
    expect(findFreeSpot([], { w: 6, h: 4 }, { from: { x: 20, y: 3 }, cols })).toEqual(box(18, 3, 6, 4));
  });

  it("clamps width to the grid", () => {
    expect(findFreeSpot([], { w: 60, h: 3 }).w).toBe(48);
  });
});

describe("clampLayout", () => {
  it("keeps widgets inside the grid", () => {
    expect(clampLayout(box(22, -3, 6, 4), cols)).toEqual(box(18, 0, 6, 4));
    expect(clampLayout(box(-1, 2, 30, 0), cols)).toEqual(box(0, 2, 24, 1));
    expect(clampLayout(box(46, 0, 6, 4))).toEqual(box(42, 0, 6, 4));
  });
});

describe("settleDrop", () => {
  const at = (i: string, x: number, y: number, w: number, h: number) => ({ i, x, y, w, h });

  it("leaves the page alone when the dropped item overlaps nothing", () => {
    const items = [at("a", 0, 0, 6, 4), at("b", 6, 0, 6, 4)];
    expect(settleDrop(items, "a")).toEqual(items);
  });

  it("pushes an overlapped item just below the dropped one", () => {
    const out = settleDrop([at("a", 0, 2, 6, 4), at("b", 0, 0, 6, 4)], "a");
    expect(out).toEqual([at("a", 0, 2, 6, 4), at("b", 0, 6, 6, 4)]);
  });

  it("cascades: a pushed item pushes whatever it lands on, and untouched items stay put", () => {
    const out = settleDrop([at("a", 0, 0, 6, 4), at("b", 0, 2, 6, 4), at("c", 0, 6, 6, 4), at("d", 12, 0, 6, 4)], "a");
    expect(out).toEqual([at("a", 0, 0, 6, 4), at("b", 0, 4, 6, 4), at("c", 0, 8, 6, 4), at("d", 12, 0, 6, 4)]);
  });
});

describe("moving a widget", () => {
  const at = (i: string, x: number, y: number, w: number, h: number) => ({ i, x, y, w, h });
  const pair = [at("a", 0, 0, 12, 10), at("b", 12, 0, 12, 10)];

  it("dragging the right chart onto the lower part of the left one puts it below, without moving the left one", () => {
    const out = resolveMove(pair, "b", { x: 1, y: 5 });
    expect(out).toEqual([at("a", 0, 0, 12, 10), at("b", 1, 10, 12, 10)]);
  });

  it("only overlapping a sliver of the neighbour's side snaps back beside it", () => {
    const out = resolveMove(pair, "b", { x: 10, y: 1 });
    expect(out).toEqual(pair.map((l) => (l.i === "b" ? at("b", 12, 1, 12, 10) : l)));
  });

  it("a free target is taken as is", () => {
    expect(resolveMove(pair, "b", { x: 12, y: 20 })[1]).toEqual(at("b", 12, 20, 12, 10));
  });

  it("insert above: the moved chart takes the anchor's row and the anchor is pushed down", () => {
    const out = resolveMove(pair, "b", { x: 0, y: 1 }, { hold: { id: "a", kind: "above" } });
    expect(out).toEqual([at("a", 0, 10, 12, 10), at("b", 0, 0, 12, 10)]);
  });

  it("holding: top third (at most six rows) inserts above, the middle swaps, the bottom third does nothing", () => {
    const items = [at("a", 0, 0, 12, 9), at("t", 12, 0, 12, 30), at("m", 0, 40, 6, 6)];
    const m = items[2]!;
    expect(holdIntentAt(items, m, { x: 2, y: 2.9 })).toEqual({ id: "a", kind: "above" });
    expect(holdIntentAt(items, m, { x: 2, y: 3.1 })).toEqual({ id: "a", kind: "swap" });
    expect(holdIntentAt(items, m, { x: 2, y: 6.1 })).toBeNull();
    expect(holdIntentAt(items, m, { x: 14, y: 5.9 })).toEqual({ id: "t", kind: "above" });
    expect(holdIntentAt(items, m, { x: 14, y: 6.1 })).toEqual({ id: "t", kind: "swap" });
    expect(holdIntentAt(items, m, { x: 14, y: 24.1 })).toBeNull();
    expect(holdIntentAt(items, m, { x: 30, y: 1 })).toBeNull();
  });

  it("a chart sitting directly above another swaps from its top band too (inserting above would be a no-op)", () => {
    const items = [at("table", 0, 0, 24, 17), at("line", 0, 17, 24, 9)];
    expect(holdIntentAt(items, items[0]!, { x: 5, y: 18 })).toEqual({ id: "line", kind: "swap" });
  });
});

describe("swapping", () => {
  const at = (i: string, x: number, y: number, w: number, h: number) => ({ i, x, y, w, h });

  it("stacked charts of different heights trade places and stay snug", () => {
    const table = at("table", 0, 0, 24, 17);
    const line = at("line", 0, 17, 24, 9);
    // The table is dragged down over the line chart (RGL has it at its drag position).
    const out = resolveMove([{ ...table, y: 14 }, line], "table", { x: 0, y: 14 }, { hold: { id: "line", kind: "swap" }, origin: table });
    expect(out).toEqual([at("table", 0, 9, 24, 17), at("line", 0, 0, 24, 9)]);
    // And the other way round: the line chart dragged up over the table.
    const up = resolveMove([table, { ...line, y: 5 }], "line", { x: 0, y: 5 }, { hold: { id: "table", kind: "swap" }, origin: line });
    expect(up).toEqual([at("table", 0, 9, 24, 17), at("line", 0, 0, 24, 9)]);
  });

  it("side-by-side charts trade left and right", () => {
    const a = at("a", 0, 0, 8, 9);
    const b = at("b", 8, 0, 16, 9);
    const out = resolveMove([a, { ...b, x: 2 }], "b", { x: 2, y: 0 }, { hold: { id: "a", kind: "swap" }, origin: b });
    expect(out).toEqual([at("a", 16, 0, 8, 9), at("b", 0, 0, 16, 9)]);
  });

  it("whatever no longer fits after a swap is pushed down", () => {
    const top = at("top", 0, 0, 12, 4);
    const below = at("below", 0, 4, 12, 10);
    const under = at("under", 0, 14, 12, 4);
    // Swap the short top chart with the tall one under it: the third chart stays clear below both.
    const out = resolveMove([{ ...top, y: 8 }, below, under], "top", { x: 0, y: 8 }, { hold: { id: "below", kind: "swap" }, origin: top });
    expect(out).toEqual([at("top", 0, 10, 12, 4), at("below", 0, 0, 12, 10), at("under", 0, 14, 12, 4)]);
  });
});

describe("resizing", () => {
  const at = (i: string, x: number, y: number, w: number, h: number) => ({ i, x, y, w, h });

  it("widening to the right pushes the neighbour right when there is room", () => {
    const out = resolveResize([at("a", 0, 0, 10, 9), at("b", 8, 0, 8, 9)], "a", at("a", 0, 0, 8, 9));
    expect(out).toEqual([at("a", 0, 0, 10, 9), at("b", 10, 0, 8, 9)]);
  });

  it("cascades along the row", () => {
    const out = resolveResize([at("a", 0, 0, 10, 9), at("b", 8, 0, 6, 9), at("c", 14, 0, 6, 9)], "a", at("a", 0, 0, 8, 9));
    expect(out).toEqual([at("a", 0, 0, 10, 9), at("b", 10, 0, 6, 9), at("c", 16, 0, 6, 9)]);
  });

  it("falls back to pushing down when the row is full", () => {
    const out = resolveResize([at("a", 0, 0, 14, 9), at("b", 12, 0, 12, 9)], "a", at("a", 0, 0, 12, 9), cols);
    expect(out).toEqual([at("a", 0, 0, 14, 9), at("b", 12, 9, 12, 9)]);
  });

  it("widening to the left pushes left", () => {
    const pushed = resolveResize([at("a", 4, 0, 6, 9), at("b", 8, 0, 12, 9)], "b", at("b", 12, 0, 8, 9));
    expect(pushed).toEqual([at("a", 2, 0, 6, 9), at("b", 8, 0, 12, 9)]);
  });

  it("growing upwards pushes up when there is room, and growing downwards pushes down", () => {
    expect(resolveResize([at("a", 0, 2, 12, 4), at("b", 0, 5, 12, 10)], "b", at("b", 0, 8, 12, 7))).toEqual([
      at("a", 0, 1, 12, 4),
      at("b", 0, 5, 12, 10),
    ]);
    expect(resolveResize([at("a", 0, 0, 12, 6), at("b", 0, 4, 12, 9)], "a", at("a", 0, 0, 12, 4))).toEqual([
      at("a", 0, 0, 12, 6),
      at("b", 0, 6, 12, 9),
    ]);
  });
});
