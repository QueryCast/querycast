import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget, QuerySpec, WidgetType } from "../document/types";
import { widgetForDownload } from "../query/widgetData";
import { createWidgetQuerySession, type WidgetQuerySession } from "../test/widgetResults";
import { widgetCsv } from "./csv";

const source: DataSource = {
  id: "orders",
  name: "Orders",
  kind: "csv",
  fileName: "orders.csv",
  fields: [
    { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
    { id: "order_date", sourceName: "Order Date", name: "Order Date", type: "date", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  ],
};

const rows = [
  { Region: "North, East", "Order Date": "2024-01-05", Revenue: 10 },
  { Region: "North, East", "Order Date": "2024-02-05", Revenue: 20 },
  { Region: "=HYPERLINK()", "Order Date": "2024-01-20", Revenue: 5 },
  { Region: "South", "Order Date": "2024-02-11", Revenue: 1 },
  { Region: null, "Order Date": "2024-02-12", Revenue: 2 },
];

function widget(type: WidgetType, query: Partial<QuerySpec>, style: DataWidget["style"] = {}): DataWidget {
  return {
    id: "w",
    type,
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 12, h: 8 },
    query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [], ...query },
    style,
  };
}

let session: WidgetQuerySession;
beforeAll(async () => {
  session = await createWidgetQuerySession(source, rows);
});
afterAll(() => session.dispose());

async function csvOf(w: DataWidget): Promise<string> {
  const shown = widgetForDownload(w);
  const report = { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [shown] }] };
  const res = await session.run({ report, widgetId: shown.id, interaction: { filters: {}, drill: {} }, download: true });
  if (!("main" in res)) throw new Error("expected a chart result");
  return widgetCsv({ type: w.type, spec: w.query, fields: source.fields, result: res.main, fiscalYearStartMonth: 1 }).csv;
}

describe("widget CSV (widget-results seam)", () => {
  it("a table downloads under its shown names, escaped and safe to open in a spreadsheet", async () => {
    const table = widget(
      "table",
      { dimensions: [{ fieldId: "region", label: "Area" }], metrics: [{ fieldId: "revenue", agg: "sum", label: "Sales" }], sort: [{ column: "m0", dir: "desc" }] },
    );
    expect(await csvOf(table)).toBe(
      ['Area,Sales', '"North, East",30', "'=HYPERLINK(),5", ",2", "South,1", ""].join("\r\n"),
    );
  });

  it("a month bucket reads as on the chart, and a pivot keeps only its body rows", async () => {
    const pivot = widget("pivot", { dimensions: [{ fieldId: "region" }, { fieldId: "order_date", granularity: "month" }], pivotColumns: 1, limit: 2 });
    expect((await csvOf(pivot)).split("\r\n")).toEqual([
      "Region,Order Date,Revenue",
      '"North, East",Jan 2024,10',
      '"North, East",Feb 2024,20',
      "'=HYPERLINK(),Jan 2024,5",
      "",
    ]);
  });

  it("a histogram downloads its empty bins too", async () => {
    const histogram = widget("histogram", { dimensions: [{ fieldId: "revenue" }], metrics: [] }, { histogramBinWidth: 5 });
    expect((await csvOf(histogram)).split("\r\n")).toEqual(["Revenue (from),Revenue (to),Count", "0,5,2", "5,10,1", "10,15,1", "15,20,1", ""]);
    const split = widget("histogram", { dimensions: [{ fieldId: "revenue" }, { fieldId: "order_date", granularity: "month" }], metrics: [] }, { histogramBinWidth: 10 });
    expect((await csvOf(split)).split("\r\n")).toEqual([
      "Revenue (from),Revenue (to),Order Date,Count",
      "0,10,Feb 2024,2",
      "0,10,Jan 2024,1",
      "10,20,Feb 2024,1",
      "10,20,Jan 2024,1",
      "",
    ]);
  });

  it("a pie's Other slice is named", async () => {
    const pie = widget("pie", { dimensions: [{ fieldId: "region" }], limit: 2 });
    expect((await csvOf(pie)).split("\r\n")).toEqual(["Region,Revenue", '"North, East",30', "'=HYPERLINK(),5", "Other,3", ""]);
  });
});
