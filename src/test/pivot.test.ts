import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { QueryResult } from "../query/result";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget, FilterClause, FilterState, MetricRef, QuerySpec } from "../document/types";
import { pivotTable } from "../widgets/charts/pivot";
import { createWidgetQuerySession, type WidgetQuerySession } from "./widgetResults";

const source: DataSource = {
  id: "orders",
  name: "Orders",
  kind: "csv",
  fileName: "orders.csv",
  fields: [
    { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
    { id: "category", sourceName: "Category", name: "Category", type: "text", role: "dimension" },
    { id: "channel", sourceName: "Channel", name: "Channel", type: "text", role: "dimension" },
    { id: "customer", sourceName: "Customer", name: "Customer", type: "text", role: "dimension" },
    { id: "order_date", sourceName: "Order Date", name: "Order Date", type: "date", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  ],
};

const rows = [
  { Region: "North", Category: "A", Channel: "Web", Customer: "c1", "Order Date": "2023-02-01", Revenue: 10 },
  { Region: "North", Category: "B", Channel: "Shop", Customer: "c2", "Order Date": "2024-03-01", Revenue: 20 },
  { Region: "North", Category: "A", Channel: "Web", Customer: "c1", "Order Date": "2024-05-01", Revenue: 30 },
  { Region: "South", Category: "A", Channel: "Web", Customer: "c1", "Order Date": "2023-01-15", Revenue: 100 },
  { Region: "South", Category: "B", Channel: "Shop", Customer: "c2", "Order Date": "2023-07-04", Revenue: 100 },
  { Region: "South", Category: "A", Channel: "Shop", Customer: "c3", "Order Date": "2024-08-09", Revenue: 100 },
  { Region: "South", Category: "B", Channel: "Web", Customer: "c3", "Order Date": "2025-01-02", Revenue: 5 },
  { Region: "West", Category: "A", Channel: "Web", Customer: "c2", "Order Date": "2024-10-10", Revenue: 50 },
  { Region: "West", Category: "B", Channel: "Shop", Customer: "c4", "Order Date": "2025-04-04", Revenue: 40 },
  { Region: null, Category: "A", Channel: "Web", Customer: "c5", "Order Date": "2023-09-09", Revenue: 7 },
  { Region: "East", Category: null, Channel: "Shop", Customer: "c1", "Order Date": "2025-12-31", Revenue: 1 },
];

const METRICS: MetricRef[] = [
  { fieldId: "revenue", agg: "sum" },
  { fieldId: "revenue", agg: "avg" },
  { fieldId: "customer", agg: "count_distinct" },
];

const YEAR = { fieldId: "order_date", granularity: "year" as const };

function pivot(query: Partial<QuerySpec>): DataWidget {
  return {
    id: "pivot",
    type: "pivot",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 12, h: 8 },
    query: { dimensions: [{ fieldId: "region" }, YEAR], pivotColumns: 1, metrics: METRICS, filters: [], sort: [], limit: 100, ...query },
    style: {},
  };
}

function scorecardWidget(id: string, metric: MetricRef, filters: FilterClause[]): DataWidget {
  return {
    id,
    type: "scorecard",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 4, h: 4 },
    query: { dimensions: [], metrics: [metric], filters, sort: [] },
    style: {},
  };
}

function reportWith(...widgets: DataWidget[]) {
  return { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets }] };
}

let session: WidgetQuerySession;
beforeAll(async () => {
  session = await createWidgetQuerySession(source, rows);
});
afterAll(() => session.dispose());

async function runMain(widget: DataWidget, filters: FilterState = {}): Promise<QueryResult> {
  const res = await session.run({ report: reportWith(widget), widgetId: widget.id, interaction: { filters, drill: {} } });
  if (!("main" in res)) throw new Error("expected a chart result");
  return res.main;
}

async function scorecards(filters: FilterClause[], crossFilters: FilterState = {}): Promise<(number | null)[]> {
  const out: (number | null)[] = [];
  for (const [i, metric] of METRICS.entries()) {
    const main = await runMain(scorecardWidget(`score-${i}`, metric, filters), crossFilters);
    out.push(main.rows[0]![0] as number | null);
  }
  return out;
}

const regionIs = (value: string | null): FilterClause => ({ kind: "in", dimension: { fieldId: "region" }, values: [value] });
const yearIs = (year: number): FilterClause => ({ kind: "range", dimension: { fieldId: "order_date" }, from: `${year}-01-01`, to: `${year}-12-31` });

describe("pivot table query (widget-results seam)", () => {
  it("returns cells, row totals, column totals and a grand total that each equal a scorecard", async () => {
    const table = pivotTable(await runMain(pivot({})), pivot({}).query);

    expect(table.rowHeaders).toEqual([["South"], ["West"], ["North"], [null], ["East"]]);
    expect(table.columnHeaders).toEqual([["2023-01-01"], ["2024-01-01"], ["2025-01-01"]]);
    expect(table.truncatedRows).toBe(false);
    expect(table.truncatedColumns).toBe(false);

    expect(table.cells[0]![0]).toEqual([200, 100, 2]);
    expect(table.cells[1]![0]).toEqual([null, null, null]);
    expect(table.cells[3]![0]).toEqual([7, 7, 1]);

    for (const [i, header] of table.rowHeaders.entries()) {
      expect(table.rowTotals![i]).toEqual(await scorecards([regionIs(header[0] as string | null)]));
    }
    for (const [j, year] of [2023, 2024, 2025].entries()) {
      expect(table.columnTotals![j]).toEqual(await scorecards([yearIs(year)]));
    }
    const all = await scorecards([]);
    expect(table.grandTotal).toEqual(all);
    expect(all[0]).toBe(463);
    expect(all[1]).toBeCloseTo(463 / 11);
    expect(all[2]).toBe(5);
  });

  it("keeps totals over every row and column when the limits truncate the table", async () => {
    const widget = pivot({ limit: 2, columnLimit: 1 });
    const table = pivotTable(await runMain(widget), widget.query);

    expect(table.rowHeaders).toEqual([["South"], ["West"]]);
    expect(table.columnHeaders).toEqual([["2023-01-01"]]);
    expect(table.truncatedRows).toBe(true);
    expect(table.truncatedColumns).toBe(true);
    expect(table.totalRowCount).toBe(5);
    expect(table.totalColumnCount).toBe(3);

    expect(table.rowTotals![0]).toEqual(await scorecards([regionIs("South")]));
    expect(table.rowTotals![1]).toEqual(await scorecards([regionIs("West")]));
    expect(table.columnTotals![0]).toEqual(await scorecards([yearIs(2023)]));
    expect(table.grandTotal).toEqual(await scorecards([]));
    expect(table.cells[0]![0]).toEqual([200, 100, 2]);
    expect(table.cells[1]![0]).toEqual([null, null, null]);
  });

  it("loses only rows off the bottom, and no totals, when a source caps the result", async () => {
    const widget = pivot({ dimensions: [{ fieldId: "region" }, { fieldId: "category" }, YEAR] });
    const result = await runMain(widget);
    const whole = pivotTable(result, widget.query);
    // The grand total, a row per column and a row per table row: never one per cell.
    expect(result.rows).toHaveLength(1 + whole.columnHeaders.length + whole.rowHeaders.length);

    const capped = pivotTable({ ...result, rows: result.rows.slice(0, 8) }, widget.query);
    expect(capped.rowHeaders).toEqual(whole.rowHeaders.slice(0, 4));
    expect(capped.cells).toEqual(whole.cells.slice(0, 4));
    expect(capped.columnTotals).toEqual(whole.columnTotals);
    expect(capped.grandTotal).toEqual(whole.grandTotal);
    expect(capped.truncatedRows).toBe(true);
  });

  it("applies widget filters and cross-filters to cells and totals", async () => {
    const filter: FilterClause = { kind: "in", dimension: { fieldId: "category" }, values: ["A", null] };
    const cross: FilterState = {
      "xf:other": { dataSourceId: source.id, sourceWidgetId: "other", clause: { kind: "in", dimension: { fieldId: "channel" }, values: ["Web"] } },
    };
    const widget = pivot({ filters: [filter] });
    const table = pivotTable(await runMain(widget, cross), widget.query);

    expect(table.rowHeaders).toEqual([["South"], ["West"], ["North"], [null]]);
    expect(table.grandTotal).toEqual(await scorecards([filter], cross));
    expect(table.rowTotals![2]).toEqual(await scorecards([filter, regionIs("North")], cross));
    expect(table.columnTotals![0]).toEqual(await scorecards([filter, yearIs(2023)], cross));
  });

  it("sorts rows by a row dimension or a metric and breaks ties by the row dimensions", async () => {
    const byRegion = pivot({ sort: [{ column: "d0", dir: "asc" }] });
    expect(pivotTable(await runMain(byRegion), byRegion.query).rowHeaders).toEqual([["East"], ["North"], ["South"], ["West"], [null]]);
    const byYear = pivot({ sort: [{ column: "d1", dir: "asc" }] });
    expect(pivotTable(await runMain(byYear), byYear.query).rowHeaders[0]).toEqual(["South"]);
    const byAvg = pivot({ sort: [{ column: "m1", dir: "asc" }] });
    expect(pivotTable(await runMain(byAvg), byAvg.query).rowHeaders[0]).toEqual(["East"]);
  });

  it("orders date rows by date and handles a pivot without column dimensions", async () => {
    const widget = pivot({ dimensions: [YEAR], pivotColumns: undefined });
    const table = pivotTable(await runMain(widget), widget.query);
    expect(table.rowHeaders).toEqual([["2023-01-01"], ["2024-01-01"], ["2025-01-01"]]);
    expect(table.columnHeaders).toEqual([[]]);
    expect(table.cells.map((row) => row[0])).toEqual([
      await scorecards([yearIs(2023)]),
      await scorecards([yearIs(2024)]),
      await scorecards([yearIs(2025)]),
    ]);
    expect(table.columnTotals).toEqual([await scorecards([])]);
    expect(table.rowTotals).toBeNull();
  });

  it("nests two column dimensions and matches their totals", async () => {
    const widget = pivot({ dimensions: [{ fieldId: "region" }, { fieldId: "category" }, { fieldId: "channel" }], pivotColumns: 2 });
    const table = pivotTable(await runMain(widget), widget.query);
    expect(table.columnHeaders).toEqual([
      ["A", "Shop"],
      ["A", "Web"],
      ["B", "Shop"],
      ["B", "Web"],
      [null, "Shop"],
    ]);
    const aWeb = table.columnHeaders.findIndex((h) => h[0] === "A" && h[1] === "Web");
    expect(table.columnTotals![aWeb]).toEqual(
      await scorecards([
        { kind: "in", dimension: { fieldId: "category" }, values: ["A"] },
        { kind: "in", dimension: { fieldId: "channel" }, values: ["Web"] },
      ]),
    );
    const east = table.rowHeaders.findIndex((h) => h[0] === "East");
    const nullShop = table.columnHeaders.findIndex((h) => h[0] === null);
    expect(table.cells[east]![nullShop]).toEqual([1, 1, 1]);
    expect(table.grandTotal).toEqual(await scorecards([]));
  });

  it("handles the same field as a row and a column (coinciding grouping sets)", async () => {
    const widget = pivot({ dimensions: [{ fieldId: "region" }, { fieldId: "region" }], pivotColumns: 1 });
    const table = pivotTable(await runMain(widget), widget.query);
    expect(table.rowHeaders).toEqual([["South"], ["West"], ["North"], [null], ["East"]]);
    for (const [i, header] of table.rowHeaders.entries()) {
      const j = table.columnHeaders.findIndex((h) => h[0] === header[0]);
      expect(table.cells[i]![j]).toEqual(table.rowTotals![i]);
      expect(table.cells[i]!.filter((cell) => cell.some((v) => v !== null))).toHaveLength(1);
    }
    expect(table.grandTotal).toEqual(await scorecards([]));
  });

  it("keeps each group together under its subtotal row, and every subtotal equals a scorecard", async () => {
    const widget = pivot({ dimensions: [{ fieldId: "region" }, { fieldId: "category" }, YEAR], pivotColumns: 1 });
    const table = pivotTable(await runMain(widget), widget.query);
    // Regions by their own revenue, then categories by revenue within each region.
    expect(table.rowHeaders.map((h, i) => [table.rowLevels[i], ...h])).toEqual([
      [1, "South", null],
      [2, "South", "A"],
      [2, "South", "B"],
      [1, "West", null],
      [2, "West", "A"],
      [2, "West", "B"],
      [1, "North", null],
      [2, "North", "A"],
      [2, "North", "B"],
      [1, null, null],
      [2, null, "A"],
      [1, "East", null],
      [2, "East", null],
    ]);
    for (const [i, header] of table.rowHeaders.entries()) {
      if (table.rowLevels[i] !== 1) continue;
      expect(table.rowTotals![i]).toEqual(await scorecards([regionIs(header[0] as string | null)]));
    }
    expect(table.cells[0]![0]).toEqual(await scorecards([regionIs("South"), yearIs(2023)]));

    const limited = pivot({ ...widget.query, limit: 3 });
    const cut = pivotTable(await runMain(limited), limited.query);
    expect(cut.rowHeaders).toEqual([["South", null], ["South", "A"], ["South", "B"], ["West", null], ["West", "A"]]);
    expect(cut.totalRowCount).toBe(8);
    expect(cut.truncatedRows).toBe(true);

    const flat = pivot({ ...widget.query });
    flat.style = { pivotSubtotals: false };
    const withoutSubtotals = pivotTable(await runMain(flat), flat.query);
    expect(withoutSubtotals.rowHeaders).toEqual(table.rowHeaders);
    expect(withoutSubtotals.cells[0]![0]).toEqual(table.cells[0]![0]);
    expect(pivotTable(await runMain(flat), flat.query, { groups: false }).rowLevels.every((l) => l === 2)).toBe(true);
  });

  it("shows no rows when nothing passes the filters", async () => {
    const widget = pivot({ filters: [regionIs("Nowhere")] });
    const table = pivotTable(await runMain(widget), widget.query);
    expect(table.rowHeaders).toEqual([]);
  });
});
