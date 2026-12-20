import { describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget, FilterState } from "../document/types";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "orders",
  name: "Orders",
  kind: "csv",
  fileName: "orders.csv",
  fields: [
    { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
    { id: "city", sourceName: "City", name: "City", type: "text", role: "dimension" },
    { id: "customer", sourceName: "Customer", name: "Customer", type: "text", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  ],
};

const orderRows = [
  { Region: "North", City: "York", Customer: "c1", Revenue: 10 },
  { Region: "South", City: "Bath", Customer: "c1", Revenue: 100 },
  { Region: "South", City: "Bath", Customer: "c2", Revenue: 100 },
  { Region: "South", City: "Kent", Customer: "c2", Revenue: 100 },
  { Region: "West", City: "Bath", Customer: "c2", Revenue: 50 },
  { Region: "West", City: "Avon", Customer: "c3", Revenue: 40 },
];

function reportWith(...widgets: DataWidget[]) {
  return {
    ...createEmptyReport(),
    dataSources: [source],
    pages: [{ ...createPage(), widgets }],
  };
}

function makeTable(overrides: Partial<DataWidget> = {}): DataWidget {
  return {
    id: "orders-table",
    type: "table",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 12, h: 8 },
    query: {
      dimensions: [{ fieldId: "region" }],
      metrics: [
        { fieldId: "revenue", agg: "sum" },
        { fieldId: "revenue", agg: "avg" },
        { fieldId: "customer", agg: "count_distinct" },
      ],
      filters: [],
      sort: [{ column: "m0", dir: "desc" }],
      limit: 1,
    },
    style: { showTotals: true },
    ...overrides,
  };
}

describe("table totals row (widget-results seam)", () => {
  it("leaves undefined shares and changes blank, including the first row and a zero baseline", async () => {
    const table = makeTable();
    table.query = {
      dimensions: [{ fieldId: "region" }],
      metrics: [
        { fieldId: "revenue", agg: "sum", showAs: "percentOfTotal" },
        { fieldId: "revenue", agg: "sum", showAs: "percentChange" },
      ],
      filters: [],
      sort: [{ column: "d0", dir: "asc" }],
    };
    const result = await runWidgetQuery({
      report: reportWith(table),
      widgetId: table.id,
      interaction: { filters: {}, drill: {} },
      rows: [{ Region: "A", Revenue: -10 }, { Region: "B", Revenue: 0 }, { Region: "C", Revenue: 10 }],
    });
    if (!("main" in result)) throw new Error("expected a chart result");
    expect(result.main.rows).toEqual([["A", null, null], ["B", null, 1], ["C", null, null]]);
    expect(result.totals?.rows).toEqual([[null, null]]);
  });

  it("leaves a share's total blank when its groups sum to zero, though the overall average does not", async () => {
    const table = makeTable({ style: { showTotals: true } });
    table.query = {
      dimensions: [{ fieldId: "region" }],
      metrics: [{ fieldId: "revenue", agg: "avg", showAs: "percentOfTotal" }, { fieldId: "revenue", agg: "sum", showAs: "percentOfTotal" }],
      filters: [],
      sort: [{ column: "d0", dir: "asc" }],
    };
    const result = await runWidgetQuery({
      report: reportWith(table),
      widgetId: table.id,
      interaction: { filters: {}, drill: {} },
      // Averages 10, -10 and 0 sum to zero; the average of all four rows is 2.5.
      rows: [{ Region: "A", Revenue: 10 }, { Region: "A", Revenue: 10 }, { Region: "B", Revenue: -10 }, { Region: "C", Revenue: 0 }],
    });
    if (!("main" in result)) throw new Error("expected a chart result");
    expect(result.main.rows).toEqual([["A", null, 2], ["B", null, -1], ["C", null, 0]]);
    expect(result.totals?.rows).toEqual([[null, 1]]);
  });

  it("computes true sum, avg, and count_distinct across all rows ignoring the table row limit", async () => {
    const table = makeTable();
    const res = await runWidgetQuery({
      report: reportWith(table),
      widgetId: table.id,
      interaction: { filters: {}, drill: {} },
      rows: orderRows,
    });

    expect("main" in res).toBe(true);
    if (!("main" in res)) return;

    expect(res.main.rows).toEqual([["South", 300, 100, 2]]);

    expect(res.totals).toBeDefined();
    expect(res.totals!.columns).toEqual(["m0", "m1", "m2"]);
    expect(res.totals!.rows).toHaveLength(1);
    const [sum, avg, distinct] = res.totals!.rows[0] as number[];
    expect(sum).toBe(400);
    expect(avg).toBeCloseTo(400 / 6, 8);
    expect(distinct).toBe(3);
  });

  it("matches a scorecard with the same metric and filters (widget filters, control filter, and cross-filter)", async () => {
    const widgetFilters = [
      { kind: "range" as const, dimension: { fieldId: "revenue" }, from: 20 },
    ];
    const table = makeTable({
      query: {
        dimensions: [{ fieldId: "region" }],
        metrics: [
          { fieldId: "revenue", agg: "sum" },
          { fieldId: "revenue", agg: "avg" },
          { fieldId: "customer", agg: "count_distinct" },
        ],
        filters: widgetFilters,
        sort: [{ column: "m0", dir: "desc" }],
        limit: 1,
      },
    });
    const sumCard: DataWidget = {
      id: "sc-sum",
      type: "scorecard",
      dataSourceId: source.id,
      layout: { x: 0, y: 8, w: 4, h: 3 },
      query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: widgetFilters, sort: [] },
      style: {},
    };
    const avgCard: DataWidget = {
      ...sumCard,
      id: "sc-avg",
      query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "avg" }], filters: widgetFilters, sort: [] },
    };
    const distinctCard: DataWidget = {
      ...sumCard,
      id: "sc-distinct",
      query: { dimensions: [], metrics: [{ fieldId: "customer", agg: "count_distinct" }], filters: widgetFilters, sort: [] },
    };

    const report = reportWith(table, sumCard, avgCard, distinctCard);
    const filters: FilterState = {
      "ctrl-city": {
        dataSourceId: source.id,
        sourceWidgetId: "ctrl-city",
        clause: { kind: "in", dimension: { fieldId: "city" }, values: ["Bath", "Kent"] },
      },
      "xf:other-bar": {
        dataSourceId: source.id,
        sourceWidgetId: "other-bar",
        clause: { kind: "in", dimension: { fieldId: "region" }, values: ["South", "West"] },
      },
    };
    const interaction = { filters, drill: {} };
    const tableFilters: FilterState = {
      ...filters,
      [`xf:${table.id}`]: {
        dataSourceId: source.id,
        sourceWidgetId: table.id,
        clause: { kind: "in", dimension: { fieldId: "region" }, values: ["West"] },
      },
    };
    const tableInteraction = { filters: tableFilters, drill: {} };

    const [tableRes, sumRes, avgRes, distinctRes] = await Promise.all([
      runWidgetQuery({ report, widgetId: table.id, interaction: tableInteraction, rows: orderRows }),
      runWidgetQuery({ report, widgetId: sumCard.id, interaction, rows: orderRows }),
      runWidgetQuery({ report, widgetId: avgCard.id, interaction, rows: orderRows }),
      runWidgetQuery({ report, widgetId: distinctCard.id, interaction, rows: orderRows }),
    ]);

    if (!("main" in tableRes) || !("main" in sumRes) || !("main" in avgRes) || !("main" in distinctRes)) {
      throw new Error("expected chart results");
    }
    expect(tableRes.totals).toBeDefined();

    expect(tableRes.main.rows).toEqual([["South", 300, 100, 2]]);
    expect(tableRes.totals!.rows).toEqual([[350, 87.5, 2]]);
    expect(tableRes.totals!.rows[0]![0]).toBe(sumRes.main.rows[0]![0]);
    expect(tableRes.totals!.rows[0]![1]).toBe(avgRes.main.rows[0]![0]);
    expect(tableRes.totals!.rows[0]![2]).toBe(distinctRes.main.rows[0]![0]);
  });

  it("applies the table's drill filter to the totals row", async () => {
    const table = makeTable({
      drill: { hierarchy: [{ fieldId: "region" }, { fieldId: "city" }] },
    });
    const res = await runWidgetQuery({
      report: reportWith(table),
      widgetId: table.id,
      interaction: { filters: {}, drill: { [table.id]: ["West"] } },
      rows: orderRows,
    });

    if (!("main" in res)) throw new Error("expected a chart result");
    expect(res.totals).toBeDefined();
    expect(res.main.rows).toEqual([["Bath", 50, 50, 1]]);
    expect(res.totals!.rows).toEqual([[90, 45, 2]]);
  });

  it("omits totals when showTotals is off, when the table has no metrics, or on non-table charts", async () => {
    const tableOff = makeTable({ id: "t-off", style: {} });
    const tableDimsOnly = makeTable({
      id: "t-dims",
      query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
      style: { showTotals: true },
    });
    const bar = makeTable({ id: "bar-1", type: "bar", style: { showTotals: true } });
    const report = reportWith(tableOff, tableDimsOnly, bar);

    const [offRes, dimsRes, barRes] = await Promise.all([
      runWidgetQuery({ report, widgetId: tableOff.id, interaction: { filters: {}, drill: {} }, rows: orderRows }),
      runWidgetQuery({ report, widgetId: tableDimsOnly.id, interaction: { filters: {}, drill: {} }, rows: orderRows }),
      runWidgetQuery({ report, widgetId: bar.id, interaction: { filters: {}, drill: {} }, rows: orderRows }),
    ]);

    expect("main" in offRes && offRes.totals).toBeUndefined();
    expect("main" in dimsRes && dimsRes.totals).toBeUndefined();
    expect("main" in barRes && barRes.totals).toBeUndefined();
  });
});
