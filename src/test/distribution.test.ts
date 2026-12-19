import { describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import { defaultTheme } from "../document/themes";
import type { DataSource, DataWidget, FilterState, QuerySpec, WidgetStyle } from "../document/types";
import { MAX_HISTOGRAM_COMPUTED_BINS } from "../query/histogramQuery";
import { buildHistogramModel } from "../widgets/charts/histogram";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "orders",
  name: "Orders",
  kind: "csv",
  fileName: "orders.csv",
  fields: [
    { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
    { id: "amount", sourceName: "Amount", name: "Amount", type: "number", role: "metric" },
  ],
};

type Row = { Region: string | null; Amount: number | null };

function widget(type: "histogram" | "boxplot", query: Partial<QuerySpec>, style: WidgetStyle = {}): DataWidget {
  return {
    id: `w_${type}`,
    type,
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 24, h: 14 },
    query: { dimensions: [], metrics: [], filters: [], sort: [], ...query },
    style,
  };
}

const countCard: DataWidget = {
  id: "sc",
  type: "scorecard",
  dataSourceId: source.id,
  layout: { x: 0, y: 0, w: 6, h: 4 },
  query: { dimensions: [], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
  style: {},
};

async function run(w: DataWidget, rows: Row[], filters: FilterState = {}) {
  const report = { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [w] }] };
  const result = await runWidgetQuery({ report, widgetId: w.id, interaction: { filters, drill: {} }, rows });
  if (!("main" in result)) throw new Error("expected chart result");
  return result.main;
}

function axisLabels(w: DataWidget, result: Awaited<ReturnType<typeof run>>) {
  const model = buildHistogramModel({
    widget: w,
    result,
    dimensionFields: [source.fields[1]!],
    metricFields: [],
    metricLabels: [],
    theme: defaultTheme,
    selectedValues: [],
    width: 600,
    height: 300,
  });
  return (model.option as { xAxis: { data: string[] } }).xAxis.data;
}

function lastBinRange(w: DataWidget, result: Awaited<ReturnType<typeof run>>) {
  const model = buildHistogramModel({
    widget: w,
    result,
    dimensionFields: [source.fields[1]!],
    metricFields: [],
    metricLabels: [],
    theme: defaultTheme,
    selectedValues: [],
    onElementRangeClick: () => {},
    width: 600,
    height: 300,
  });
  const bars = (model.option as { xAxis: { data: string[] } }).xAxis.data.length;
  return model.hitTest!({ seriesIndex: 0, dataIndex: bars - 1 })!.range;
}

describe("distribution query results in DuckDB", () => {
  it("computes automatic nice bins, respects null counts, and applies explicit bin count & width overrides", async () => {
    const data: Row[] = [
      ...Array.from({ length: 10 }, (_, i) => ({ Region: i < 5 ? "West" : "East", Amount: i * 10 })),
      { Region: "West", Amount: 100 },
      { Region: "East", Amount: null },
    ];

    // Auto nice bins on [0, 100] with n=11 -> target 5 -> raw 20 -> nice step 20 -> 5 bins [0,20)..[80,100].
    const autoRes = await run(widget("histogram", { dimensions: [{ fieldId: "amount" }] }), data);
    const col = (name: string) => autoRes.columns.indexOf(name);
    expect(autoRes.rows.map((r) => [r[col("bin")], r[col("bin_start")], r[col("bin_end")], r[col("m0")]])).toEqual([
      [0, 0, 20, 2],
      [1, 20, 40, 2],
      [2, 40, 60, 2],
      [3, 60, 80, 2],
      [4, 80, 100, 3], // 80, 90, and 100 (upper boundary clamped into last bin)
    ]);
    expect(autoRes.rows[0]![col("null_count")]).toBe(1);

    // Explicit binCount = 4 -> 4 equal bins of width 25.
    const countRes = await run(
      widget("histogram", { dimensions: [{ fieldId: "amount" }] }, { histogramBinCount: 4 }),
      data,
    );
    expect(countRes.rows[0]![countRes.columns.indexOf("bin_step")]).toBe(25);
    expect(countRes.rows[0]![countRes.columns.indexOf("bin_count")]).toBe(4);
    expect(countRes.rows.reduce((sum, r) => sum + Number(r[countRes.columns.indexOf("m0")]), 0)).toBe(11);

    // Explicit binWidth = 50 -> 2 bins [0, 50) and [50, 100].
    const widthRes = await run(
      widget("histogram", { dimensions: [{ fieldId: "amount" }] }, { histogramBinWidth: 50 }),
      data,
    );
    expect(widthRes.rows.map((r) => [r[widthRes.columns.indexOf("bin_start")], r[widthRes.columns.indexOf("bin_end")], r[widthRes.columns.indexOf("m0")]])).toEqual([
      [0, 50, 5],
      [50, 100, 6],
    ]);
  });

  it("matches every bin count with its cross-filter range on non-round edges, large 1e15 values, and inclusive last bin", async () => {
    const cases: { rows: Row[]; style: WidgetStyle }[] = [
      {
        rows: [
          { Region: "A", Amount: 0.12345678901276 },
          { Region: "B", Amount: 0.5 },
          { Region: "C", Amount: 0.98765432109844 },
        ],
        style: { histogramBinCount: 3 },
      },
      {
        rows: [
          { Region: "A", Amount: 1e15 },
          { Region: "B", Amount: 1e15 + 10 },
          { Region: "C", Amount: 1e15 + 20 },
        ],
        style: { histogramBinCount: 3 },
      },
      {
        rows: [0, 0.1, 0.2, 0.3, 0.4, 0.5].map((Amount) => ({ Region: "A", Amount })),
        style: { histogramBinWidth: 0.1 },
      },
    ];

    for (const { rows, style } of cases) {
      const histWidget = widget("histogram", { dimensions: [{ fieldId: "amount" }] }, style);
      const res = await run(histWidget, rows);
      const model = buildHistogramModel({
        widget: histWidget,
        result: res,
        dimensionFields: [source.fields[1]!],
        metricFields: [],
        metricLabels: [],
        theme: defaultTheme,
        selectedValues: [],
        onElementRangeClick: () => {},
        width: 600,
        height: 300,
      });
      const seriesData = (model.option as { series: { data: { value: number }[] }[] }).series[0]!.data;
      let filteredSum = 0;
      for (let i = 0; i < seriesData.length; i++) {
        const barCount = seriesData[i]!.value;
        const range = model.hitTest!({ seriesIndex: 0, dataIndex: i })!.range!;
        const filtered = await run(countCard, rows, {
          "xf:w_histogram": {
            dataSourceId: source.id,
            sourceWidgetId: histWidget.id,
            clause: {
              kind: "range",
              dimension: { fieldId: "amount" },
              from: range.from,
              to: range.to,
              ...(range.toExclusive && { toExclusive: true }),
            },
          },
        });
        const matched = Number(filtered.rows[0]![0]);
        expect(matched).toBe(barCount);
        filteredSum += matched;
      }
      expect(filteredSum).toBe(rows.length);
    }
  });

  it("keeps integer steps without combing on whole-number data and handles all-NULL and huge bin counts safely", async () => {
    // 1,000 whole-number ratings 1..5 -> 5 bins of width 1 with zero empty bins.
    const ratings: Row[] = Array.from({ length: 1000 }, (_, i) => ({ Region: "A", Amount: (i % 5) + 1 }));
    const autoRatings = await run(widget("histogram", { dimensions: [{ fieldId: "amount" }] }), ratings);
    const rc = (n: string) => autoRatings.columns.indexOf(n);
    expect(autoRatings.rows[0]![rc("bin_step")]).toBe(1);
    expect(autoRatings.rows[0]![rc("bin_count")]).toBe(5);
    expect(autoRatings.rows.map((r) => [r[rc("bin_start")], r[rc("m0")]])).toEqual([
      [1, 200],
      [2, 200],
      [3, 200],
      [4, 200],
      [5, 200],
    ]);
    const ratingsWidget = widget("histogram", { dimensions: [{ fieldId: "amount" }] });
    expect(axisLabels(ratingsWidget, autoRatings)).toEqual(["1", "2", "3", "4", "5"]);
    // Width 2 on 1..5 starts at 0: [0,2) and [2,4), then the last bin [4,5] is inclusive.
    const pairsWidget = widget("histogram", { dimensions: [{ fieldId: "amount" }] }, { histogramBinWidth: 2 });
    const pairs = await run(pairsWidget, ratings);
    expect(axisLabels(pairsWidget, pairs)).toEqual(["0–1", "2–3", "4–5"]);
    // The inclusive last bin stops at the maximum, so its filter matches its label.
    expect(lastBinRange(pairsWidget, pairs)).toEqual({ from: 4, to: 5 });

    // An explicit width of 1 gives every integer its own bin, like Auto.
    const unitWidget = widget("histogram", { dimensions: [{ fieldId: "amount" }] }, { histogramBinWidth: 1 });
    const unit = await run(unitWidget, ratings);
    const uc = (n: string) => unit.columns.indexOf(n);
    expect(unit.rows.map((r) => r[uc("m0")])).toEqual([200, 200, 200, 200, 200]);
    expect(lastBinRange(unitWidget, unit)).toEqual({ from: 5, to: 5 });

    // Single-integer bins near 1e15 fall back to full values when compact labels would collide.
    const large = [0, 1, 2, 3, 4].map((i) => ({ Region: "A", Amount: 1e15 + i }));
    const largeLabels = axisLabels(ratingsWidget, await run(ratingsWidget, large));
    expect(new Set(largeLabels).size).toBe(5);

    // Count mode on integers keeps integer bin step and edges (no 43.43).
    const intCount = await run(
      widget("histogram", { dimensions: [{ fieldId: "amount" }] }, { histogramBinCount: 7 }),
      Array.from({ length: 101 }, (_, i) => ({ Region: "A", Amount: i })),
    );
    const ic = (n: string) => intCount.columns.indexOf(n);
    expect(Number.isInteger(intCount.rows[0]![ic("bin_step")])).toBe(true);
    expect(intCount.rows[0]![ic("bin_step")]).toBe(15);

    // Huge bin count (width 1e-9 over 1e12 -> 1e21 bins): no BIGINT overflow, returns capped metadata row.
    const huge = await run(
      widget("histogram", { dimensions: [{ fieldId: "amount" }] }, { histogramBinWidth: 1e-9 }),
      [{ Region: "A", Amount: 0 }, { Region: "A", Amount: 1e12 }],
    );
    expect(huge.rows).toHaveLength(1);
    expect(huge.rows[0]![huge.columns.indexOf("bin")]).toBeNull();
    expect(Number(huge.rows[0]![huge.columns.indexOf("bin_count")])).toBeGreaterThan(MAX_HISTOGRAM_COMPUTED_BINS);

    // All-NULL column returns metadata row with null_count intact.
    const allNull = await run(
      widget("histogram", { dimensions: [{ fieldId: "amount" }] }),
      [{ Region: "A", Amount: null }, { Region: "B", Amount: null }, { Region: "C", Amount: null }],
    );
    expect(allNull.rows).toHaveLength(1);
    expect(allNull.rows[0]![allNull.columns.indexOf("bin")]).toBeNull();
    expect(allNull.rows[0]![allNull.columns.indexOf("null_count")]).toBe(3);
  });

  it("handles constant values, breakdown with Others, and exclusive range cross-filtering cleanly", async () => {
    const constant = await run(
      widget("histogram", { dimensions: [{ fieldId: "amount" }] }),
      [{ Region: "A", Amount: 42 }, { Region: "B", Amount: 42 }],
    );
    expect(constant.rows).toHaveLength(1);
    expect(constant.rows[0]![constant.columns.indexOf("bin_start")]).toBe(42);
    expect(constant.rows[0]![constant.columns.indexOf("bin_end")]).toBe(42);
    expect(constant.rows[0]![constant.columns.indexOf("m0")]).toBe(2);

    const breakdownData: Row[] = [
      { Region: "West", Amount: 5 },
      { Region: "West", Amount: 15 },
      { Region: "East", Amount: 5 },
      { Region: "South", Amount: 15 },
    ];
    const bd = await run(
      widget(
        "histogram",
        { dimensions: [{ fieldId: "amount" }, { fieldId: "region" }], breakdownLimit: 1, breakdownOthers: true },
        { histogramBinWidth: 10 },
      ),
      breakdownData,
    );
    const bc = (n: string) => bd.columns.indexOf(n);
    expect(bd.rows.map((r) => [r[bc("bin")], r[bc("d1")], r[bc("m0")], r[bc("other")]])).toEqual([
      [0, "West", 1, false],
      [0, null, 1, true],
      [1, "West", 1, false],
      [1, null, 1, true],
    ]);

    const filtered = await run(
      countCard,
      [{ Region: "W", Amount: 5 }, { Region: "W", Amount: 10 }, { Region: "W", Amount: 15 }],
      {
        "xf:w_histogram": {
          dataSourceId: source.id,
          sourceWidgetId: "w_histogram",
          clause: { kind: "range", dimension: { fieldId: "amount" }, from: 0, to: 10, toExclusive: true },
        },
      },
    );
    expect(filtered.rows).toEqual([[1]]);
  });

  it("computes exact box plot quartiles, 1.5xIQR whiskers, outliers, and respects outliers=false", async () => {
    const data: Row[] = [
      // West: [10, 20, 30, 40, 50, 200] -> Q1=22.5, Med=35, Q3=47.5, IQR=25, upper fence=85 -> high=50, outlier=200
      ...[10, 20, 30, 40, 50, 200].map((Amount) => ({ Region: "West", Amount })),
      // East: [100, 110, 120] -> Q1=105, Med=110, Q3=115, no outliers
      ...[100, 110, 120].map((Amount) => ({ Region: "East", Amount })),
      { Region: null, Amount: 5 },
    ];
    const res = await run(widget("boxplot", { dimensions: [{ fieldId: "region" }, { fieldId: "amount" }] }), data);
    const c = (name: string) => res.columns.indexOf(name);
    const boxes = res.rows.filter((r) => r[c("__kind")] === "box");
    const outliers = res.rows.filter((r) => r[c("__kind")] === "outlier");
    // Ordered by median descending: East (110), West (35), null (5).
    expect(boxes.map((r) => r[c("d0")])).toEqual(["East", "West", null]);
    const west = boxes[1]!;
    expect(west[c("low")]).toBe(10);
    expect(west[c("q1")]).toBe(22.5);
    expect(west[c("median")]).toBe(35);
    expect(west[c("q3")]).toBe(47.5);
    expect(west[c("high")]).toBe(50);
    expect(west[c("max")]).toBe(200);
    expect(west[c("n")]).toBe(6);
    expect(outliers.map((r) => [r[c("d0")], r[c("outlier")]])).toEqual([["West", 200]]);

    const noOut = await run(
      widget("boxplot", { dimensions: [{ fieldId: "region" }, { fieldId: "amount" }] }, { boxplotOutliers: false }),
      data,
    );
    const nc = (name: string) => noOut.columns.indexOf(name);
    expect(noOut.rows.every((r) => r[nc("__kind")] === "box")).toBe(true);
    const westNoOut = noOut.rows.find((r) => r[nc("d0")] === "West")!;
    expect(westNoOut[nc("high")]).toBe(200);

    // The per-category outlier cap counts distinct values, so 60 repeats of 100 can't hide a single 50.
    const repeats: Row[] = [
      ...Array.from({ length: 1000 }, (_, i) => ({ Region: "A", Amount: (i % 10) + 1 })),
      ...Array.from({ length: 60 }, () => ({ Region: "A", Amount: 100 })),
      { Region: "A", Amount: 50 },
    ];
    const capped = await run(widget("boxplot", { dimensions: [{ fieldId: "region" }, { fieldId: "amount" }] }), repeats);
    const cc = (name: string) => capped.columns.indexOf(name);
    expect(capped.rows.filter((r) => r[cc("__kind")] === "outlier").map((r) => r[cc("outlier")])).toEqual([50, 100]);
  });
});
