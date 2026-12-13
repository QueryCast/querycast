import { describe, expect, it } from "vitest";
import type { DecorationWidget, WidgetType } from "../document/types";
import {
  BREAKPOINT_COLS,
  breakpointFor,
  deriveLayout,
  EDIT_THRESHOLDS,
  flowingDecorations,
  VIEW_THRESHOLDS,
  visibleDecorations,
  type LayoutItem,
} from "./responsive";

const item = (id: string, type: WidgetType, x: number, y: number, w: number, h: number): LayoutItem => ({ id, type, layout: { x, y, w, h } });

/** A typical dashboard: controls, a row of four scorecards, two charts side by side, a pie and a table. */
const dashboard = (): LayoutItem[] => [
  item("c1", "dropdown", 0, 0, 12, 3),
  item("c2", "daterange", 12, 0, 18, 3),
  item("s1", "scorecard", 0, 3, 12, 6),
  item("s2", "scorecard", 12, 3, 12, 6),
  item("s3", "scorecard", 24, 3, 12, 6),
  item("s4", "scorecard", 36, 3, 12, 6),
  item("bar", "bar", 0, 9, 24, 14),
  item("line", "line", 24, 9, 24, 14),
  item("pie", "pie", 0, 23, 16, 14),
  item("table", "table", 16, 23, 32, 15),
];

const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe("breakpointFor", () => {
  it("maps container width to a breakpoint", () => {
    expect(breakpointFor(2560, VIEW_THRESHOLDS)).toBe("wide");
    expect(breakpointFor(1000, VIEW_THRESHOLDS)).toBe("wide");
    expect(breakpointFor(999, VIEW_THRESHOLDS)).toBe("medium");
    expect(breakpointFor(640, VIEW_THRESHOLDS)).toBe("medium");
    expect(breakpointFor(639, VIEW_THRESHOLDS)).toBe("narrow");
    expect(breakpointFor(390, VIEW_THRESHOLDS)).toBe("narrow");
  });

  it("treats an unmeasured container as wide, and edit mode more leniently than view mode", () => {
    expect(breakpointFor(0, VIEW_THRESHOLDS)).toBe("wide");
    expect(breakpointFor(900, VIEW_THRESHOLDS)).toBe("medium");
    expect(breakpointFor(900, EDIT_THRESHOLDS)).toBe("wide");
    expect(breakpointFor(600, EDIT_THRESHOLDS)).toBe("medium");
    expect(breakpointFor(400, EDIT_THRESHOLDS)).toBe("narrow");
  });
});

describe("deriveLayout", () => {
  it("returns the saved layout unchanged (as copies) for wide", () => {
    const items = dashboard();
    const out = deriveLayout(items, "wide");
    for (const { id, layout } of items) {
      expect(out[id]).toEqual(layout);
      expect(out[id]).not.toBe(layout);
    }
  });

  it("is deterministic and independent of the order of the input array", () => {
    const items = dashboard();
    const shuffled = [...items].reverse();
    for (const bp of ["medium", "narrow"] as const) {
      expect(deriveLayout(items, bp)).toEqual(deriveLayout(items, bp));
      expect(deriveLayout(shuffled, bp)).toEqual(deriveLayout(items, bp));
    }
  });

  it("does not mutate its input", () => {
    const items = dashboard();
    const copy = structuredClone(items);
    deriveLayout(items, "medium");
    deriveLayout(items, "narrow");
    expect(items).toEqual(copy);
  });

  it("keeps reading order (y, then x) on every breakpoint", () => {
    const items = dashboard();
    const expected = [...items].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x).map((i) => i.id);
    for (const bp of ["medium", "narrow"] as const) {
      const out = deriveLayout(items, bp);
      const actual = Object.entries(out)
        .sort(([, a], [, b]) => a.y - b.y || a.x - b.x)
        .map(([id]) => id);
      expect(actual).toEqual(expected);
    }
  });

  it("breaks position ties by id so overlapping widgets still have one stable order", () => {
    const out = deriveLayout([item("b", "bar", 0, 0, 24, 14), item("a", "bar", 0, 0, 24, 14)], "narrow");
    expect(out.a!.y).toBe(0);
    expect(out.b!.y).toBe(14);
  });

  describe("medium (12 columns)", () => {
    const out = deriveLayout(dashboard(), "medium");

    it("keeps every widget inside 12 columns and never overlaps", () => {
      const all = Object.values(out);
      for (const l of all) {
        expect(l.x).toBeGreaterThanOrEqual(0);
        expect(l.x + l.w).toBeLessThanOrEqual(BREAKPOINT_COLS.medium);
      }
      for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) expect(overlaps(all[i]!, all[j]!)).toBe(false);
    });

    it("gives charts and tables the full width", () => {
      for (const id of ["bar", "line", "pie", "table"]) expect(out[id]).toMatchObject({ x: 0, w: 12 });
    });

    it("pairs scorecards and controls instead of stretching them", () => {
      expect(out.c1).toMatchObject({ x: 0, y: 0, w: 6 });
      // A lone daterange next to a dropdown would be a pair, but two controls make exactly one row.
      expect(out.c2).toMatchObject({ x: 6, y: 0, w: 6 });
      expect(out.s1).toMatchObject({ x: 0, w: 6 });
      expect(out.s2).toMatchObject({ x: 6, w: 6 });
      expect(out.s3).toMatchObject({ x: 0, w: 6 });
      expect(out.s4).toMatchObject({ x: 6, w: 6 });
      expect(out.s1!.y).toBe(out.s2!.y);
      expect(out.s3!.y).toBe(out.s1!.y + out.s1!.h);
    });

    it("never puts a control in the same row as a scorecard", () => {
      const o = deriveLayout([item("c", "dropdown", 0, 0, 12, 3), item("a", "scorecard", 0, 3, 12, 6), item("b", "scorecard", 12, 3, 12, 6)], "medium");
      expect(o.c).toEqual({ x: 0, y: 0, w: 12, h: 3 });
      expect(o.a).toMatchObject({ x: 0, y: 3, w: 6 });
      expect(o.b).toMatchObject({ x: 6, y: 3, w: 6 });
    });

    it("turns a run of three scorecards into a row of thirds and a lone one into a full row", () => {
      const three = deriveLayout([item("a", "scorecard", 0, 0, 16, 6), item("b", "scorecard", 16, 0, 16, 6), item("c", "scorecard", 32, 0, 16, 6)], "medium");
      expect([three.a, three.b, three.c]).toEqual([
        { x: 0, y: 0, w: 4, h: 6 },
        { x: 4, y: 0, w: 4, h: 6 },
        { x: 8, y: 0, w: 4, h: 6 },
      ]);
      const lone = deriveLayout([item("a", "scorecard", 0, 0, 12, 6), item("t", "table", 0, 6, 48, 15)], "medium");
      expect(lone.a).toEqual({ x: 0, y: 0, w: 12, h: 6 });
      expect(lone.t).toEqual({ x: 0, y: 6, w: 12, h: 15 });
    });

    it("does not squeeze a date range into a third", () => {
      const run = deriveLayout([item("a", "dropdown", 0, 0, 12, 3), item("b", "dropdown", 12, 0, 12, 3), item("d", "daterange", 24, 0, 18, 3)], "medium");
      expect(run.a).toMatchObject({ x: 0, w: 6 });
      expect(run.b).toMatchObject({ x: 6, w: 6 });
      expect(run.d).toMatchObject({ x: 0, y: 3, w: 12 });
    });

    it("keeps a very wide scorecard at full width", () => {
      const out2 = deriveLayout([item("a", "scorecard", 0, 0, 48, 6), item("b", "scorecard", 0, 6, 12, 6), item("c", "scorecard", 12, 6, 12, 6)], "medium");
      expect(out2.a).toMatchObject({ x: 0, y: 0, w: 12 });
      expect(out2.b).toMatchObject({ x: 0, w: 6 });
      expect(out2.c).toMatchObject({ x: 6, w: 6 });
    });

    it("clamps heights: scorecards stay short, tables stay tall", () => {
      const o = deriveLayout([item("s", "scorecard", 0, 0, 48, 18), item("t", "table", 0, 18, 48, 3), item("c", "dropdown", 0, 21, 12, 8)], "medium");
      expect(o.s!.h).toBe(9);
      expect(o.t!.h).toBe(15);
      expect(o.c!.h).toBe(3);
    });
  });

  describe("narrow (one column, scorecards in pairs)", () => {
    const out = deriveLayout(dashboard(), "narrow");

    it("stacks everything full width in reading order without gaps, except scorecards two to a row", () => {
      const rows = [["c1"], ["c2"], ["s1", "s2"], ["s3", "s4"], ["bar"], ["line"], ["pie"], ["table"]];
      let y = 0;
      for (const row of rows) {
        const w = BREAKPOINT_COLS.narrow / row.length;
        row.forEach((id, i) => expect(out[id]).toMatchObject({ x: i * w, w, y }));
        y += out[row[0]!]!.h;
      }
    });

    it("leaves a lone or very wide scorecard at full width", () => {
      const o = deriveLayout([item("a", "scorecard", 0, 0, 12, 6), item("b", "scorecard", 12, 0, 12, 6), item("c", "scorecard", 24, 0, 12, 6), item("w", "scorecard", 0, 6, 48, 6), item("d", "scorecard", 0, 12, 12, 6)], "narrow");
      expect([o.a, o.b].map((l) => l!.w)).toEqual([1, 1]);
      expect([o.c, o.w, o.d].map((l) => l!.w)).toEqual([2, 2, 2]);
    });

    it("uses sensible heights per type", () => {
      expect(out.c1!.h).toBe(3);
      expect(out.s1!.h).toBe(6);
      expect(out.bar!.h).toBeGreaterThanOrEqual(14);
      expect(out.table!.h).toBeGreaterThanOrEqual(18);
      expect(out.table!.h).toBeGreaterThan(out.s1!.h);
    });

    it("caps runaway heights", () => {
      const o = deriveLayout([item("s", "scorecard", 0, 0, 12, 18), item("b", "bar", 0, 18, 48, 60)], "narrow");
      expect(o.s!.h).toBe(8);
      expect(o.b!.h).toBe(21);
    });
  });

  it.each(["medium", "narrow"] as const)("bounds fixed-size lists above compact controls on %s screens", (bp) => {
    const out = deriveLayout([
      item("compact", "multiselect", 0, 0, 12, 3),
      item("short", "fixedlist", 0, 3, 12, 1),
      item("tall", "fixedlist", 0, 4, 12, 60),
    ], bp);
    expect(out.short!.h).toBeGreaterThan(out.compact!.h);
    expect(out.tall!.h).toBeGreaterThan(out.short!.h);
    expect(out.tall!.h).toBeLessThan(60);
  });

  it("handles an empty page", () => {
    expect(deriveLayout([], "medium")).toEqual({});
    expect(deriveLayout([], "narrow")).toEqual({});
  });

  it("reflows text decorations in reading order alongside data widgets on medium and narrow", () => {
    const items: LayoutItem[] = [
      { id: "title", type: "text", layout: { x: 0, y: 0, w: 36, h: 3 } },
      item("s1", "scorecard", 0, 3, 12, 6),
      item("s2", "scorecard", 12, 3, 12, 6),
      { id: "notes", type: "text", layout: { x: 0, y: 9, w: 24, h: 8 } },
      item("bar", "bar", 24, 9, 24, 14),
    ];

    const med = deriveLayout(items, "medium");
    expect(med.title).toEqual({ x: 0, y: 0, w: 12, h: 3 });
    expect(med.s1).toMatchObject({ x: 0, y: 3, w: 6 });
    expect(med.s2).toMatchObject({ x: 6, y: 3, w: 6 });
    expect(med.notes).toEqual({ x: 0, y: 9, w: 12, h: 8 });
    expect(med.bar).toMatchObject({ x: 0, y: 17, w: 12 });

    const nar = deriveLayout(items, "narrow");
    expect(nar.title).toMatchObject({ x: 0, y: 0, w: 2 });
    expect(nar.s1).toMatchObject({ x: 0, y: nar.title!.h, w: 1 });
    expect(nar.s2).toMatchObject({ x: 1, y: nar.title!.h, w: 1 });
    expect(nar.notes).toMatchObject({ x: 0, y: nar.s1!.y + nar.s1!.h, w: 2 });
    expect(nar.bar).toMatchObject({ x: 0, y: nar.notes!.y + nar.notes!.h, w: 2 });
    expect(nar.title!.h).toBeGreaterThanOrEqual(3);
    expect(nar.notes!.h).toBe(8);
  });
});

describe("images in the reflowed layout", () => {
  const withLogo = (w: number, h: number): LayoutItem[] => [
    { id: "logo", type: "image", layout: { x: 0, y: 0, w, h } },
    item("c1", "dropdown", 12, 0, 12, 3),
    item("s1", "scorecard", 0, 6, 12, 6),
    item("s2", "scorecard", 12, 6, 12, 6),
    item("bar", "bar", 0, 12, 24, 14),
  ];

  it("keeps the saved layout on wide", () => {
    expect(deriveLayout(withLogo(8, 5), "wide")["logo"]).toEqual({ x: 0, y: 0, w: 8, h: 5 });
  });

  it("gives an image the full width in reading order on medium and narrow, never overlapping", () => {
    for (const bp of ["medium", "narrow"] as const) {
      const out = deriveLayout(withLogo(8, 5), bp);
      expect(out["logo"]).toMatchObject({ x: 0, y: 0, w: BREAKPOINT_COLS[bp] });
      const items = withLogo(8, 5);
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          expect(overlaps(out[items[i]!.id]!, out[items[j]!.id]!)).toBe(false);
        }
      }
      // The logo is first in reading order, so everything else starts below it.
      for (const other of ["c1", "s1", "s2", "bar"]) expect(out[other]!.y).toBeGreaterThanOrEqual(out["logo"]!.y + out["logo"]!.h);
    }
  });

  it("bounds a very tall or very short image so it neither dominates nor vanishes", () => {
    expect(deriveLayout(withLogo(8, 45), "medium")["logo"]!.h).toBeLessThanOrEqual(24);
    expect(deriveLayout(withLogo(8, 45), "narrow")["logo"]!.h).toBeLessThanOrEqual(18);
    expect(deriveLayout(withLogo(8, 1), "medium")["logo"]!.h).toBeGreaterThanOrEqual(4);
    expect(deriveLayout(withLogo(8, 1), "narrow")["logo"]!.h).toBeGreaterThanOrEqual(4);
  });
});

describe("flowingDecorations", () => {
  const layout = { x: 0, y: 0, w: 4, h: 2 };
  const decos: DecorationWidget[] = [
    { id: "box", kind: "shape", layout },
    { id: "rule", kind: "line", layout },
    { id: "logo", kind: "image", layout },
  ];

  it("is empty on wide (everything is in the background layer there)", () => {
    expect(flowingDecorations(decos, "wide")).toEqual([]);
  });

  it("is the reflowing kinds on medium and narrow", () => {
    for (const bp of ["medium", "narrow"] as const) expect(flowingDecorations(decos, bp).map((d) => d.id)).toEqual(["logo"]);
  });
});

describe("visibleDecorations", () => {
  const layout = { x: 0, y: 0, w: 4, h: 2 };
  const decos: DecorationWidget[] = [
    { id: "box", kind: "shape", layout },
    { id: "rule", kind: "line", layout },
    { id: "title", kind: "text", layout },
    { id: "logo", kind: "image", layout },
  ];

  it("shows every decoration on the wide layout", () => {
    expect(visibleDecorations(decos, "wide").map((d) => d.id)).toEqual(["box", "rule", "title", "logo"]);
  });

  it("hides background shapes and lines on medium and narrow layouts; text and images reflow instead", () => {
    for (const bp of ["medium", "narrow"] as const) {
      expect(visibleDecorations(decos, bp).map((d) => d.id)).toEqual(["title", "logo"]);
    }
  });
});
