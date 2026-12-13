import { expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget, QuerySpec } from "../document/types";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "s",
  name: "S",
  kind: "csv",
  fileName: "s.csv",
  fields: [
    { id: "store", sourceName: "Store", name: "Store", type: "text", role: "dimension" },
    { id: "channel", sourceName: "Channel", name: "Channel", type: "text", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  ],
};

const rows = [
  { Store: "C", Channel: "Web", Revenue: "20" },
  { Store: "A", Channel: "Web", Revenue: "50" },
  { Store: "D", Channel: "Shop", Revenue: "20" },
  { Store: "B", Channel: "Shop", Revenue: "20" },
];

async function categories(query: Partial<QuerySpec>, type: DataWidget["type"] = "bar"): Promise<unknown[]> {
  const widget: DataWidget = {
    id: "w",
    type,
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 6, h: 6 },
    query: { dimensions: [{ fieldId: "store" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [], ...query },
    style: {},
  };
  const report = { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [widget] }] };
  const result = await runWidgetQuery({ report, widgetId: widget.id, interaction: { filters: {}, drill: {} }, rows });
  if (!("main" in result)) throw new Error("expected a chart result");
  return [...new Set(result.main.rows.map((r) => r[0]))];
}

it("a secondary sort orders ties in the first sort column", async () => {
  expect(await categories({ sort: [{ column: "m0", dir: "desc" }, { column: "d0", dir: "desc" }] })).toEqual(["A", "D", "C", "B"]);
  expect(await categories({ sort: [{ column: "m0", dir: "desc" }, { column: "d0", dir: "asc" }] })).toEqual(["A", "B", "C", "D"]);
});

it("the breakdown query orders its categories by both sort columns too", async () => {
  const breakdown = { dimensions: [{ fieldId: "store" }, { fieldId: "channel" }] };
  expect(await categories({ ...breakdown, sort: [{ column: "m0", dir: "desc" }, { column: "d0", dir: "desc" }] })).toEqual(["A", "D", "C", "B"]);
});

it("a heatmap orders its X axis by both sort columns", async () => {
  const xs = await categories({ dimensions: [{ fieldId: "store" }, { fieldId: "channel" }], sort: [{ column: "m0", dir: "desc" }, { column: "d0", dir: "desc" }] }, "heatmap");
  expect(xs).toEqual(["A", "D", "C", "B"]);
});

it("a pivot table orders its rows by both sort columns", async () => {
  const rowsOrder = await categories({ dimensions: [{ fieldId: "store" }], sort: [{ column: "m0", dir: "desc" }, { column: "d0", dir: "desc" }] }, "pivot");
  expect(rowsOrder.filter((v) => v !== null)).toEqual(["A", "D", "C", "B"]);
});

it("a row limit keeps the categories the two sorts put first", async () => {
  expect(await categories({ limit: 2, sort: [{ column: "m0", dir: "desc" }, { column: "d0", dir: "desc" }] })).toEqual(["A", "D"]);
});

it("a heatmap's top N breaks ties in the metric by the secondary sort", async () => {
  const heatmap = { dimensions: [{ fieldId: "store" }, { fieldId: "channel" }], limit: 2 };
  expect(await categories({ ...heatmap, sort: [{ column: "m0", dir: "desc" }, { column: "d0", dir: "desc" }] }, "heatmap")).toEqual(["A", "D"]);
  expect(await categories({ ...heatmap, sort: [{ column: "m0", dir: "desc" }, { column: "d0", dir: "asc" }] }, "heatmap")).toEqual(["A", "B"]);
});

it("a pivot table's row limit keeps the rows the two sorts put first", async () => {
  const kept = await categories({ dimensions: [{ fieldId: "store" }], limit: 2, sort: [{ column: "m0", dir: "desc" }, { column: "d0", dir: "desc" }] }, "pivot");
  expect(kept.filter((v) => v !== null)).toEqual(["A", "D"]);
});
