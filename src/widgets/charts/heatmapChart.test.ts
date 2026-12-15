import { describe, expect, it } from "vitest";
import type { QueryResult } from "../../query/result";
import { themeById } from "../../document/themes";
import type { DataWidget, Field, WidgetStyle } from "../../document/types";
import type { ChartRendererProps } from "../types";
import { buildHeatmapModel, heatmapMatrix, heatmapScale } from "./heatmapChart";
import { DIMMED_OPACITY } from "./options";

const dayField: Field = { id: "day", sourceName: "Day", name: "Day", type: "text", role: "dimension" };
const hourField: Field = { id: "hour", sourceName: "Hour", name: "Hour", type: "number", role: "dimension" };
const dateField: Field = { id: "date", sourceName: "Date", name: "Date", type: "date", role: "dimension" };
const revField: Field = { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" };
const clean = themeById("clean");

const columns = ["d0", "d1", "m0", "x_pos", "y_pos", "x_count", "y_count"];
// Positions say Y order is pm (1) then am (2), although "am" appears first in the rows.
const result: QueryResult = {
  columns,
  rows: [
    ["Mon", "am", 5, 1, 2, 3, 2],
    ["Mon", "pm", 10, 1, 1, 3, 2],
    ["Tue", "pm", 20, 2, 1, 3, 2],
    [null, "am", null, 3, 2, 3, 2],
  ],
};

function props(overrides: Partial<ChartRendererProps> = {}, style: WidgetStyle = {}): ChartRendererProps {
  const widget: DataWidget = {
    id: "hm",
    type: "heatmap",
    dataSourceId: "s",
    layout: { x: 0, y: 0, w: 12, h: 10 },
    query: { dimensions: [{ fieldId: "day" }, { fieldId: "hour" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
    style,
  };
  return {
    widget,
    result,
    dimensionFields: [dayField, hourField],
    metricFields: [revField],
    metricLabels: ["Revenue"],
    theme: clean,
    selectedValues: [],
    width: 480,
    height: 300,
    ...overrides,
  };
}

type Item = { value: [number, number, number]; itemStyle?: { opacity?: number }; label: { show: boolean; formatter?: string; color?: string } };
const seriesData = (model: ReturnType<typeof buildHeatmapModel>) => (model.option.series as { data: Item[] }[])[0]!.data;
const visualMap = (model: ReturnType<typeof buildHeatmapModel>) =>
  model.option.visualMap as { min: number; max: number; inRange: { color: string[] }; show: boolean; calculable: boolean; dimension: number };

describe("heatmapMatrix", () => {
  it("orders axes by the query's positions and drops cells without a value", () => {
    const m = heatmapMatrix(result);
    expect(m.xValues).toEqual(["Mon", "Tue", null]);
    expect(m.yValues).toEqual(["pm", "am"]);
    expect(m.cells).toEqual([
      [0, 1, 5],
      [0, 0, 10],
      [1, 0, 20],
    ]);
    expect([m.min, m.max]).toEqual([5, 20]);
    expect([m.xCount, m.yCount]).toEqual([3, 2]);
  });

  it("falls back to first appearance without position columns", () => {
    const m = heatmapMatrix({ columns: ["d0", "d1", "m0"], rows: [["b", 2, 1], ["a", 1, -3], ["b", 1, 4]] });
    expect(m.xValues).toEqual(["b", "a"]);
    expect(m.yValues).toEqual([2, 1]);
    expect(m.cells).toEqual([[0, 0, 1], [1, 1, -3], [0, 1, 4]]);
    expect([m.min, m.max, m.xCount]).toEqual([-3, 4, null]);
  });

  it("is empty for no rows", () => {
    expect(heatmapMatrix({ columns, rows: [] })).toEqual({ xValues: [], yValues: [], cells: [], min: 0, max: 0, xCount: null, yCount: null });
  });
});

describe("heatmapScale", () => {
  it("runs sequential from a surface tint to the accent over the data range", () => {
    const s = heatmapScale(clean, undefined, 5, 20);
    expect(s).toMatchObject({ kind: "sequential", min: 5, max: 20 });
    expect(s.colors).toHaveLength(2);
    expect(s.colors[1]).toBe(clean.accent);
    expect(s.colors[0]).not.toBe(clean.surface);
  });

  it("centres a diverging scale on zero, negative to positive", () => {
    const s = heatmapScale(clean, "diverging", -4, 10);
    expect(s).toMatchObject({ kind: "diverging", min: -10, max: 10 });
    expect(s.colors[0]).toBe(clean.negative);
    expect(s.colors[2]).toBe(clean.positive);
  });

  it("stays diverging around zero when every value has one sign", () => {
    // All positive: the data sits in the upper half, from the neutral to the positive colour; never the accent scale.
    const positive = heatmapScale(clean, "diverging", 5, 20);
    expect(positive).toMatchObject({ kind: "diverging", min: -20, max: 20 });
    expect(positive.colors).toEqual([clean.negative, expect.any(String), clean.positive]);
    expect(positive.colors).not.toContain(clean.accent);
    // All negative: the lower half, from the negative colour to the neutral.
    expect(heatmapScale(clean, "diverging", -9, -3)).toMatchObject({ kind: "diverging", min: -9, max: 9 });
    // All zeros: a non-empty range centred on 0, so every cell is the neutral middle.
    expect(heatmapScale(clean, "diverging", 0, 0)).toMatchObject({ kind: "diverging", min: -1, max: 1 });
  });
});

describe("buildHeatmapModel", () => {
  it("draws a heatmap series on category axes with a hidden continuous visual map", () => {
    const model = buildHeatmapModel(props());
    expect(model.empty).toBeFalsy();
    const option = model.option as { xAxis: { type: string; data: string[] }; yAxis: { type: string; data: string[]; inverse: boolean } };
    expect(option.xAxis).toMatchObject({ type: "category", data: ["Mon", "Tue", "(null)"] });
    expect(option.yAxis).toMatchObject({ type: "category", data: ["pm", "am"], inverse: true });
    expect(visualMap(model)).toMatchObject({ show: false, calculable: false, dimension: 2, min: 5, max: 20 });
    expect(visualMap(model).inRange.color[1]).toBe(clean.accent);
    expect(seriesData(model).map((d) => d.value)).toEqual([[0, 1, 5], [0, 0, 10], [1, 0, 20]]);
  });

  it("uses the diverging scale when asked and there are negatives", () => {
    const negative: QueryResult = { columns, rows: [["a", "x", -8, 1, 1, 1, 1], ["b", "x", 2, 2, 1, 2, 1]] };
    const model = buildHeatmapModel(props({ result: negative }, { heatmapScale: "diverging" }));
    expect(visualMap(model)).toMatchObject({ min: -8, max: 8 });
    expect(visualMap(model).inRange.color).toEqual([clean.negative, expect.any(String), clean.positive]);
    const positiveOnly = buildHeatmapModel(props({}, { heatmapScale: "diverging" }));
    expect(visualMap(positiveOnly)).toMatchObject({ min: -20, max: 20 });
    expect(visualMap(positiveOnly).inRange.color).toEqual([clean.negative, expect.any(String), clean.positive]);
  });

  it("shows labels only when asked, in a colour that reads on the cell", () => {
    expect(seriesData(buildHeatmapModel(props())).every((d) => !d.label.show)).toBe(true);
    const data = seriesData(buildHeatmapModel(props({}, { showLabels: true })));
    expect(data.map((d) => d.label.formatter)).toEqual(["5", "10", "20"]);
    // The faint low end takes the theme's text colour, the accent end the surface colour.
    expect(data[0]!.label.color).toBe(clean.text);
    expect(data[2]!.label.color).toBe(clean.surface);
  });

  it("hides labels when cells are too small for them", () => {
    const data = seriesData(buildHeatmapModel(props({ width: 60, height: 40 }, { showLabels: true })));
    expect(data.every((d) => !d.label.show)).toBe(true);
  });

  it("maps a cell to its X value and Y value", () => {
    const model = buildHeatmapModel(props());
    expect(model.hitTest?.({ dataIndex: 0, seriesIndex: 0 })).toEqual({ category: "Mon", second: "am" });
    expect(model.hitTest?.({ dataIndex: 2, seriesIndex: 0 })).toEqual({ category: "Tue", second: "pm" });
    expect(model.hitTest?.({ dataIndex: 9, seriesIndex: 0 })).toBeNull();
  });

  it("dims cells whose X value is not selected", () => {
    expect(seriesData(buildHeatmapModel(props())).every((d) => d.itemStyle === undefined)).toBe(true);
    const data = seriesData(buildHeatmapModel(props({ selectedValues: ["Tue"] })));
    expect(data.map((d) => d.itemStyle?.opacity)).toEqual([DIMMED_OPACITY, DIMMED_OPACITY, 1]);
  });

  it("is empty with no cells or before both axes are chosen", () => {
    expect(buildHeatmapModel(props({ result: { columns, rows: [] } })).empty).toBe(true);
    expect(buildHeatmapModel(props({ result: { columns, rows: [["a", "b", null, 1, 1, 1, 1]] } })).empty).toBe(true);
    const oneAxis = props();
    oneAxis.widget = { ...oneAxis.widget, query: { ...oneAxis.widget.query, dimensions: [{ fieldId: "day" }] } };
    expect(buildHeatmapModel(oneAxis).empty).toBe(true);
  });

  it("says when an axis was cut to its top values", () => {
    expect(buildHeatmapModel(props()).note).toBeNull();
    const cut: QueryResult = { columns, rows: [["a", "x", 1, 1, 1, 31, 45]] };
    expect(buildHeatmapModel(props({ result: cut })).note).toBe("Top 1 of 31 Day values · Top 1 of 45 Hour values");
  });

  it("formats date axes by granularity and the fiscal calendar, and the tooltip as X · Y", () => {
    const dated: QueryResult = { columns, rows: [["2024-07-01", "Mon", 1200, 1, 1, 1, 1]] };
    const p = props({ result: dated, dimensionFields: [dateField, dayField], calendar: { fiscalYearStartMonth: 7 } });
    p.widget = { ...p.widget, query: { ...p.widget.query, dimensions: [{ fieldId: "date", granularity: "fiscalQuarter" }, { fieldId: "day" }] } };
    const model = buildHeatmapModel(p);
    const option = model.option as { xAxis: { data: string[] }; tooltip: { formatter: (p: unknown) => string } };
    expect(option.xAxis.data[0]).toMatch(/FY25/);
    const html = option.tooltip.formatter({ value: [0, 0, 1200], color: "#123456" });
    expect(html).toContain("· Mon");
    expect(html).toContain("Revenue");
    expect(html).toContain("1,200");
  });
});
