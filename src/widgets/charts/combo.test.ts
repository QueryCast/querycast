import { describe, expect, it } from "vitest";
import { defaultTheme } from "../../document/themes";
import type { DataWidget, Field, MetricRef, WidgetStyle } from "../../document/types";
import type { ChartRendererProps } from "../types";
import { buildComboModel, comboAxes } from "./combo";
import type { CartesianModelProps } from "./options";

const region: Field = { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" };
const revenue: Field = { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", numberFormat: "currency" };
const margin: Field = { id: "margin", sourceName: "margin", name: "Margin", type: "number", role: "metric", semantic: "percent" };
const units: Field = { id: "units", sourceName: "units", name: "Units", type: "number", role: "metric" };

const m = (fieldId: string): MetricRef => ({ fieldId, agg: "sum" });

function props(style: WidgetStyle, metrics: Field[] = [revenue, margin], rows: unknown[][] = [["North", 1200, 0.12, 30], ["South", 800, 0.3, 50], ["East", 400, 0.25, 10]]): CartesianModelProps {
  const widget: DataWidget = {
    id: "w",
    type: "combo",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 9 },
    query: { dimensions: [{ fieldId: "region" }], metrics: metrics.map((f) => m(f.id)), filters: [], sort: [] },
    style: { showLegend: true, ...style },
  };
  const base: ChartRendererProps = {
    widget,
    result: { columns: ["d0", ...metrics.map((_, i) => `m${i}`)], rows: rows.map((r) => r.slice(0, metrics.length + 1)) },
    dimensionFields: [region],
    metricFields: metrics,
    metricLabels: metrics.map((f) => f.name),
    theme: defaultTheme,
    selectedValues: [],
    width: 640,
    height: 320,
  };
  return { ...base, clickable: true, contextMenuEnabled: true };
}

type AnyOption = Record<string, any>;
const opt = (o: unknown) => o as AnyOption;

describe("comboAxes", () => {
  it("defaults to bars on the left for the first metric and lines on the right for the rest", () => {
    const axes = comboAxes({}, [m("a"), m("b"), m("c")]);
    expect(axes.series).toEqual([
      { type: "bar", axis: "left" },
      { type: "line", axis: "right" },
      { type: "line", axis: "right" },
    ]);
    expect(axes.left).toEqual({ used: true, formatMetric: 0 });
    expect(axes.right).toEqual({ used: true, formatMetric: 1 });
  });

  it("follows saved entries, field by field, and formats each axis with its first metric", () => {
    const axes = comboAxes({ comboSeries: [{ axis: "right" }, { type: "bar", axis: "left" }, {}] }, [m("a"), m("b"), m("c")]);
    expect(axes.series).toEqual([
      { type: "bar", axis: "right" },
      { type: "bar", axis: "left" },
      { type: "line", axis: "right" },
    ]);
    expect(axes.left.formatMetric).toBe(1);
    expect(axes.right.formatMetric).toBe(0);
  });

  it("leaves a side unused when no metric is on it", () => {
    expect(comboAxes({}, [m("a")]).right).toEqual({ used: false, formatMetric: null });
    expect(comboAxes({ comboSeries: [{ axis: "right" }] }, [m("a")]).left).toEqual({ used: false, formatMetric: null });
  });
});

describe("buildComboModel", () => {
  it("lays out category labels in the width a side legend leaves, as bar charts do", () => {
    const rows = [["North East", 1, 2], ["South West", 3, 4], ["Central Hub", 5, 6], ["Far Islands", 7, 8]];
    const build = (style: WidgetStyle, width: number) => opt(buildComboModel({ ...props({ showLegend: true, ...style }, [revenue, margin], rows), width }).option);
    const label = (o: AnyOption) => ({ rotate: o.xAxis.axisLabel.rotate, width: o.xAxis.axisLabel.width, text: o.xAxis.axisLabel.formatter("Central Hub") });
    const right = build({ legendPosition: "right" }, 320);
    expect(label(right)).toEqual(label(build({}, 320 - right.legend.width - 8)));
    expect(label(right)).not.toEqual(label(build({}, 320)));
  });

  it("draws bars on the left axis and a line on the right one, each axis in its first metric's format", () => {
    const model = buildComboModel(props({}));
    const o = opt(model.option);
    expect(o.series.map((s: AnyOption) => [s.type, s.yAxisIndex])).toEqual([["bar", 0], ["line", 1]]);
    const [left, right] = o.yAxis as [AnyOption, AnyOption];
    expect(left.show).toBe(true);
    expect(right.show).toBe(true);
    expect(left.axisLabel.formatter(1500)).toBe("$1.5K");
    expect(right.axisLabel.formatter(0.25)).toBe("25%");
    expect(left.splitLine.show).toBe(true);
    expect(right.splitLine.show).toBe(false);
    expect(right.alignTicks).toBe(true);
  });

  it("hides the right axis when every metric is on the left, and moves the grid lines to the right axis when it is alone", () => {
    const left = opt(buildComboModel(props({ comboSeries: [{}, { axis: "left" }] })).option).yAxis as AnyOption[];
    expect(left.map((a) => a.show)).toEqual([true, false]);
    const right = opt(buildComboModel(props({ comboSeries: [{ axis: "right" }, { axis: "right" }] })).option).yAxis as AnyOption[];
    expect(right.map((a) => a.show)).toEqual([false, true]);
    expect(right[1]!.splitLine.show).toBe(true);
  });

  it("switches a metric to bars or a line", () => {
    const o = opt(buildComboModel(props({ comboSeries: [{ type: "line" }, { type: "bar" }] })).option);
    expect(o.series.map((s: AnyOption) => s.type)).toEqual(["line", "bar"]);
  });

  it("fixes each axis' range from its own min and max", () => {
    const o = opt(buildComboModel(props({ axisMin: 0, axisMax: 2000, axisMin2: 0.1, axisMax2: 0.5 })).option);
    expect(o.yAxis[0]).toMatchObject({ min: 0, max: 2000 });
    expect(o.yAxis[1]).toMatchObject({ min: 0.1, max: 0.5 });
    // A fixed range keeps each axis' own ticks.
    expect(o.yAxis[1].alignTicks).toBeUndefined();
    expect(opt(buildComboModel(props({ axisMax: 2000 })).option).yAxis[1].alignTicks).toBeUndefined();
  });

  it("puts a reference line on its metric's axis, measuring that metric", () => {
    const o = opt(buildComboModel(props({ referenceLines: [{ kind: "average", metric: 1 }, { kind: "constant", value: 1000, label: "Target" }] })).option);
    expect(o.series[1].markLine.data[0].yAxis).toBeCloseTo((0.12 + 0.3 + 0.25) / 3);
    expect(o.series[1].markLine.data[0].label.formatter).toBe("Average · 22.3%");
    expect(o.series[0].markLine.data[0]).toMatchObject({ yAxis: 1000 });
    expect(o.series[0].markLine.data[0].label.formatter).toBe("Target · $1,000.00");
  });

  it("draws a trend line on its metric's axis", () => {
    const o = opt(buildComboModel(props({ trendLine: { kind: "linear" } })).option);
    const trends = (o.series as AnyOption[]).filter((s) => s.silent);
    expect(trends.map((s) => s.yAxisIndex)).toEqual([undefined, 1]);
  });

  it("turns both axes logarithmic and counts the hidden values", () => {
    const model = buildComboModel(props({ logScale: true }, [revenue, units], [["North", 1200, 0], ["South", 800, 50]]));
    expect(opt(model.option).yAxis.map((a: AnyOption) => a.type)).toEqual(["log", "log"]);
    expect(model.note).toBe("1 value ≤ 0 hidden on a log scale");
    // A combo never stacks, so an imported `stacked` leaves the log scale on (as the Style tab's switch shows it).
    const imported = buildComboModel(props({ logScale: true, stacked: true }, [revenue, units], [["North", 1200, 0], ["South", 800, 50]]));
    expect(opt(imported.option).yAxis.map((a: AnyOption) => a.type)).toEqual(["log", "log"]);
  });

  it("hit-tests a category and dims what is not selected", () => {
    const p = props({});
    const model = buildComboModel({ ...p, selectedValues: ["South"] });
    expect(model.hitTest(1, 0)).toEqual({ category: "South" });
    expect(model.hitTest(5)).toBeNull();
    const bars = opt(model.option).series[0].data as AnyOption[];
    expect(bars.map((d) => d.itemStyle.opacity)).toEqual([0.25, 1, 0.25]);
  });

  it("fills missing dates as on line charts", () => {
    const month: Field = { id: "date", sourceName: "date", name: "Month", type: "date", role: "dimension" };
    const p = props({ missingData: "zero" }, [revenue], [["2024-01-01", 5], ["2024-03-01", 7]]);
    p.widget.query.dimensions = [{ fieldId: "date", granularity: "month" }];
    p.dimensionFields = [month];
    const model = buildComboModel(p);
    expect(model.categoryCount).toBe(3);
    expect((opt(model.option).series[0].data as AnyOption[]).map((d) => d.value)).toEqual([5, 0, 7]);
  });
});
