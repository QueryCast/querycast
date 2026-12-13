import { describe, expect, it } from "vitest";
import { defaultTheme } from "../../document/themes";
import type { DataWidget, Field, WidgetStyle } from "../../document/types";
import type { ChartRendererProps } from "../types";
import { bubbleSizes, buildScatterModel, MAX_SCATTER_GROUPS, scatterPoints } from "./scatter";

const product: Field = { id: "product", sourceName: "product", name: "Product", type: "text", role: "dimension" };
const segment: Field = { id: "segment", sourceName: "segment", name: "Segment", type: "text", role: "dimension" };
const price: Field = { id: "price", sourceName: "price", name: "Price", type: "number", role: "metric", numberFormat: "currency" };
const units: Field = { id: "units", sourceName: "units", name: "Units", type: "number", role: "metric" };
const revenue: Field = { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric" };

function props(style: WidgetStyle, rows: unknown[][], opts: { colour?: boolean; size?: boolean } = {}): ChartRendererProps {
  const dims = opts.colour ? [product, segment] : [product];
  const metrics = opts.size ? [price, units, revenue] : [price, units];
  const widget: DataWidget = {
    id: "w",
    type: "scatter",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 10 },
    query: { dimensions: dims.map((d) => ({ fieldId: d.id })), metrics: metrics.map((f) => ({ fieldId: f.id, agg: "sum" as const })), filters: [], sort: [] },
    style: { showLegend: true, ...style },
  };
  return {
    widget,
    result: { columns: [...dims.map((_, i) => `d${i}`), ...metrics.map((_, i) => `m${i}`)], rows },
    dimensionFields: dims,
    metricFields: metrics,
    metricLabels: metrics.map((f) => f.name),
    theme: defaultTheme,
    selectedValues: [],
    width: 600,
    height: 360,
  };
}

type AnyOption = Record<string, any>;
const opt = (o: unknown) => o as AnyOption;

const rows = [
  ["Widget", 10, 100],
  ["Gadget", 20, 150],
  ["Gizmo", null, 30],
  ["Doohickey", 40, 400],
];

describe("scatterPoints", () => {
  it("maps rows to points by X and Y, leaving out rows without both", () => {
    const { points, dropped } = scatterPoints(props({}, rows));
    expect(dropped).toBe(1);
    expect(points.map((p) => [p.raw, p.x, p.y, p.size])).toEqual([
      ["Widget", 10, 100, null],
      ["Gadget", 20, 150, null],
      ["Doohickey", 40, 400, null],
    ]);
  });

  it("reads the colour group and the bubble size, and hides Y ≤ 0 on a log scale", () => {
    const p = props({}, [["A", 1, 2, "Retail", 9], ["B", 3, 0, "Online", 4]], { colour: true, size: true });
    p.result = { columns: ["d0", "d1", "m0", "m1", "m2"], rows: [["A", "Retail", 1, 2, 9], ["B", "Online", 3, 0, 4]] };
    const { points, hiddenByLog } = scatterPoints(p, true);
    expect(hiddenByLog).toBe(1);
    expect(points).toEqual([{ raw: "A", label: "A", group: "Retail", x: 1, y: 2, size: 9 }]);
  });
});

describe("bubbleSizes", () => {
  it("scales the area with the value (diameter by its square root), with a floor", () => {
    expect(bubbleSizes([100, 25, 0, null, -4], 40, 5)).toEqual([40, 20, 5, 5, 5]);
    expect(bubbleSizes([1, 1], 30)).toEqual([30, 30]);
    // Tiny values keep the smallest size rather than vanishing.
    expect(bubbleSizes([10000, 1], 40, 5)[1]).toBe(5);
  });
});

describe("buildScatterModel", () => {
  it("puts both metrics on value axes in their own formats, named after the metrics", () => {
    const model = buildScatterModel(props({}, rows));
    const o = opt(model.option);
    expect(o.xAxis).toMatchObject({ type: "value", scale: true, name: "Price" });
    expect(o.yAxis).toMatchObject({ type: "value", scale: true, name: "Units" });
    expect(o.xAxis.axisLabel.formatter(25)).toBe("$25");
    expect(o.yAxis.axisLabel.formatter(1500)).toBe("1.5K");
    expect(o.series[0].data.map((d: AnyOption) => d.value)).toEqual([[10, 100], [20, 150], [40, 400]]);
    expect(model.note).toBe("1 point without an X and a Y value left out");
  });

  it("hit-tests a point to its first dimension's value", () => {
    const model = buildScatterModel(props({}, rows));
    expect(model.hitTest!({ seriesIndex: 0, dataIndex: 2 })).toEqual({ category: "Doohickey" });
    expect(model.hitTest!({ seriesIndex: 0, dataIndex: 9 })).toBeNull();
    expect(model.hitTest!({ seriesIndex: 3, dataIndex: 0 })).toBeNull();
  });

  it("colours points by the second dimension, one series and legend entry per value, and folds extra values into Others", () => {
    const p = props({}, [], { colour: true });
    p.result = { columns: ["d0", "d1", "m0", "m1"], rows: [["A", "Retail", 1, 1], ["B", "Online", 2, 2], ["C", "Retail", 3, 3]] };
    const model = buildScatterModel(p);
    const o = opt(model.option);
    expect(o.series.map((s: AnyOption) => s.name)).toEqual(["Retail", "Online"]);
    expect(o.legend.show).toBe(true);
    expect(model.hitTest!({ seriesIndex: 0, dataIndex: 1 })).toEqual({ category: "C" });
    const many = props({}, [], { colour: true });
    many.result = { columns: ["d0", "d1", "m0", "m1"], rows: Array.from({ length: MAX_SCATTER_GROUPS + 3 }, (_, i) => [`P${i}`, `G${i}`, i, i]) };
    const names = opt(buildScatterModel(many).option).series.map((s: AnyOption) => s.name);
    expect(names).toHaveLength(MAX_SCATTER_GROUPS + 1);
    expect(names.at(-1)).toBe("Others");
  });

  it("sizes bubbles by the third metric and shows it in the tooltip", () => {
    const p = props({}, [], { size: true });
    p.result = { columns: ["d0", "m0", "m1", "m2"], rows: [["A", 1, 1, 400], ["B", 2, 2, 100]] };
    const o = opt(buildScatterModel(p).option);
    const [a, b] = o.series[0].data as AnyOption[];
    expect(a!.symbolSize).toBeCloseTo(2 * b!.symbolSize);
    const html = o.tooltip.formatter({ seriesIndex: 0, dataIndex: 0, color: "#000" });
    expect(html).toContain("Revenue");
    expect(html).toContain("400");
  });

  it("fits a trend line on the real X values, and none with a colour dimension", () => {
    const o = opt(buildScatterModel(props({ trendLine: { kind: "linear" } }, rows)).option);
    const trend = (o.series as AnyOption[]).find((s) => s.type === "line")!;
    expect(trend.silent).toBe(true);
    expect(trend.data[0][0]).toBe(10);
    expect(trend.data.at(-1)[0]).toBe(40);
    const coloured = props({ trendLine: { kind: "linear" } }, [], { colour: true });
    coloured.result = { columns: ["d0", "d1", "m0", "m1"], rows: [["A", "x", 1, 1], ["B", "y", 2, 2]] };
    expect(opt(buildScatterModel(coloured).option).series.some((s: AnyOption) => s.type === "line")).toBe(false);
  });

  it("shows the trend's value at the point's X in the point tooltip", () => {
    const o = opt(buildScatterModel(props({ trendLine: { kind: "linear" } }, [["A", 0, 1], ["B", 1, 3], ["C", 10, 21]])).option);
    const html: string = o.tooltip.formatter({ seriesIndex: 0, dataIndex: 1, color: "#000" });
    expect(html).toContain("Linear trend");
    expect(html).toMatch(/Linear trend<\/span><span[^>]*>3</);
    const plain = opt(buildScatterModel(props({}, rows)).option);
    expect(plain.tooltip.formatter({ seriesIndex: 0, dataIndex: 0, color: "#000" })).not.toContain("trend");
  });

  it("breaks the trend line where it dips to 0 or less on a log Y axis, instead of joining across", () => {
    // The least-squares parabola through these points is about 1.03x² − 0.3, below 0 near x = 0.
    const u = [["A", -3, 9], ["B", -1, 0.5], ["C", 0, 0.1], ["D", 1, 0.5], ["E", 3, 9]];
    const o = opt(buildScatterModel(props({ trendLine: { kind: "polynomial" }, logScale: true }, u)).option);
    const trend = (o.series as AnyOption[]).find((s) => s.type === "line")!;
    const data = trend.data as [number, number | null][];
    expect(data).toHaveLength(40);
    expect(data.some(([, y]) => y === null)).toBe(true);
    expect(data.every(([, y]) => y === null || y > 0)).toBe(true);
    expect(data[0]![1]).not.toBeNull();
    expect(data.at(-1)![1]).not.toBeNull();
    // Hovering C (x = 0), where the line is broken, shows no trend value; A, where it is drawn, does.
    const tips = u.map((_, i) => o.tooltip.formatter({ seriesIndex: 0, dataIndex: i, color: "#000" }) as string);
    expect(tips.find((t) => t.includes(">C<"))).not.toContain("trend");
    expect(tips.find((t) => t.includes(">A<"))).toContain("Polynomial trend");
  });

  it("draws reference lines on X (metric 0, vertical) or Y (metric 1, horizontal)", () => {
    const o = opt(buildScatterModel(props({ referenceLines: [{ kind: "median", metric: 0 }, { kind: "max", metric: 1, label: "Best" }, { kind: "average", metric: 2 }] }, rows)).option);
    const data = o.series[0].markLine.data as AnyOption[];
    expect(data).toHaveLength(2);
    expect(data[0]).toMatchObject({ xAxis: 20 });
    expect(data[1]).toMatchObject({ yAxis: 400 });
    expect(data[1]!.label.formatter).toBe("Best · 400");
  });

  it("fixes the Y range from axisMin/axisMax and the X range from axisMin2/axisMax2; a log scale is on Y", () => {
    const model = buildScatterModel(props({ axisMin: 50, axisMax: 500, axisMin2: 0, axisMax2: 50, logScale: true }, [...rows, ["Zero", 5, 0]]));
    const o = opt(model.option);
    expect(o.yAxis).toMatchObject({ type: "log", min: 50, max: 500 });
    expect(o.xAxis).toMatchObject({ type: "value", min: 0, max: 50 });
    expect(model.note).toContain("1 point with Y ≤ 0 hidden on a log scale");
  });

  it("is empty without points, and says why", () => {
    const model = buildScatterModel(props({}, [["A", null, 1]]));
    expect(model.empty).toBe(true);
    expect(model.note).toBe("1 point without an X and a Y value left out");
    expect(buildScatterModel(props({}, [])).empty).toBe(true);
  });

  it("dims points that are not selected", () => {
    const p = { ...props({}, rows), selectedValues: ["Gadget"] };
    const data = opt(buildScatterModel(p).option).series[0].data as AnyOption[];
    expect(data.map((d) => d.itemStyle.opacity)).toEqual([0.25, 1, 0.25]);
  });
});
