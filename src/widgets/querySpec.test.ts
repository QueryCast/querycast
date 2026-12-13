import { describe, expect, it } from "vitest";
import type { QuerySpec } from "../document/types";
import { addBreakdown, moveSlot, moveSort, pruneSort, removeSlot } from "./querySpec";
import { CHART_META, supportsBreakdown } from "./meta";

const make = (): QuerySpec => ({
  dimensions: [{ fieldId: "a" }, { fieldId: "b" }, { fieldId: "c" }],
  metrics: [
    { fieldId: "x", agg: "sum" },
    { fieldId: "y", agg: "avg" },
  ],
  filters: [],
  sort: [{ column: "m1", dir: "desc" }],
});

describe("removeSlot", () => {
  it("drops the slot and a sort that pointed at it", () => {
    const q = make();
    removeSlot(q, "m", 1);
    expect(q.metrics.map((m) => m.fieldId)).toEqual(["x"]);
    expect(q.sort).toEqual([]);
  });

  it("shifts sort references of later slots", () => {
    const q = make();
    removeSlot(q, "m", 0);
    expect(q.sort).toEqual([{ column: "m0", dir: "desc" }]);
  });

  it("leaves sorts on the other kind alone", () => {
    const q = make();
    q.sort = [{ column: "d2", dir: "asc" }];
    removeSlot(q, "m", 0);
    expect(q.sort).toEqual([{ column: "d2", dir: "asc" }]);
  });
});

describe("moveSlot", () => {
  it("reorders and carries the sort reference", () => {
    const q = make();
    moveSlot(q, "m", 1, 0);
    expect(q.metrics.map((m) => m.fieldId)).toEqual(["y", "x"]);
    expect(q.sort).toEqual([{ column: "m0", dir: "desc" }]);
  });

  it("shifts the slots in between", () => {
    const q = make();
    q.sort = [{ column: "d0", dir: "asc" }, { column: "d1", dir: "asc" }, { column: "d2", dir: "asc" }];
    moveSlot(q, "d", 0, 2);
    expect(q.dimensions.map((d) => d.fieldId)).toEqual(["b", "c", "a"]);
    expect(q.sort.map((s) => s.column)).toEqual(["d2", "d0", "d1"]);
  });

  it("ignores out-of-range moves", () => {
    const q = make();
    moveSlot(q, "m", 0, 5);
    expect(q.metrics.map((m) => m.fieldId)).toEqual(["x", "y"]);
  });
});

describe("pruneSort", () => {
  it("removes sorts beyond the slot count", () => {
    const q = make();
    q.sort = [{ column: "m1", dir: "asc" }, { column: "m5", dir: "asc" }, { column: "zzz", dir: "asc" }];
    pruneSort(q);
    expect(q.sort).toEqual([{ column: "m1", dir: "asc" }]);
  });

  it("remaps and prunes table comparison sort columns with their metric slots", () => {
    const q = make();
    q.sort = [
      { column: "m1_pct", dir: "desc" },
      { column: "m0_prev", dir: "asc" },
      { column: "m2_delta", dir: "desc" },
    ];
    pruneSort(q);
    expect(q.sort).toEqual([
      { column: "m1_pct", dir: "desc" },
      { column: "m0_prev", dir: "asc" },
    ]);

    moveSlot(q, "m", 1, 0);
    expect(q.sort).toEqual([
      { column: "m0_pct", dir: "desc" },
      { column: "m1_prev", dir: "asc" },
    ]);

    removeSlot(q, "m", 0);
    expect(q.sort).toEqual([{ column: "m0_prev", dir: "asc" }]);
  });
});

describe("moveSort", () => {
  it("reorders multi-column sort priority and ignores out-of-range moves", () => {
    const q = make();
    q.sort = [
      { column: "d0", dir: "asc" },
      { column: "m0", dir: "desc" },
      { column: "m1", dir: "asc" },
    ];
    moveSort(q, 2, 0);
    expect(q.sort).toEqual([
      { column: "m1", dir: "asc" },
      { column: "d0", dir: "asc" },
      { column: "m0", dir: "desc" },
    ]);
    moveSort(q, 0, 5);
    expect(q.sort.map((s) => s.column)).toEqual(["m1", "d0", "m0"]);
  });
});

describe("breakdown dimension (second dimension of a bar chart)", () => {
  const withBreakdown = (): QuerySpec => ({
    dimensions: [{ fieldId: "month" }, { fieldId: "region" }],
    metrics: [{ fieldId: "x", agg: "sum" }],
    filters: [],
    sort: [{ column: "d0", dir: "asc" }],
    breakdownLimit: 5,
    breakdownOthers: true,
  });

  it("removing the main dimension drops the breakdown too instead of promoting it", () => {
    const q = withBreakdown();
    removeSlot(q, "d", 0, { breakdown: true });
    expect(q.dimensions).toEqual([]);
    expect(q.sort).toEqual([]);
    expect(q.breakdownLimit).toBeUndefined();
    expect(q.breakdownOthers).toBeUndefined();
  });

  it("removing the breakdown keeps the main dimension and clears the breakdown settings", () => {
    const q = withBreakdown();
    removeSlot(q, "d", 1, { breakdown: true });
    expect(q.dimensions).toEqual([{ fieldId: "month" }]);
    expect(q.sort).toEqual([{ column: "d0", dir: "asc" }]);
    expect(q.breakdownLimit).toBeUndefined();
    expect(q.breakdownOthers).toBeUndefined();
  });

  it("never swaps the main dimension with the breakdown", () => {
    const q = withBreakdown();
    moveSlot(q, "d", 0, 1, { breakdown: true });
    moveSlot(q, "d", 1, 0, { breakdown: true });
    expect(q.dimensions.map((d) => d.fieldId)).toEqual(["month", "region"]);
  });

  it("still reorders metrics", () => {
    const q = withBreakdown();
    q.metrics.push({ fieldId: "y", agg: "sum" });
    moveSlot(q, "m", 0, 1, { breakdown: true });
    expect(q.metrics.map((m) => m.fieldId)).toEqual(["y", "x"]);
  });
});

describe("breakdown support by chart type", () => {
  it("allows a breakdown dimension on bar and line charts only", () => {
    expect(supportsBreakdown("bar")).toBe(true);
    expect(supportsBreakdown("line")).toBe(true);
    expect(CHART_META.line.maxDimensions).toBe(2);
    for (const type of ["pie", "table", "scorecard"] as const) expect(supportsBreakdown(type)).toBe(false);
    expect(CHART_META.pie.maxDimensions).toBe(1);
  });
});

describe("addBreakdown", () => {
  it("adds the breakdown dimension with Others on", () => {
    const q: QuerySpec = { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "units", agg: "sum" }], filters: [], sort: [] };
    addBreakdown(q, { fieldId: "country" });
    expect(q.dimensions).toEqual([{ fieldId: "region" }, { fieldId: "country" }]);
    expect(q.breakdownOthers).toBe(true);
  });

  it("does nothing without exactly one main dimension", () => {
    const empty: QuerySpec = { dimensions: [], metrics: [], filters: [], sort: [] };
    addBreakdown(empty, { fieldId: "country" });
    expect(empty).toEqual({ dimensions: [], metrics: [], filters: [], sort: [] });
  });
});
