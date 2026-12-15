import { describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { CalendarSettings, DataSource, DataWidget, Granularity } from "../document/types";
import { dimensionExpr } from "../query/sql";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "sales",
  name: "Sales",
  kind: "csv",
  fileName: "sales.csv",
  fields: [
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
    { id: "ordered", sourceName: "Ordered", name: "Order date", type: "date", role: "dimension" },
  ],
};

function chart(granularity: Granularity, extra: Partial<DataWidget> = {}): DataWidget {
  return {
    id: "chart",
    type: "bar",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 8, h: 6 },
    query: {
      dimensions: [{ fieldId: "ordered", granularity }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [],
    },
    style: {},
    ...extra,
  };
}

async function run(widget: DataWidget, calendar: Partial<CalendarSettings>, rows: Record<string, string | number>[], today?: string) {
  const report = { ...createEmptyReport(), calendar, dataSources: [source], pages: [{ ...createPage(), widgets: [widget] }] };
  const result = await runWidgetQuery({ report, widgetId: widget.id, interaction: { filters: {}, drill: {}, today }, rows });
  if (!("main" in result)) throw new Error("expected a chart result");
  return result;
}

describe("calendar settings in SQL", () => {
  it("keeps the default calendar's SQL a plain date_trunc", () => {
    const sqlSource = { table: "t", fields: source.fields };
    expect(dimensionExpr({ fieldId: "ordered", granularity: "week" }, sqlSource)).toBe(`CAST(date_trunc('week', "ordered") AS DATE)`);
    expect(dimensionExpr({ fieldId: "ordered", granularity: "fiscalYear" }, sqlSource)).toBe(`CAST(date_trunc('year', "ordered") AS DATE)`);
    expect(dimensionExpr({ fieldId: "ordered", granularity: "fiscalQuarter" }, { ...sqlSource, calendar: { fiscalYearStartMonth: 7 } })).toBe(
      `CAST(date_trunc('quarter', "ordered") AS DATE)`,
    );
    expect(dimensionExpr({ fieldId: "ordered", granularity: "fiscalPeriod" }, { ...sqlSource, calendar: { fiscalYearStartMonth: 7 } })).toBe(
      `CAST(date_trunc('month', "ordered") AS DATE)`,
    );
  });

  const week = [
    { Ordered: "2026-11-21", Revenue: 1 },
    { Ordered: "2026-11-22", Revenue: 2 },
    { Ordered: "2026-11-23", Revenue: 4 },
    { Ordered: "2026-11-28", Revenue: 8 },
    { Ordered: "2026-11-29", Revenue: 16 },
  ];

  it("buckets weeks from Monday by default", async () => {
    const result = await run(chart("week"), {}, week);
    expect(result.main.rows).toEqual([["2026-11-16", 3], ["2026-11-23", 28]]);
  });

  it("buckets weeks from Sunday", async () => {
    const result = await run(chart("week"), { weekStart: "sunday" }, week);
    expect(result.main.rows).toEqual([["2026-11-15", 1], ["2026-11-22", 14], ["2026-11-29", 16]]);
  });

  it("buckets weeks from Saturday", async () => {
    const result = await run(chart("week"), { weekStart: "saturday" }, week);
    expect(result.main.rows).toEqual([["2026-11-21", 7], ["2026-11-28", 24]]);
  });

  const year = [
    { Ordered: "2025-06-30", Revenue: 1 },
    { Ordered: "2025-07-01", Revenue: 2 },
    { Ordered: "2025-09-30", Revenue: 4 },
    { Ordered: "2025-10-01", Revenue: 8 },
    { Ordered: "2026-01-31", Revenue: 16 },
    { Ordered: "2026-06-30", Revenue: 32 },
    { Ordered: "2026-07-01", Revenue: 64 },
  ];

  it("buckets fiscal years starting in July", async () => {
    const result = await run(chart("fiscalYear"), { fiscalYearStartMonth: 7 }, year);
    expect(result.main.rows).toEqual([["2024-07-01", 1], ["2025-07-01", 62], ["2026-07-01", 64]]);
  });

  it("buckets fiscal quarters from the fiscal year start", async () => {
    const result = await run(chart("fiscalQuarter"), { fiscalYearStartMonth: 2 }, year);
    expect(result.main.rows).toEqual([
      ["2025-05-01", 3],
      ["2025-08-01", 12],
      ["2025-11-01", 16],
      ["2026-05-01", 96],
    ]);
  });

  it("buckets fiscal periods like calendar months", async () => {
    const months = await run(chart("month"), { fiscalYearStartMonth: 7 }, year);
    const periods = await run(chart("fiscalPeriod"), { fiscalYearStartMonth: 7 }, year);
    expect(periods.main.rows).toEqual(months.main.rows);
    expect(periods.main.rows.map((r) => r[0])).toEqual(["2025-06-01", "2025-07-01", "2025-09-01", "2025-10-01", "2026-01-01", "2026-06-01", "2026-07-01"]);
  });

  it("compares a fiscal year to date with the same stretch of the previous fiscal year", async () => {
    const widget = chart("fiscalQuarter", {
      type: "table",
      dateRange: { kind: "relative", preset: "thisFiscalYear" },
      comparison: "previousPeriod",
    });
    const rows = [
      { Ordered: "2025-08-15", Revenue: 1 },
      { Ordered: "2025-11-20", Revenue: 2 },
      { Ordered: "2025-12-15", Revenue: 4 },
      { Ordered: "2026-08-15", Revenue: 8 },
      { Ordered: "2026-11-20", Revenue: 16 },
    ];
    const result = await run(widget, { fiscalYearStartMonth: 7 }, rows, "2026-11-25");
    expect(result.comparisonStatus).toMatchObject({ state: "on", offset: { months: -12 } });
    expect(result.main.rows.map((r) => r.slice(0, 3))).toEqual([["2026-07-01", 8, 1], ["2026-10-01", 16, 2]]);
  });
});
