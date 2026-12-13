import { describe, expect, it } from "vitest";
import { defaultTheme } from "../../document/themes";
import type { DataWidget, Field, WidgetStyle } from "../../document/types";
import type { ChartRendererProps } from "../types";
import { buildBarModel, buildLineModel, percentStack, type CartesianModelProps } from "./options";

const month: Field = { id: "date", sourceName: "date", name: "Month", type: "date", role: "dimension" };
const channel: Field = { id: "channel", sourceName: "channel", name: "Channel", type: "text", role: "dimension" };
const revenue: Field = { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric" };
const cost: Field = { id: "cost", sourceName: "cost", name: "Cost", type: "number", role: "metric" };

function props(type: "area" | "line" | "bar", style: WidgetStyle, rows: unknown[][], opts: { breakdown?: boolean; metrics?: Field[] } = {}): CartesianModelProps {
  const metrics = opts.metrics ?? [revenue, cost];
  const widget: DataWidget = {
    id: "w",
    type,
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 9 },
    query: {
      dimensions: opts.breakdown ? [{ fieldId: "date", granularity: "month" }, { fieldId: "channel" }] : [{ fieldId: "date", granularity: "month" }],
      metrics: metrics.map((f) => ({ fieldId: f.id, agg: "sum" as const })),
      filters: [],
      sort: [{ column: "d0", dir: "asc" }],
    },
    style,
  };
  const base: ChartRendererProps = {
    widget,
    result: opts.breakdown
      ? { columns: ["d0", "d1", ...metrics.map((_, i) => `m${i}`), "other"], rows }
      : { columns: ["d0", ...metrics.map((_, i) => `m${i}`)], rows },
    dimensionFields: opts.breakdown ? [month, channel] : [month],
    metricFields: metrics,
    metricLabels: metrics.map((f) => f.name),
    theme: defaultTheme,
    selectedValues: [],
    width: 600,
    height: 320,
  };
  return { ...base, clickable: true, contextMenuEnabled: true };
}

type AnyOption = Record<string, any>;
const opt = (o: unknown) => o as AnyOption;
const values = (s: AnyOption) => (s.data as AnyOption[]).map((d) => d.value);

const rows = [
  ["2024-01-01", 30, 10],
  ["2024-02-01", 60, 40],
  ["2024-03-01", null, 0],
];

describe("percentStack", () => {
  it("turns each position into shares of its total", () => {
    expect(percentStack([[30, 60, null], [10, 40, 0]])).toEqual([[0.75, 0.6, null], [0.25, 0.4, null]]);
  });

  it("uses absolute values so a negative value still takes its share, drawn above 0 so the stack fills 0–100%", () => {
    expect(percentStack([[-1], [3]])).toEqual([[0.25], [0.75]]);
  });

  it("handles ragged and empty input", () => {
    expect(percentStack([])).toEqual([]);
    expect(percentStack([[2], [2, 4]])).toEqual([[0.5, null], [0.5, 1]]);
  });
});

describe("area chart model", () => {
  it("is a filled line chart that is not stacked unless asked", () => {
    const o = opt(buildLineModel(props("area", {}, rows)).option);
    expect(o.series.map((s: AnyOption) => [s.type, s.stack, Boolean(s.areaStyle)])).toEqual([["line", undefined, true], ["line", undefined, true]]);
  });

  it("stacks when Stacked is on", () => {
    const o = opt(buildLineModel(props("area", { stacked: true }, rows)).option);
    expect(o.series.map((s: AnyOption) => s.stack)).toEqual(["total", "total"]);
  });

  it("100% stacked: shares per category on a 0–100% axis, with the share and the value in the tooltip", () => {
    const model = buildLineModel(props("area", { percentStacked: true }, rows));
    const o = opt(model.option);
    expect(o.series.map((s: AnyOption) => s.stack)).toEqual(["total", "total"]);
    expect(values(o.series[0])).toEqual([0.75, 0.6, null]);
    expect(values(o.series[1])).toEqual([0.25, 0.4, null]);
    expect(o.yAxis).toMatchObject({ min: 0, max: 1 });
    expect(o.yAxis.axisLabel.formatter(0.5)).toBe("50%");
    const html: string = o.tooltip.formatter([
      { seriesIndex: 0, dataIndex: 1, value: 0.6, seriesName: "Revenue", color: "#000" },
      { seriesIndex: 1, dataIndex: 1, value: 0.4, seriesName: "Cost", color: "#111" },
    ]);
    expect(html).toContain("60% · 60");
    expect(html).toContain("40% · 40");
  });

  it("100% stacked draws a negative value as its share of the stack, and the tooltip keeps its sign", () => {
    const refund: Field = { id: "refund", sourceName: "refund", name: "Refund", type: "number", role: "metric" };
    const o = opt(buildLineModel(props("area", { percentStacked: true }, [["2024-01-01", 30, -10]], { metrics: [revenue, refund] })).option);
    expect(values(o.series[0])).toEqual([0.75]);
    expect(values(o.series[1])).toEqual([0.25]);
    const html: string = o.tooltip.formatter([
      { seriesIndex: 0, dataIndex: 0, value: 0.75, seriesName: "Revenue", color: "#000" },
      { seriesIndex: 1, dataIndex: 0, value: 0.25, seriesName: "Refund", color: "#111" },
    ]);
    expect(html).toContain("75% · 30");
    expect(html).toMatch(/25% · (-|−)10/);
  });

  it("100% stacked ignores the axis range and a log scale, and reads a constant reference line as a percent", () => {
    const model = buildLineModel(props("area", { percentStacked: true, axisMin: 0.2, axisMax: 0.8, logScale: true, referenceLines: [{ kind: "constant", value: 50, label: "Half" }] }, rows));
    const o = opt(model.option);
    expect(o.yAxis).toMatchObject({ type: "value", min: 0, max: 1 });
    expect(o.series[0].markLine.data[0]).toMatchObject({ yAxis: 0.5 });
    expect(o.series[0].markLine.data[0].label.formatter).toBe("Half · 50%");
  });

  it("normalises each breakdown stack (one per metric) on its own", () => {
    const breakdownRows = [
      ["2024-01-01", "Web", 30, false],
      ["2024-01-01", "Store", 10, false],
      ["2024-02-01", "Web", 20, false],
      ["2024-02-01", "Store", 20, false],
    ];
    const o = opt(buildLineModel(props("area", { percentStacked: true }, breakdownRows, { breakdown: true, metrics: [revenue] })).option);
    expect(o.series.map((s: AnyOption) => values(s))).toEqual([[0.75, 0.5], [0.25, 0.5]]);
  });

  it("takes the phase C options: legend position, trend lines and missing data", () => {
    const sparse = [["2024-01-01", 1, 1], ["2024-03-01", 3, 3]];
    const model = buildLineModel(props("area", { legendPosition: "bottom", showLegend: true, trendLine: { kind: "linear" }, missingData: "zero" }, sparse));
    const o = opt(model.option);
    expect(o.legend.bottom).toBe(2);
    expect(model.categoryCount).toBe(3);
    expect(values(o.series[0])).toEqual([1, 0, 3]);
    expect((o.series as AnyOption[]).filter((s) => s.silent)).toHaveLength(2);
  });
});

describe("axis range and reference lines on bar and line charts", () => {
  it("fixes the value axis of a line chart and of a horizontal bar chart", () => {
    expect(opt(buildLineModel(props("line", { axisMin: 0, axisMax: 100 }, rows)).option).yAxis).toMatchObject({ min: 0, max: 100 });
    const bar = opt(buildBarModel(props("bar", { axisMax: 70, horizontal: true }, rows)).option);
    expect(bar.xAxis).toMatchObject({ type: "value", max: 70 });
  });

  it("ignores an end of 0 or less on a log axis", () => {
    const o = opt(buildLineModel(props("line", { logScale: true, axisMin: 0, axisMax: 100 }, rows)).option);
    expect(o.yAxis.type).toBe("log");
    expect(o.yAxis.min).toBeUndefined();
    expect(o.yAxis.max).toBe(100);
  });

  it("draws a horizontal bar chart's reference line vertically, and stretches the axis to a target above the data", () => {
    const bar = opt(buildBarModel(props("bar", { horizontal: true, referenceLines: [{ kind: "constant", value: 90 }] }, rows)).option);
    // Its label sits above the top end, which on the inverted category axis is the line's start.
    expect(bar.series[0].markLine.data[0]).toMatchObject({ xAxis: 90, label: { position: "start" } });
    expect(bar.xAxis.max({ min: 0, max: 60 })).toBe(100);
  });

  it("measures a statistic over the metric's shown values (after missing-data filling)", () => {
    const o = opt(buildLineModel(props("line", { missingData: "zero", referenceLines: [{ kind: "average", metric: 1 }] }, [["2024-01-01", 1, 30], ["2024-03-01", 3, 60]])).option);
    expect(o.series[1].markLine.data[0].yAxis).toBe(30);
  });

  it("on a log scale a statistic skips values at or below zero (they aren't drawn)", () => {
    const o = opt(buildLineModel(props("line", { logScale: true, referenceLines: [{ kind: "min" }] }, [["2024-01-01", 0, 1], ["2024-02-01", -5, 1], ["2024-03-01", 40, 1], ["2024-04-01", 20, 1]])).option);
    expect(o.series[0].markLine.data[0].yAxis).toBe(20);
  });
});
