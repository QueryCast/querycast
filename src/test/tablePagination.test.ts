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
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  ],
};

const cityRows = Array.from({ length: 23 }, (_, i) => {
  const n = i + 1;
  return {
    Region: n % 2 === 0 ? "West" : "East",
    City: `c${String(n).padStart(2, "0")}`,
    Revenue: n <= 20 ? 1000 - 10 * n : 500,
  };
});

function makeTable(overrides: Partial<DataWidget> = {}, style: DataWidget["style"] = { pageSize: 10 }): DataWidget {
  return {
    id: "t",
    type: "table",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 12, h: 8 },
    query: {
      dimensions: [{ fieldId: "city" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [{ column: "m0", dir: "desc" }],
    },
    style,
    ...overrides,
  };
}

async function run(table: DataWidget, interaction: { filters?: FilterState; tablePage?: number; tableSort?: Record<string, never> } = {}) {
  const res = await runWidgetQuery({
    report: { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [table] }] },
    widgetId: table.id,
    interaction: { filters: {}, drill: {}, ...interaction },
    rows: cityRows,
  });
  if (!("main" in res)) throw new Error("expected a chart result");
  return res;
}

const cities = (rows: readonly (readonly unknown[])[]) => rows.map((r) => r[0]);

describe("table pagination (widget-results seam)", () => {
  it("continues calculations across pages and includes filtered groups beyond the limit in shares", async () => {
    const table = makeTable();
    table.query.limit = 11;
    table.style.showTotals = true;
    table.query.metrics = [
      { fieldId: "revenue", agg: "sum", showAs: "runningTotal" },
      { fieldId: "revenue", agg: "sum", showAs: "percentOfTotal" },
      { fieldId: "revenue", agg: "sum", showAs: "difference" },
      { fieldId: "revenue", agg: "sum", showAs: "percentChange" },
    ];
    const res = await run(table, {
      tablePage: 1,
      filters: { xf: { dataSourceId: source.id, sourceWidgetId: "bar", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["East"] } } },
    });
    // Ten cities from 990 down to 810, then two tied at 500.
    expect(res.main.rows).toEqual([["c21", 9500, 0.05, -310, -310 / 810]]);
    expect(res.rowCount?.rows).toEqual([[11]]);
    expect(res.totals?.rows).toEqual([[10000, 1, null, null]]);
  });

  it("returns the first page of rows with the total row count", async () => {
    const res = await run(makeTable());
    expect(cities(res.main.rows)).toEqual(["c01", "c02", "c03", "c04", "c05", "c06", "c07", "c08", "c09", "c10"]);
    expect(res.rowCount?.rows).toEqual([[23]]);
  });

  it("returns only the table's own columns on a page", async () => {
    const res = await run(makeTable(), { tablePage: 1 });
    expect(res.main.columns).toEqual(["d0", "m0"]);
  });

  it("still reports the total row count on a page past the last one", async () => {
    const res = await run(makeTable(), { tablePage: 5 });
    expect(res.main.rows).toEqual([]);
    expect(res.main.columns).toEqual(["d0", "m0"]);
    expect(res.rowCount?.rows).toEqual([[23]]);
  });

  it("reports zero rows when nothing matches", async () => {
    const filters: FilterState = {
      f: { dataSourceId: source.id, sourceWidgetId: "ctl", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["Nowhere"] } },
    };
    const res = await run(makeTable(), { filters });
    expect(res.main.rows).toEqual([]);
    expect(res.rowCount?.rows).toEqual([[0]]);
  });

  it("returns later pages by offset, ending with a short last page", async () => {
    const second = await run(makeTable(), { tablePage: 1 });
    expect(cities(second.main.rows)).toEqual(["c11", "c12", "c13", "c14", "c15", "c16", "c17", "c18", "c19", "c20"]);
    const last = await run(makeTable(), { tablePage: 2 });
    expect(cities(last.main.rows)).toEqual(["c21", "c22", "c23"]);
    expect(last.rowCount?.rows).toEqual([[23]]);
  });

  it("pages stably across ties in the sort", async () => {
    // c01..c08 have Revenue 990..920, c09..c12 tie at 900, and c13..c20 have 870..800,
    // so the 4-row tie sits at positions 8..11 and straddles the pageSize 10 boundary.
    const tiedRows = cityRows.map((r, i) => (i >= 8 && i <= 11 ? { ...r, Revenue: 900 } : r));
    const table = makeTable({}, { pageSize: 10 });
    const runPage = async (tablePage: number) => {
      const res = await runWidgetQuery({
        report: { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [table] }] },
        widgetId: table.id,
        interaction: { filters: {}, drill: {}, tablePage },
        rows: tiedRows,
      });
      if (!("main" in res)) throw new Error("expected a chart result");
      return cities(res.main.rows);
    };
    const [page0, page1, page2] = [await runPage(0), await runPage(1), await runPage(2)];
    const tied = new Set(["c09", "c10", "c11", "c12"]);
    expect(page0.slice(8).every((c) => tied.has(String(c)))).toBe(true);
    expect(page1.slice(0, 2).every((c) => tied.has(String(c)))).toBe(true);
    const seen = [...page0, ...page1, ...page2];
    expect(seen).toHaveLength(23);
    expect(new Set(seen).size).toBe(23);
  });

  it("counts rows after filters, and applies a sort across all pages", async () => {
    const filters: FilterState = {
      f: { dataSourceId: source.id, sourceWidgetId: "ctl", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["East"] } },
    };
    const table = makeTable({ query: { ...makeTable().query, sort: [{ column: "d0", dir: "desc" }] } });
    const res = await run(table, { filters });
    expect(res.rowCount?.rows).toEqual([[12]]);
    expect(cities(res.main.rows)).toEqual(["c23", "c21", "c19", "c17", "c15", "c13", "c11", "c09", "c07", "c05"]);
  });

  it("caps the paged rows at the table's row limit", async () => {
    const table = makeTable({ query: { ...makeTable().query, limit: 15 } });
    const res = await run(table, { tablePage: 1 });
    expect(cities(res.main.rows)).toEqual(["c11", "c12", "c13", "c14", "c15"]);
    expect(res.rowCount?.rows).toEqual([[15]]);
  });

  it("does not paginate in scroll mode (no pageSize)", async () => {
    const res = await run(makeTable({}, {}), { tablePage: 1 });
    expect(res.main.rows).toHaveLength(23);
    expect(res.rowCount).toBeUndefined();
  });

  it("leaves the totals row covering every row, not just the page", async () => {
    const res = await run(makeTable({}, { pageSize: 10, showTotals: true }), { tablePage: 2 });
    const all = cityRows.reduce((sum, r) => sum + r.Revenue, 0);
    expect(res.totals?.rows).toEqual([[all]]);
  });
});
