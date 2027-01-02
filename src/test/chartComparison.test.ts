import { describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget, QuerySpec } from "../document/types";
import { alignComparison, seriesKey } from "../widgets/charts/comparison";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "sales",
  name: "Sales",
  kind: "csv",
  fileName: "sales.csv",
  fields: [
    { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
    { id: "units", sourceName: "Units", name: "Units", type: "number", role: "metric" },
    { id: "ordered", sourceName: "Ordered", name: "Order date", type: "date", role: "dimension" },
  ],
};

const rows = [
  { Region: "North", Revenue: 10, Units: 1, Ordered: "2024-02-03" },
  { Region: "South", Revenue: 20, Units: 2, Ordered: "2024-02-10" },
  { Region: "East", Revenue: 5, Units: 1, Ordered: "2024-02-15" },
  { Region: "West", Revenue: 100, Units: 9, Ordered: "2024-02-20" },
  { Region: "North", Revenue: 30, Units: 3, Ordered: "2024-03-03" },
  { Region: "South", Revenue: 40, Units: 4, Ordered: "2024-03-10" },
  { Region: "East", Revenue: 1, Units: 1, Ordered: "2024-03-15" },
  { Region: "North", Revenue: 20, Units: 2, Ordered: "2024-03-20" },
];

function chart(type: "line" | "bar", query: Partial<QuerySpec> = {}, extra: Partial<DataWidget> = {}): DataWidget {
  return {
    id: "chart",
    type,
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 8, h: 6 },
    query: {
      dimensions: [{ fieldId: "ordered", granularity: "day" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [],
      ...query,
    },
    style: {},
    dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" },
    comparison: "previousPeriod",
    ...extra,
  };
}

async function run(widget: DataWidget, ds = source, data: Parameters<typeof runWidgetQuery>[0]["rows"] = rows) {
  const report = { ...createEmptyReport(), dataSources: [ds], pages: [{ ...createPage(), widgets: [widget] }] };
  const result = await runWidgetQuery({ report, widgetId: widget.id, interaction: { filters: {}, drill: {} }, rows: data });
  if (!("main" in result)) throw new Error("expected a chart result");
  return result;
}

describe("comparison series on line and bar charts", () => {
  for (const type of ["line", "bar"] as const) {
    it(`runs the ${type} chart's comparison period next to the current one`, async () => {
      const result = await run(chart(type));
      expect(result.main.rows).toEqual([["2024-03-03", 30], ["2024-03-10", 40], ["2024-03-15", 1], ["2024-03-20", 20]]);
      expect(result.comparison?.rows).toEqual([["2024-02-03", 10], ["2024-02-10", 20], ["2024-02-15", 5], ["2024-02-20", 100]]);
      expect(result.comparisonStatus).toMatchObject({ state: "on" });
    });
  }

  it("runs the comparison for every metric of a chart without a breakdown", async () => {
    const result = await run(chart("bar", { metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "units", agg: "sum" }] }));
    expect(result.comparison?.rows).toEqual([["2024-02-03", 10, 1], ["2024-02-10", 20, 2], ["2024-02-15", 5, 1], ["2024-02-20", 100, 9]]);
  });

  it("compares the current top region even when a different region led last month", async () => {
    const result = await run(chart("bar", { dimensions: [{ fieldId: "region" }], limit: 1 }));
    expect(result.main.rows).toEqual([["North", 50]]);
    expect(result.comparison?.rows).toEqual([["North", 10]]);
  });

  it("matches timestamps without a granularity by day", async () => {
    const result = await run(chart("bar", { dimensions: [{ fieldId: "ordered" }], limit: 1 }), source, [
      { Region: "North", Revenue: 10, Units: 1, Ordered: "2024-02-10 09:00:00" },
      { Region: "North", Revenue: 30, Units: 1, Ordered: "2024-03-10 12:00:00" },
    ]);
    expect(result.main.rows).toHaveLength(1);
    expect(result.comparison?.rows.map((r) => r[1])).toEqual([10]);
  });

  it("keeps every earlier date for a running total, past the category limit", async () => {
    const result = await run(chart("bar", { metrics: [{ fieldId: "revenue", agg: "sum", showAs: "runningTotal" }], limit: 2 }));
    expect(result.main.rows).toEqual([["2024-03-03", 30], ["2024-03-10", 70]]);
    expect(result.comparison?.rows).toEqual([["2024-02-03", 10], ["2024-02-10", 30], ["2024-02-15", 35], ["2024-02-20", 135]]);
  });

  it("pauses a breakdown's running total when its sort falls back to a metric", async () => {
    const result = await run(chart("bar", {
      dimensions: [{ fieldId: "region" }, { fieldId: "ordered", granularity: "day" }],
      metrics: [{ fieldId: "revenue", agg: "sum", showAs: "runningTotal" }],
      sort: [{ column: "d1", dir: "asc" }],
    }));
    expect(result.comparisonStatus).toMatchObject({ state: "suppressed", reason: "calculation-needs-dimension-order" });
  });

  describe("with a breakdown", () => {
    const withBreakdown = (limit: number, extra: Partial<QuerySpec> = {}) =>
      chart("bar", { dimensions: [{ fieldId: "ordered", granularity: "day" }, { fieldId: "region" }], breakdownLimit: limit, ...extra });

    it("uses the current period's top breakdown values for both periods", async () => {
      const result = await run(withBreakdown(2));
      expect(result.main.rows.map((r) => r.slice(0, 3))).toEqual([
        ["2024-03-03", "North", 30],
        ["2024-03-10", "South", 40],
        ["2024-03-20", "North", 20],
      ]);
      expect(result.comparison?.rows.map((r) => r.slice(0, 3))).toEqual([
        ["2024-02-03", "North", 10],
        ["2024-02-10", "South", 20],
      ]);
    });

    it("compares the winning day and series even when last month's peak fell on a different day", async () => {
      const result = await run(withBreakdown(1, { limit: 1, sort: [{ column: "m0", dir: "desc" }], breakdownOthers: true }));
      expect(result.main.rows).toEqual([["2024-03-10", "South", 40, false]]);
      expect(result.comparison?.rows).toEqual([["2024-02-10", "South", 20, false]]);
    });

    it("carries a running total into a category whose series last had rows in a category the limit leaves out", async () => {
      const dated = [
        { Region: "A", Team: "North", Revenue: 10, Ordered: "2024-02-03" },
        { Region: "B", Team: "South", Revenue: 20, Ordered: "2024-02-04" },
        { Region: "C", Team: "North", Revenue: 30, Ordered: "2024-02-05" },
        { Region: "B", Team: "North", Revenue: 1, Ordered: "2024-03-04" },
        { Region: "C", Team: "South", Revenue: 2, Ordered: "2024-03-05" },
      ];
      const teams: DataSource = { ...source, fields: [...source.fields, { id: "team", sourceName: "Team", name: "Team", type: "text", role: "dimension" }] };
      const widget = chart("bar", {
        dimensions: [{ fieldId: "region" }, { fieldId: "team" }],
        metrics: [{ fieldId: "revenue", agg: "sum", showAs: "runningTotal" }],
        sort: [{ column: "d0", dir: "asc" }],
        limit: 2,
      });
      const result = await run(widget, teams, dated);
      const { series } = alignComparison({ categories: ["B", "C"], comparison: result.comparison!, metricCount: 1, breakdown: true, runningTotals: [true] });
      expect(series.get(seriesKey("North", false))).toEqual([[10, 40]]);
      expect(series.get(seriesKey("South", false))).toEqual([[20, 20]]);
    });

    it("groups the rest of the previous period as Others when Others is on", async () => {
      const result = await run(withBreakdown(2, { breakdownOthers: true }));
      const columns = result.comparison!.columns;
      const other = columns.indexOf("other");
      expect(result.comparison?.rows.map((r) => [r[0], r[1], r[2], r[other]])).toEqual([
        ["2024-02-03", "North", 10, false],
        ["2024-02-10", "South", 20, false],
        ["2024-02-15", null, 5, true],
        ["2024-02-20", null, 100, true],
      ]);
    });

    it("pauses the comparison with a note when there are several metrics", async () => {
      const result = await run(withBreakdown(2, { metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "units", agg: "sum" }] }));
      expect(result.comparison).toBeUndefined();
      expect(result.comparisonStatus).toMatchObject({ state: "suppressed", reason: "breakdown-needs-one-metric" });
    });
  });
});

describe("date range controls and the chart's date range dimension", () => {
  const twoDates: DataSource = {
    ...source,
    fields: [...source.fields, { id: "shipped", sourceName: "Shipped", name: "Ship date", type: "date", role: "dimension" }],
  };
  const dated = [
    { Region: "A", Revenue: 1, Units: 1, Ordered: "2024-02-10", Shipped: "2024-02-12" },
    { Region: "B", Revenue: 2, Units: 1, Ordered: "2024-02-28", Shipped: "2024-03-02" },
    { Region: "C", Revenue: 4, Units: 1, Ordered: "2024-03-05", Shipped: "2024-03-06" },
    { Region: "D", Revenue: 8, Units: 1, Ordered: "2024-03-25", Shipped: "2024-04-02" },
  ];
  const card = (extra: Partial<DataWidget> = {}): DataWidget =>
    chart("bar", { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }] }, { type: "scorecard", ...extra });
  const control = (fieldId: string, from: string, to: string) => ({
    ctl: { dataSourceId: twoDates.id, sourceWidgetId: "ctl", clause: { kind: "range" as const, dimension: { fieldId }, from, to } },
  });
  const runWith = async (widget: DataWidget, filters: ReturnType<typeof control>) => {
    const report = { ...createEmptyReport(), dataSources: [twoDates], pages: [{ ...createPage(), widgets: [widget] }] };
    const result = await runWidgetQuery({ report, widgetId: widget.id, interaction: { filters, drill: {} }, rows: dated });
    if (!("main" in result)) throw new Error("expected a chart result");
    return result;
  };

  it("replaces the widget date range with a control on the chart's date range dimension", async () => {
    const result = await runWith(card(), control("ordered", "2024-02-01", "2024-02-29"));
    expect(result.main.rows).toEqual([[3]]);
  });

  it("ANDs a control on another date field as an ordinary filter and compares against the period before the widget date range", async () => {
    const result = await runWith(card(), control("shipped", "2024-03-01", "2024-03-31"));
    expect(result.main.rows).toEqual([[4]]);
    expect(result.comparison?.rows).toEqual([[2]]);
  });

  it("shifts comparison only on charts targeted by a scoped date range control, leaving untargeted charts on their own date range", async () => {
    const monthCard = card({ id: "month_card", dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" } });
    const ytdCard = card({ id: "ytd_card", dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" } });
    const scopedFilters = {
      ctl: {
        ...control("ordered", "2024-02-01", "2024-02-29").ctl,
        targetWidgetIds: ["month_card"],
      },
    };
    const monthResult = await runWith(monthCard, scopedFilters);
    const ytdResult = await runWith(ytdCard, scopedFilters);
    // Month card follows the control (Feb 2024 = 1+2 = 3; prev period Jan 2024 has no rows -> null).
    expect(monthResult.main.rows).toEqual([[3]]);
    expect(monthResult.comparison?.rows).toEqual([[null]]);
    // YTD card ignores the control and keeps its own Mar 2024 range (4+8 = 12) and Feb 2024 comparison (1+2 = 3).
    expect(ytdResult.main.rows).toEqual([[12]]);
    expect(ytdResult.comparison?.rows).toEqual([[3]]);
  });
});
