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
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
    { id: "ordered", sourceName: "Ordered", name: "Order date", type: "date", role: "dimension" },
    { id: "size", sourceName: "", name: "Order size", type: "text", role: "dimension", formula: 'if([revenue] >= 30, "Large", "Small")' },
    { id: "net", sourceName: "", name: "Net revenue", type: "number", role: "metric", formula: "[revenue] * 0.5" },
    { id: "due", sourceName: "", name: "Due date", type: "date", role: "dimension", formula: 'dateAdd([ordered], 10, "day")' },
    { id: "market", sourceName: "", name: "Market", type: "text", role: "dimension", formula: 'case([region] = "North", "Northern", [region])' },
  ],
};

const rows = [
  { Region: "North", Revenue: 30, Ordered: "2024-01-01" },
  { Region: "North", Revenue: 15, Ordered: "2024-01-20" },
  { Region: "South", Revenue: 80, Ordered: "2024-02-05" },
];

const chart: DataWidget = {
  id: "region-chart",
  type: "bar",
  dataSourceId: source.id,
  layout: { x: 0, y: 0, w: 6, h: 4 },
  query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [{ column: "m0", dir: "desc" }] },
  style: {},
};

const sizeChart: DataWidget = {
  ...chart,
  id: "size-chart",
  query: { ...chart.query, dimensions: [{ fieldId: "size" }] },
};

const control = (id: string, type: DataWidget["type"], fieldId: string): DataWidget => ({
  id,
  type,
  dataSourceId: source.id,
  layout: { x: 0, y: 4, w: 4, h: 1 },
  query: { dimensions: [{ fieldId }], metrics: [], filters: [], sort: [] },
  style: {},
});

const run = (widgets: DataWidget[], widgetId: string, filters: FilterState = {}) =>
  runWidgetQuery({
    report: { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets }] },
    widgetId,
    interaction: { filters, drill: {} },
    rows,
  });

describe("calculated fields in filters, controls and cross-filters", () => {
  it("applies a widget filter on a calculated text field", async () => {
    const filtered: DataWidget = { ...chart, query: { ...chart.query, filters: [{ kind: "in", dimension: { fieldId: "size" }, values: ["Large"] }] } };
    const result = await run([filtered], filtered.id);
    expect("main" in result && result.main.rows).toEqual([["South", 80], ["North", 30]]);
  });

  it("applies a widget range filter on a calculated number field", async () => {
    const filtered: DataWidget = { ...chart, query: { ...chart.query, filters: [{ kind: "range", dimension: { fieldId: "net" }, from: 10 }] } };
    const result = await run([filtered], filtered.id);
    expect("main" in result && result.main.rows).toEqual([["South", 80], ["North", 30]]);
  });

  it("lists a calculated field's values in a dropdown with row counts", async () => {
    const dropdown = control("size-control", "dropdown", "size");
    const result = await run([chart, dropdown], dropdown.id);
    expect("options" in result && result.options.rows).toEqual([["Large", 2], ["Small", 1]]);
  });

  it("narrows other widgets to the calculated value picked in a multi-select", async () => {
    const multi = control("market-control", "multiselect", "market");
    const result = await run([chart, multi], chart.id, {
      [multi.id]: { dataSourceId: source.id, sourceWidgetId: multi.id, clause: { kind: "in", dimension: { fieldId: "market" }, values: ["Northern"] } },
    });
    expect("main" in result && result.main.rows).toEqual([["North", 45]]);
  });

  it("cascades a dropdown's calculated options from another control's selection", async () => {
    const regions = control("region-control", "dropdown", "region");
    const sizes = control("size-control", "dropdown", "size");
    const result = await run([chart, regions, sizes], sizes.id, {
      [regions.id]: { dataSourceId: source.id, sourceWidgetId: regions.id, clause: { kind: "in", dimension: { fieldId: "region" }, values: ["North"] } },
    });
    expect("options" in result && result.options.rows).toEqual([["Large", 1], ["Small", 1]]);
  });

  it("reports the bounds of a calculated date field for a date range control", async () => {
    const range = control("due-control", "daterange", "due");
    const result = await run([chart, range], range.id);
    const bounds = "options" in result ? result.options.rows[0]?.map((value) => String(value).slice(0, 10)) : null;
    expect(bounds).toEqual(["2024-01-11", "2024-02-15"]);
  });

  it("filters by a date range control on a calculated date field", async () => {
    const range = control("due-control", "daterange", "due");
    const result = await run([chart, range], chart.id, {
      [range.id]: { dataSourceId: source.id, sourceWidgetId: range.id, clause: { kind: "range", dimension: { fieldId: "due" }, from: "2024-01-11", to: "2024-01-31" } },
    });
    expect("main" in result && result.main.rows).toEqual([["North", 45]]);
  });

  it("cross-filters other widgets from a chart grouped by a calculated field", async () => {
    const result = await run([chart, sizeChart], chart.id, {
      ["xf:" + sizeChart.id]: { dataSourceId: source.id, sourceWidgetId: sizeChart.id, clause: { kind: "in", dimension: { fieldId: "size" }, values: ["Small"] } },
    });
    expect("main" in result && result.main.rows).toEqual([["North", 15]]);
  });

  it("does not cross-filter the chart that emitted the calculated selection", async () => {
    const result = await run([chart, sizeChart], sizeChart.id, {
      ["xf:" + sizeChart.id]: { dataSourceId: source.id, sourceWidgetId: sizeChart.id, clause: { kind: "in", dimension: { fieldId: "size" }, values: ["Small"] } },
    });
    expect("main" in result && result.main.rows).toEqual([["Large", 110], ["Small", 15]]);
  });
});
