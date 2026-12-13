import { describe, expect, it } from "vitest";
import type { ChartType, QuerySpec, WidgetStyle } from "../../document/types";
import { isChartStacked, isPercentStacked } from "./stacking";

const query = (dimensions: number, metrics = 2): QuerySpec => ({
  dimensions: Array.from({ length: dimensions }, (_, i) => ({ fieldId: `d${i}` })),
  metrics: Array.from({ length: metrics }, (_, i) => ({ fieldId: `m${i}`, agg: "sum" as const })),
  filters: [],
  sort: [],
});
const stacked = (type: ChartType, style: WidgetStyle, dimensions = 1, metrics = 2) =>
  isChartStacked({ type, style, query: query(dimensions, metrics) });

describe("isChartStacked", () => {
  it("stacks a bar chart as saved, or by default under a breakdown", () => {
    expect(stacked("bar", {})).toBe(false);
    expect(stacked("bar", {}, 2, 1)).toBe(true);
    expect(stacked("bar", { stacked: false }, 2)).toBe(false);
    expect(stacked("bar", { stacked: true })).toBe(true);
  });

  it("stacks line and area charts only when asked; 100% stacked implies stacked on an area chart", () => {
    expect(stacked("line", {}, 2)).toBe(false);
    expect(stacked("line", { stacked: true })).toBe(true);
    expect(stacked("area", { stacked: true })).toBe(true);
    expect(stacked("area", { percentStacked: true })).toBe(true);
    expect(stacked("line", { percentStacked: true })).toBe(false);
  });

  it("doesn't stack one series, so a saved Stacked can't keep the log scale off (it comes back with a second series)", () => {
    expect(stacked("bar", { stacked: true }, 1, 1)).toBe(false);
    expect(stacked("line", { stacked: true }, 1, 1)).toBe(false);
    expect(stacked("area", { stacked: true }, 1, 1)).toBe(false);
    // A 100% stacked area is drawn on a 0–100% axis whatever its series count.
    expect(stacked("area", { percentStacked: true }, 1, 1)).toBe(true);
  });

  it("never stacks a combo or scatter chart, whatever an imported style says", () => {
    expect(stacked("combo", { stacked: true })).toBe(false);
    expect(stacked("scatter", { stacked: true, percentStacked: true }, 2)).toBe(false);
    expect(stacked("pie", { stacked: true })).toBe(false);
  });
});

describe("isPercentStacked", () => {
  it("is only an area chart's 100% stacking", () => {
    expect(isPercentStacked("area", { percentStacked: true })).toBe(true);
    expect(isPercentStacked("area", { stacked: true })).toBe(false);
    expect(isPercentStacked("line", { percentStacked: true })).toBe(false);
    expect(isPercentStacked("combo", { percentStacked: true })).toBe(false);
  });
});
