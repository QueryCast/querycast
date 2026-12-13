import { expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget } from "../document/types";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "sheet",
  name: "Sheet",
  kind: "csv",
  fileName: "sheet.csv",
  fields: [
    { id: "store", sourceName: "Store", name: "Store", type: "text", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric", semantic: "currency", currency: "USD", decimalSeparator: "." },
    { id: "margin", sourceName: "Margin", name: "Margin", type: "number", role: "metric", semantic: "percent", decimalSeparator: "." },
    { id: "plain_rate", sourceName: "Plain rate", name: "Plain rate", type: "number", role: "metric", decimalSeparator: "." },
  ],
};

const rows = [
  { Store: "A", Revenue: "$1,234.56", Margin: "12.5%", "Plain rate": "12.5%" },
  { Store: "B", Revenue: "($12.00)", Margin: "0.25", "Plain rate": "7" },
  { Store: "C", Revenue: "$3", Margin: "(5%)", "Plain rate": "" },
];

const table = (metrics: DataWidget["query"]["metrics"]): DataWidget => ({
  id: "t",
  type: "table",
  dataSourceId: source.id,
  layout: { x: 0, y: 0, w: 4, h: 4 },
  query: { dimensions: [{ fieldId: "store" }], metrics, filters: [], sort: [{ column: "d0", dir: "asc" }] },
  style: {},
});

async function run(widget: DataWidget) {
  const report = { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [widget] }] };
  const result = await runWidgetQuery({ report, widgetId: widget.id, interaction: { filters: {}, drill: {} }, rows });
  if (!("main" in result)) throw new Error("expected a chart result");
  return result.main.rows;
}

it("a percent field stores percent-sign values as ratios, and keeps plain values as they are", async () => {
  expect(await run(table([{ fieldId: "margin", agg: "sum" }]))).toEqual([
    ["A", 0.125],
    ["B", 0.25],
    ["C", -0.05],
  ]);
});

it("a number field that is not percent keeps today's cast", async () => {
  expect(await run(table([{ fieldId: "plain_rate", agg: "sum" }]))).toEqual([
    ["A", 12.5],
    ["B", 7],
    ["C", null],
  ]);
});

it("a currency field parses symbols, grouping and accounting negatives", async () => {
  expect(await run(table([{ fieldId: "revenue", agg: "sum" }]))).toEqual([
    ["A", 1234.56],
    ["B", -12],
    ["C", 3],
  ]);
});
