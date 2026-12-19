import { describe, expect, it } from "vitest";
import { MAX_CHART_METRICS, MAX_COMBO_SERIES } from "../document/chartStyle";
import type { ChartType } from "../document/types";
import { CHART_META, CHART_TYPES, chartMeta, CONTROL_META, CONTROL_TYPES_LIST, hasCategorySeries, type ChartMeta } from "./meta";

type Capabilities = Pick<ChartMeta,
  "breakdown" | "requiredSlots" | "crossFilterTarget" | "comparison" | "echarts" |
  "responsive" | "rowLimit" | "defaultStyle" | "autoLegend" | "usesCardinality"
>;

const expected: Record<ChartType, Capabilities> = {
  scorecard: {
    breakdown: false,
    requiredSlots: "metric",
    crossFilterTarget: null,
    comparison: true,
    echarts: false,
    responsive: { kind: "compact", medium: [4, 9], narrow: [6, 8] },
    rowLimit: null,
    defaultStyle: { showTitle: false, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
  },
  table: {
    breakdown: false,
    requiredSlots: "dimension-or-metric",
    crossFilterTarget: "a row",
    comparison: true,
    echarts: false,
    responsive: { kind: "block", medium: [15, 36], narrow: [18, 27] },
    rowLimit: { label: "Row limit", appliedBy: "query", defaultValue: 500 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
  },
  bar: {
    breakdown: true,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a bar",
    comparison: true,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Category limit", appliedBy: "query", defaultValue: 10 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: true,
    usesCardinality: true,
  },
  line: {
    breakdown: true,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a point",
    comparison: true,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Category limit", appliedBy: "query" },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: true,
    usesCardinality: false,
  },
  area: {
    breakdown: true,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a point",
    comparison: true,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Category limit", appliedBy: "query" },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: true,
    usesCardinality: false,
  },
  combo: {
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a bar or point",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Category limit", appliedBy: "query", defaultValue: 12 },
    defaultStyle: { showTitle: true, showLegend: true },
    autoLegend: true,
    usesCardinality: true,
  },
  scatter: {
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a point",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 30], narrow: [13, 24] },
    rowLimit: { label: "Point limit", appliedBy: "query", defaultValue: 500 },
    defaultStyle: { showTitle: true, showLegend: true },
    autoLegend: false,
    usesCardinality: false,
  },
  pie: {
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a slice",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [15, 21] },
    rowLimit: { label: "Max slices", appliedBy: "renderer", defaultValue: 10, min: 2 },
    defaultStyle: { showTitle: true, showLegend: true },
    autoLegend: false,
    usesCardinality: true,
  },
  funnel: {
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a stage",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Max stages", appliedBy: "query", defaultValue: 10 },
    defaultStyle: { showTitle: true, showLegend: false, showLabels: true },
    autoLegend: false,
    usesCardinality: true,
  },
  treemap: {
    breakdown: true,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a tile",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Group limit", appliedBy: "query", defaultValue: 20 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: true,
  },
  waterfall: {
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a bar",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Bar limit", appliedBy: "query", defaultValue: 12 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: true,
  },
  gauge: {
    breakdown: false,
    requiredSlots: "metric",
    crossFilterTarget: null,
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [9, 18], narrow: [10, 15] },
    rowLimit: null,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
  },
  heatmap: {
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a cell",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 30], narrow: [15, 24] },
    rowLimit: { label: "X axis values", appliedBy: "query", defaultValue: 20, whenEmpty: 20 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: true,
  },
  pivot: {
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a row",
    comparison: false,
    echarts: false,
    responsive: { kind: "block", medium: [15, 36], narrow: [18, 27] },
    rowLimit: { label: "Row limit", appliedBy: "query", defaultValue: 100 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
  },
  filledMap: {
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "an area",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 30], narrow: [13, 24] },
    rowLimit: { label: "Location limit", appliedBy: "query", defaultValue: 500 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
  },
  bubbleMap: {
    breakdown: false,
    requiredSlots: "dimension-and-metric",
    crossFilterTarget: "a bubble",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 30], narrow: [13, 24] },
    rowLimit: { label: "Location limit", appliedBy: "query", defaultValue: 500 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: false,
  },
  histogram: {
    breakdown: true,
    requiredSlots: "dimension",
    crossFilterTarget: "a bin",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: null,
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: true,
    usesCardinality: false,
  },
  boxplot: {
    breakdown: false,
    requiredSlots: "dimension",
    crossFilterTarget: "a box",
    comparison: false,
    echarts: true,
    responsive: { kind: "block", medium: [12, 27], narrow: [13, 21] },
    rowLimit: { label: "Category limit", appliedBy: "query", defaultValue: 12 },
    defaultStyle: { showTitle: true, showLegend: false },
    autoLegend: false,
    usesCardinality: true,
  },
};

describe("slot labels and click facts", () => {
  it("labels slots that differ and flags the charts with two-dimension clicks and geo dimensions", () => {
    expect(CHART_META.heatmap.dimensionSlotLabels).toEqual(["X axis", "Y axis"]);
    expect(CHART_META.heatmap.cellFilter).toBe(true);
    expect(CHART_META.gauge.metricSlotLabels).toEqual(["Value", "Target"]);
    expect(CHART_META.bubbleMap.metricSlotLabels).toEqual(["Size", "Colour"]);
    // A filled map draws areas, so only countries and regions; a bubble map places any location.
    expect(CHART_META.filledMap.geoDimension).toEqual(["country", "region"]);
    expect(CHART_META.bubbleMap.geoDimension).toEqual(["country", "region", "city", "latlong"]);
    expect(chartMeta("bar").cellFilter).toBeUndefined();
  });

  it("sets per-chart sort caps: unlimited on table and pivot, 2 on secondary-sort charts, 1 on waterfall and maps", () => {
    const withSort = CHART_TYPES.filter((type) => chartMeta(type).rowLimit !== null);
    expect(withSort.filter((type) => chartMeta(type).maxSorts === undefined)).toEqual(["table", "pivot"]);
    expect(withSort.filter((type) => chartMeta(type).maxSorts === 2)).toEqual(["bar", "line", "area", "combo", "pie", "scatter", "funnel", "treemap", "heatmap"]);
    expect(withSort.filter((type) => chartMeta(type).maxSorts === 1)).toEqual(["waterfall", "filledMap", "bubbleMap", "boxplot"]);
    const withoutSort = CHART_TYPES.filter((type) => chartMeta(type).rowLimit === null);
    expect(withoutSort).toEqual(["scorecard", "gauge", "histogram"]);
    expect(withoutSort.every((type) => chartMeta(type).maxSorts === undefined)).toBe(true);
  });

  it("names the charts with no Legend or Data labels switch", () => {
    const without = (key: "legend" | "dataLabels") => CHART_TYPES.filter((t) => chartMeta(t)[key] === false).sort();
    expect(without("legend")).toEqual(["boxplot", "bubbleMap", "filledMap", "funnel", "gauge", "heatmap", "treemap", "waterfall"]);
    expect(without("dataLabels")).toEqual(["boxplot", "bubbleMap", "filledMap", "gauge"]);
  });

  it("phase D: scatter slots and minimums, combo limits, area breakdown", () => {
    expect(CHART_META.scatter).toMatchObject({
      maxDimensions: 2,
      dimensionSlotLabels: ["Point", "Colour"],
      maxMetrics: 3,
      metricSlotLabels: ["X axis", "Y axis", "Bubble size"],
      minMetrics: 2,
      drill: false,
    });
    expect(chartMeta("scatter").minDimensions).toBeUndefined();
    expect(CHART_META.heatmap.minDimensions).toBe(2);
    expect(CHART_META.combo).toMatchObject({ maxDimensions: 1, maxMetrics: 6, breakdown: false, comparison: false });
    expect(CHART_META.area).toMatchObject({ maxDimensions: 2, maxMetrics: 6, breakdown: true, comparison: true });
  });
});

describe("Style tab facts", () => {
  it("lists the charts with chart options, value axes and category series", () => {
    const having = (key: "chartOptions" | "valueAxes" | "categorySeries") => CHART_TYPES.filter((t) => chartMeta(t)[key] === true);
    expect(having("chartOptions")).toEqual(["bar", "line", "area", "combo", "pie", "scatter", "histogram"]);
    expect(having("valueAxes")).toEqual(["bar", "line", "area", "combo", "scatter"]);
    expect(having("categorySeries")).toEqual(["bar", "line", "area", "combo"]);
    expect(CHART_TYPES.filter(hasCategorySeries)).toEqual(having("categorySeries"));
  });

  it("every chart with value axes fits the validator's metric index limit (reference lines, combo series)", () => {
    const valueAxes = CHART_TYPES.filter((t) => chartMeta(t).valueAxes);
    expect(Math.max(...valueAxes.map((t) => chartMeta(t).maxMetrics))).toBe(MAX_CHART_METRICS);
    expect(CHART_META.combo.maxMetrics).toBe(MAX_COMBO_SERIES);
  });
});

describe("chart capabilities", () => {
  it.each(CHART_TYPES)("%s", (type) => {
    expect(CHART_META[type]).toMatchObject(expected[type]);
  });
});

describe("control types", () => {
  it("lists every control type exactly once", () => {
    expect([...CONTROL_TYPES_LIST].sort()).toEqual(Object.keys(CONTROL_META).sort());
  });
});
