import { describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget, FilterState } from "../document/types";
import { nextTableSort } from "../query/interaction";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "sales",
  name: "Sales",
  kind: "csv",
  fileName: "sales.csv",
  fields: [
    { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
    { id: "ordered", sourceName: "Ordered", name: "Ordered", type: "date", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
    { id: "cost", sourceName: "Cost", name: "Cost", type: "number", role: "metric" },
  ],
};

const rows = [
  { Region: "North", Ordered: "2023-03-05", Revenue: 75, Cost: 50 },
  { Region: "North", Ordered: "2024-02-05", Revenue: 100, Cost: 80 },
  { Region: "South", Ordered: "2024-02-10", Revenue: 200, Cost: 100 },
  { Region: "East", Ordered: "2024-02-12", Revenue: 20, Cost: 10 },
  { Region: "ZeroPrev", Ordered: "2024-02-15", Revenue: 0, Cost: 0 },
  { Region: "North", Ordered: "2024-03-05", Revenue: 150, Cost: 60 },
  { Region: "South", Ordered: "2024-03-10", Revenue: 160, Cost: 120 },
  { Region: "East", Ordered: "2024-03-12", Revenue: 60, Cost: 10 },
  { Region: "West", Ordered: "2024-03-14", Revenue: 90, Cost: 40 },
  { Region: "ZeroPrev", Ordered: "2024-03-15", Revenue: 30, Cost: 15 },
];

function makeTable(overrides: Partial<DataWidget> = {}): DataWidget {
  return {
    id: "sales-table",
    type: "table",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 12, h: 8 },
    query: {
      dimensions: [{ fieldId: "region" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [],
    },
    style: {},
    dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" },
    comparison: "previousPeriod",
    ...overrides,
  };
}

function run(
  widget: DataWidget,
  interaction: Partial<Parameters<typeof runWidgetQuery>[0]["interaction"]> = {},
  extraRows = rows,
) {
  return runWidgetQuery({
    report: {
      ...createEmptyReport(),
      dataSources: [source],
      pages: [{ ...createPage(), widgets: [widget] }],
    },
    widgetId: widget.id,
    interaction: { filters: {}, drill: {}, ...interaction },
    rows: extraRows,
  });
}

describe("table period comparison (widget-results seam)", () => {
  it("calculates each period over all its groups before comparing, and pauses when a metric orders the rows", async () => {
    const table = makeTable({ style: { showTotals: true } });
    table.query.metrics = [
      { fieldId: "revenue", agg: "sum", showAs: "runningTotal" },
      { fieldId: "revenue", agg: "sum", showAs: "percentOfTotal" },
    ];
    table.query.sort = [{ column: "d0", dir: "asc" }];
    table.query.limit = 3;
    const withOld = [...rows, { Region: "Old", Ordered: "2024-02-10", Revenue: 300, Cost: 50 }];
    const res = await run(table, {}, withOld);
    if (!("main" in res)) throw new Error("expected a chart result");
    // The previous period runs through Old, which has no current row; shares include the rows past the limit.
    expect(res.main.rows[2]!.slice(0, 7)).toEqual(["South", 370, 620, -250, -250 / 620, 160 / 490, 200 / 620]);
    expect(res.totals?.rows).toEqual([[490, 620, -130, -130 / 620, 1, 1, 0, 0]]);

    table.query.sort = [{ column: "m0", dir: "desc" }];
    const paused = await run(table, {}, withOld);
    expect(paused.comparisonStatus).toMatchObject({ state: "suppressed", reason: "calculation-needs-dimension-order" });
  });

  it("takes each period's totals-row share from the sum of its own groups", async () => {
    const table = makeTable({ style: { showTotals: true } });
    table.query.metrics = [{ fieldId: "revenue", agg: "avg", showAs: "percentOfTotal" }];
    table.query.sort = [{ column: "d0", dir: "asc" }];
    // March's averages 10, -10 and 0 sum to zero; February's 10 and 30 do not.
    const res = await run(table, {}, [
      { Region: "A", Ordered: "2024-03-01", Revenue: 10, Cost: 0 },
      { Region: "A", Ordered: "2024-03-02", Revenue: 10, Cost: 0 },
      { Region: "B", Ordered: "2024-03-03", Revenue: -10, Cost: 0 },
      { Region: "C", Ordered: "2024-03-04", Revenue: 0, Cost: 0 },
      { Region: "A", Ordered: "2024-02-01", Revenue: 10, Cost: 0 },
      { Region: "B", Ordered: "2024-02-02", Revenue: 30, Cost: 0 },
    ]);
    if (!("main" in res)) throw new Error("expected a chart result");
    expect(res.totals?.rows).toEqual([[null, 1, null, null]]);
  });

  it("keeps the base order for calculations when a header click sorts by a comparison column", async () => {
    const table = makeTable();
    table.query.metrics = [{ fieldId: "revenue", agg: "sum", showAs: "runningTotal" }];
    table.query.sort = [{ column: "d0", dir: "asc" }];
    const sort = nextTableSort(table.query.sort, "m0_pct", false);
    expect(sort).toEqual([{ column: "m0_pct", dir: "desc" }, { column: "d0", dir: "asc" }]);
    const res = await run(table, { tableSort: { [table.id]: sort } });
    if (!("main" in res)) throw new Error("expected a chart result");
    expect(res.comparisonStatus).toMatchObject({ state: "on" });
    // Running totals still run East, North, South, West, ZeroPrev; only the finished rows move.
    expect(res.main.rows.map((r) => r.slice(0, 3))).toEqual([
      ["East", 60, 20],
      ["North", 210, 120],
      ["ZeroPrev", 490, 320],
      ["South", 370, 320],
      ["West", 460, null],
    ]);
  });

  it("computes previous, absolute delta, and percent delta per metric for every row", async () => {
    const table = makeTable({
      query: {
        dimensions: [{ fieldId: "region" }],
        metrics: [
          { fieldId: "revenue", agg: "sum" },
          { fieldId: "cost", agg: "sum" },
        ],
        filters: [],
        sort: [{ column: "m0", dir: "desc" }],
      },
    });
    const res = await run(table);
    expect("main" in res).toBe(true);
    if (!("main" in res)) return;

    expect(res.comparisonStatus).toMatchObject({ state: "on" });
    expect(res.main.columns).toEqual([
      "d0",
      "m0", "m0_prev", "m0_delta", "m0_pct",
      "m1", "m1_prev", "m1_delta", "m1_pct",
    ]);
    expect(res.main.rows).toEqual([
      ["South", 160, 200, -40, -0.2, 120, 100, 20, 0.2],
      ["North", 150, 100, 50, 0.5, 60, 80, -20, -0.25],
      ["West", 90, null, null, null, 40, null, null, null],
      ["East", 60, 20, 40, 2, 10, 10, 0, 0],
      ["ZeroPrev", 30, 0, 30, null, 15, 0, 15, null],
    ]);
  });

  it("pages the compared rows and counts the current period's rows, capped at the row limit", async () => {
    const table = makeTable({ query: { ...makeTable().query, sort: [{ column: "m0", dir: "desc" }] }, style: { pageSize: 10 } });
    const page = (tablePage: number) => ({ tablePage }) as Partial<Parameters<typeof runWidgetQuery>[0]["interaction"]>;
    const res = await run(table, page(0));
    if (!("main" in res)) throw new Error("expected a chart result");
    expect(res.main.columns).toEqual(["d0", "m0", "m0_prev", "m0_delta", "m0_pct"]);
    expect(res.main.rows.map((r) => r[0])).toEqual(["South", "North", "West", "East", "ZeroPrev"]);
    expect(res.rowCount?.rows).toEqual([[5]]);

    const limited = await run({ ...table, query: { ...table.query, limit: 3 } }, page(0));
    if (!("main" in limited)) throw new Error("expected a chart result");
    expect(limited.main.rows.map((r) => r[0])).toEqual(["South", "North", "West"]);
    expect(limited.rowCount?.rows).toEqual([[3]]);

    const pastTheEnd = await run(table, page(1));
    if (!("main" in pastTheEnd)) throw new Error("expected a chart result");
    expect(pastTheEnd.main).toEqual({ columns: ["d0", "m0", "m0_prev", "m0_delta", "m0_pct"], rows: [] });
    expect(pastTheEnd.rowCount?.rows).toEqual([[5]]);
  });

  it("supports previous-year comparison and date range control overrides", async () => {
    const table = makeTable({
      dateRange: { kind: "fixed", from: "2024-01-01", to: "2024-01-31" },
      comparison: "previousYear",
      query: {
        dimensions: [{ fieldId: "region" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [{ column: "d0", dir: "asc" }],
      },
    });
    const filters: FilterState = {
      "date-ctrl": {
        dataSourceId: source.id,
        sourceWidgetId: "date-ctrl",
        clause: { kind: "range", dimension: { fieldId: "ordered" }, from: "2024-03-01", to: "2024-03-31" },
      },
    };
    const res = await run(table, { filters });
    expect("main" in res).toBe(true);
    if (!("main" in res)) return;

    expect(res.comparisonStatus).toMatchObject({ state: "on" });
    const north = res.main.rows.find((r) => r[0] === "North");
    expect(north).toEqual(["North", 150, 75, 75, 1]);
  });

  it("sorts by a comparison column (Δ %, Δ, Previous) in SQL beyond the row limit with NULLs last", async () => {
    const byPctDesc = await run(
      makeTable({
        query: {
          dimensions: [{ fieldId: "region" }],
          metrics: [{ fieldId: "revenue", agg: "sum" }],
          filters: [],
          sort: [{ column: "m0_pct", dir: "desc" }],
          limit: 2,
        },
      }),
    );
    expect("main" in byPctDesc).toBe(true);
    if (!("main" in byPctDesc)) return;
    expect(byPctDesc.main.rows).toEqual([
      ["East", 60, 20, 40, 2],
      ["North", 150, 100, 50, 0.5],
    ]);

    const byPctAsc = await run(
      makeTable({
        query: {
          dimensions: [{ fieldId: "region" }],
          metrics: [{ fieldId: "revenue", agg: "sum" }],
          filters: [],
          sort: [{ column: "m0_pct", dir: "asc" }],
        },
      }),
    );
    if (!("main" in byPctAsc)) return;
    expect(byPctAsc.main.rows.slice(0, 3).map((r) => r[0])).toEqual(["South", "North", "East"]);
    expect(byPctAsc.main.rows.slice(3).map((r) => r[4])).toEqual([null, null]);

    const table = makeTable({
      query: {
        dimensions: [{ fieldId: "region" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [{ column: "m0", dir: "desc" }],
        limit: 3,
      },
    });
    const byDelta = await run(table, {
      tableSort: { [table.id]: [{ column: "m0_delta", dir: "desc" }] },
    });
    if (!("main" in byDelta)) return;
    expect(byDelta.main.rows).toEqual([
      ["North", 150, 100, 50, 0.5],
      ["East", 60, 20, 40, 2],
      ["ZeroPrev", 30, 0, 30, null],
    ]);

    const byPrev = await run(table, {
      tableSort: { [table.id]: [{ column: "m0_prev", dir: "desc" }] },
    });
    if (!("main" in byPrev)) return;
    expect(byPrev.main.rows.slice(0, 2)).toEqual([
      ["South", 160, 200, -40, -0.2],
      ["North", 150, 100, 50, 0.5],
    ]);
  });

  it("computes true comparison totals across all filtered rows ignoring the row limit", async () => {
    const table = makeTable({
      query: {
        dimensions: [{ fieldId: "region" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [{ column: "m0_pct", dir: "desc" }],
        limit: 2,
      },
      style: { showTotals: true },
    });
    const res = await run(table);
    expect("main" in res).toBe(true);
    if (!("main" in res)) return;

    expect(res.main.rows).toHaveLength(2);
    expect(res.totals).toBeDefined();
    expect(res.totals!.columns).toEqual(["m0", "m0_prev", "m0_delta", "m0_pct"]);
    expect(res.totals!.rows).toEqual([[490, 320, 170, 170 / 320]]);
  });

  it("aligns a table grouped by the date range dimension against the shifted period", async () => {
    const table = makeTable({
      dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" },
      comparison: "previousPeriod",
      query: {
        dimensions: [{ fieldId: "ordered", granularity: "month" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [{ column: "d0", dir: "asc" }],
      },
    });
    const res = await run(table);
    expect("main" in res).toBe(true);
    if (!("main" in res)) return;

    expect(res.main.rows).toEqual([["2024-03-01", 490, 320, 170, 170 / 320]]);
  });

  it("matches a weekly row to the week containing its start a year earlier", async () => {
    const table = makeTable({ comparison: "previousYear" });
    table.query.dimensions = [{ fieldId: "ordered", granularity: "week" }];
    const res = await run(table);
    if (!("main" in res)) throw new Error("expected a chart result");
    expect(res.main.rows.find(([week]) => week === "2024-03-04")).toEqual(["2024-03-04", 310, 75, 235, 235 / 75]);
  });

  it("suppresses comparison and falls back to plain columns when there is no current period", async () => {
    const table = makeTable({
      dateRange: undefined,
      query: {
        dimensions: [{ fieldId: "region" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [{ column: "m0_pct", dir: "desc" }],
      },
    });
    const res = await run(table);
    expect("main" in res).toBe(true);
    if (!("main" in res)) return;

    expect(res.comparisonStatus).toMatchObject({ state: "suppressed", reason: "no-current-period" });
    expect(res.main.columns).toEqual(["d0", "m0"]);
  });
});
