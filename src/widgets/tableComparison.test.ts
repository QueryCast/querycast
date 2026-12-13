import { describe, expect, it } from "vitest";
import type { Field } from "../document/types";
import {
  comparisonColumnDefs,
  formatComparisonCell,
  isComparisonSortColumn,
  pruneHiddenComparisonSorts,
} from "./tableComparison";

const revenue: Field = {
  id: "revenue",
  sourceName: "Revenue",
  name: "Revenue",
  type: "number",
  role: "metric",
};

describe("table comparison column modes", () => {
  it("defaults to Δ % only", () => {
    expect(comparisonColumnDefs(undefined, 0, "Revenue")).toEqual([
      { id: "m0_pct", kind: "comparison-pct", label: "Δ %", ariaLabel: "Revenue · Δ %" },
    ]);
    expect(comparisonColumnDefs("percent", 1, "Cost")).toEqual([
      { id: "m1_pct", kind: "comparison-pct", label: "Δ %", ariaLabel: "Cost · Δ %" },
    ]);
  });

  it("adds Previous before Δ % in previousAndPercent mode", () => {
    expect(comparisonColumnDefs("previousAndPercent", 0, "Revenue")).toEqual([
      { id: "m0_prev", kind: "comparison-prev", label: "Previous", ariaLabel: "Revenue · Previous" },
      { id: "m0_pct", kind: "comparison-pct", label: "Δ %", ariaLabel: "Revenue · Δ %" },
    ]);
  });

  it("adds Δ before Δ % in deltaAndPercent mode", () => {
    expect(comparisonColumnDefs("deltaAndPercent", 0, "Revenue")).toEqual([
      { id: "m0_delta", kind: "comparison-delta", label: "Δ", ariaLabel: "Revenue · Δ" },
      { id: "m0_pct", kind: "comparison-pct", label: "Δ %", ariaLabel: "Revenue · Δ %" },
    ]);
  });
});

describe("formatting table comparison cells", () => {
  it("formats positive and negative changes with tooltips showing previous and absolute change", () => {
    const pctUp = formatComparisonCell("comparison-pct", 150, 100, revenue, {});
    expect(pctUp).toEqual({
      text: "+50%",
      tooltip: "Current: 150\nPrevious: 100\nChange: +50\nChange %: +50%",
      tone: "positive",
    });

    const deltaDown = formatComparisonCell("comparison-delta", 80, 100, revenue, {
      numberFormat: "currency",
      currency: "USD",
    });
    expect(deltaDown).toEqual({
      text: "-$20.00",
      tooltip: "Current: $80.00\nPrevious: $100.00\nChange: -$20.00\nChange %: -20%",
      tone: "negative",
    });

    const prev = formatComparisonCell("comparison-prev", 150, 100, revenue, {
      numberFormat: "currency",
      currency: "USD",
    });
    expect(prev).toEqual({
      text: "$100.00",
      tooltip: "Current: $150.00\nPrevious: $100.00\nChange: +$50.00\nChange %: +50%",
      tone: "neutral",
    });
  });

  it("keeps Δ % neutral with a dash when previous is zero, while Δ still shows the positive change", () => {
    const pct = formatComparisonCell("comparison-pct", 30, 0, revenue, {});
    expect(pct.text).toBe("—");
    expect(pct.tone).toBe("neutral");
    expect(pct.tooltip).toBe("Current: 30\nPrevious: 0\nChange: +30\nChange %: —");

    const delta = formatComparisonCell("comparison-delta", 30, 0, revenue, {});
    expect(delta.text).toBe("+30");
    expect(delta.tone).toBe("positive");

    const prev = formatComparisonCell("comparison-prev", 30, 0, revenue, {});
    expect(prev.text).toBe("0");
    expect(prev.tone).toBe("neutral");
  });

  it("shows dashes and neutral tone when previous is missing", () => {
    const pct = formatComparisonCell("comparison-pct", 90, null, revenue, {});
    expect(pct.text).toBe("—");
    expect(pct.tone).toBe("neutral");
    expect(pct.tooltip).toBe("Current: 90\nPrevious: (none)\nChange: —\nChange %: —");

    const prev = formatComparisonCell("comparison-prev", 90, null, revenue, {});
    expect(prev.text).toBe("—");
    expect(prev.tone).toBe("neutral");
  });
});

describe("comparison sort helpers", () => {
  it("identifies comparison sort columns and prunes hidden ones on mode change", () => {
    expect(isComparisonSortColumn("m0_pct")).toBe(true);
    expect(isComparisonSortColumn("m1_prev")).toBe(true);
    expect(isComparisonSortColumn("m2_delta")).toBe(true);
    expect(isComparisonSortColumn("m0")).toBe(false);
    expect(isComparisonSortColumn("d0")).toBe(false);

    const sorts = [
      { column: "d0", dir: "asc" as const },
      { column: "m0_prev", dir: "desc" as const },
      { column: "m0_delta", dir: "desc" as const },
      { column: "m0_pct", dir: "desc" as const },
    ];
    expect(pruneHiddenComparisonSorts(sorts, "percent")).toEqual([
      { column: "d0", dir: "asc" },
      { column: "m0_pct", dir: "desc" },
    ]);
    expect(pruneHiddenComparisonSorts(sorts, "previousAndPercent")).toEqual([
      { column: "d0", dir: "asc" },
      { column: "m0_prev", dir: "desc" },
      { column: "m0_pct", dir: "desc" },
    ]);
    expect(pruneHiddenComparisonSorts(sorts, undefined)).toEqual([
      { column: "d0", dir: "asc" },
      { column: "m0_pct", dir: "desc" },
    ]);
  });
});
