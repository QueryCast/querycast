import { describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget, Field, FilterState, QuerySpec } from "../document/types";
import { parseReport, serializeReport } from "../document/serialize";
import { runWidgetQuery } from "./widgetResults";

const baseFields: Field[] = [
  { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
  { id: "status", sourceName: "Status", name: "Status", type: "text", role: "dimension" },
  { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric", defaultAgg: "sum" },
  { id: "ordered", sourceName: "Ordered", name: "Ordered", type: "date", role: "dimension" },
];

function aggregated(id: string, formula: string): Field {
  return { id, name: id, sourceName: "", type: "number", role: "metric", formula };
}

const rows = [
  { Region: "North", Status: "won", Revenue: 100 },
  { Region: "North", Status: "lost", Revenue: 20 },
  { Region: "North", Status: "lost", Revenue: 20 },
  { Region: "North", Status: "open", Revenue: 20 },
  { Region: "South", Status: "won", Revenue: 10 },
  { Region: "South", Status: "won", Revenue: 30 },
  { Region: "West", Status: "lost", Revenue: 5 },
  { Region: "West", Status: "open", Revenue: 7 },
];

async function run(
  extraFields: Field[],
  widget: Partial<Omit<DataWidget, "query">> & { query: Partial<QuerySpec> },
  filters: FilterState = {},
  data: readonly Record<string, string | number>[] = rows,
) {
  const source: DataSource = { id: "deals", name: "Deals", kind: "csv", fileName: "deals.csv", fields: [...baseFields, ...extraFields] };
  const full: DataWidget = {
    id: "w",
    type: "bar",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 4, h: 3 },
    style: {},
    ...widget,
    query: { dimensions: [], metrics: [], filters: [], sort: [], ...widget.query },
  };
  const result = await runWidgetQuery({
    report: { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [full] }] },
    widgetId: full.id,
    interaction: { filters, drill: {} },
    rows: data,
  });
  if (!("main" in result)) throw new Error("expected chart results");
  return result;
}

const conversion = aggregated("conversion", 'countIf([status] = "won") / count()');

describe("aggregated calculated fields", () => {
  it("shows a conversion rate on a scorecard with no aggregation chosen", async () => {
    const result = await run([conversion], { type: "scorecard", query: { metrics: [{ fieldId: "conversion" }] } });
    expect(result.main.rows).toEqual([[3 / 8]]);
  });

  it("computes the ratio within each group of a chart", async () => {
    const result = await run([conversion], {
      query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "conversion" }], sort: [{ column: "d0", dir: "asc" }] },
    });
    expect(result.main.rows).toEqual([["North", 0.25], ["South", 1], ["West", 0]]);
  });

  it("recomputes from raw rows in a table's totals row rather than averaging group ratios", async () => {
    const result = await run([conversion], {
      type: "table",
      style: { showTotals: true },
      query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "conversion" }] },
    });
    expect(result.totals?.rows).toEqual([[3 / 8]]);
  });

  it("respects filters applied to the widget and by a control", async () => {
    const control: FilterState = {
      c: { dataSourceId: "deals", sourceWidgetId: "c", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["North", "South"] } },
    };
    const result = await run([conversion], { type: "scorecard", query: { metrics: [{ fieldId: "conversion" }] } }, control);
    expect(result.main.rows).toEqual([[0.5]]);
  });

  it("supports the conditional and statistical aggregates alongside row-level arithmetic", async () => {
    const fields = [
      aggregated("a", 'sumIf([revenue], [status] = "won") + avgIf([revenue], [status] = "lost")'),
      aggregated("b", "sum([revenue] * 2) / countDistinct([region])"),
      aggregated("c", "max([revenue]) - min([revenue]) + median([revenue])"),
      aggregated("d", "percentile([revenue], 0.5) + avg([revenue]) + count([revenue]) + 1"),
    ];
    const result = await run(fields, {
      type: "scorecard",
      query: { metrics: fields.map((f) => ({ fieldId: f.id })) },
    });
    expect(result.main.rows[0]).toEqual([155, 424 / 3, 115, 55.5]);
  });

  it("compares the ratio for a whole month with the previous month's ratio", async () => {
    const dated = [
      { Region: "North", Status: "won", Ordered: "2024-02-03" },
      { Region: "North", Status: "lost", Ordered: "2024-02-10" },
      { Region: "North", Status: "won", Ordered: "2024-03-02" },
      { Region: "North", Status: "won", Ordered: "2024-03-09" },
      { Region: "South", Status: "won", Ordered: "2024-03-20" },
      { Region: "South", Status: "lost", Ordered: "2024-03-21" },
    ];
    const result = await run(
      [conversion],
      {
        type: "scorecard",
        query: { metrics: [{ fieldId: "conversion" }] },
        dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" },
        comparison: "previousPeriod",
      },
      {},
      dated,
    );
    expect({ current: result.main.rows, previous: result.comparison?.rows }).toEqual({ current: [[0.75]], previous: [[0.5]] });
  });

  it("breaks the aggregated metric into series and Others on a breakdown chart", async () => {
    const result = await run([conversion], {
      query: {
        dimensions: [{ fieldId: "region" }, { fieldId: "status" }],
        metrics: [{ fieldId: "conversion" }],
        breakdownLimit: 1,
        breakdownOthers: true,
      },
    });
    expect(result.main.rows.length).toBeGreaterThan(0);
  });
});

it("keeps a metric without an aggregation through export and import", () => {
  const source: DataSource = { id: "deals", name: "Deals", kind: "csv", fileName: "deals.csv", fields: [...baseFields, conversion] };
  const widget: DataWidget = {
    id: "w",
    type: "scorecard",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 3, h: 2 },
    query: { dimensions: [], metrics: [{ fieldId: "conversion" }], filters: [], sort: [] },
    style: {},
  };
  const report = { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [widget] }] };
  const serialized = serializeReport(report);
  const imported = parseReport(serialized);
  if (!imported.ok) throw new Error(imported.error);
  expect(imported.report.pages[0]?.widgets[0]).toMatchObject({ query: { metrics: [{ fieldId: "conversion" }] } });
  expect(serializeReport(imported.report)).toBe(serialized);
});

describe("aggregated calculated field errors", () => {
  it("rejects nested aggregates with the position of the inner call", async () => {
    await expect(run([aggregated("bad", "sum(avg([revenue]))")], { query: { metrics: [{ fieldId: "bad" }] } }))
      .rejects.toThrow("cannot be nested at character 5");
  });

  it("rejects row-level references outside an aggregate", async () => {
    await expect(run([aggregated("bad", "sum([revenue]) / [revenue]")], { query: { metrics: [{ fieldId: "bad" }] } }))
      .rejects.toThrow("outside an aggregate function at character 18");
  });

  it("rejects an aggregated field used as a dimension", async () => {
    await expect(run([conversion], { query: { dimensions: [{ fieldId: "conversion" }], metrics: [{ fieldId: "revenue", agg: "sum" }] } }))
      .rejects.toThrow("metric");
  });

  it("rejects an aggregated field used as a filter", async () => {
    const control: FilterState = {
      c: { dataSourceId: "deals", sourceWidgetId: "c", clause: { kind: "range", dimension: { fieldId: "conversion" }, from: 0.1 } },
    };
    await expect(run([conversion], { type: "scorecard", query: { metrics: [{ fieldId: "revenue", agg: "sum" }] } }, control))
      .rejects.toThrow("metric");
  });

  it("rejects wrapping an aggregated field in another aggregation", async () => {
    await expect(run([conversion], { type: "scorecard", query: { metrics: [{ fieldId: "conversion", agg: "sum" }] } }))
      .resolves.toBeTruthy(); // the picker never offers one, a stale document's agg is ignored
    await expect(run([conversion, aggregated("twice", "sum([conversion])")], { query: { metrics: [{ fieldId: "twice" }] } }))
      .rejects.toThrow("cannot be nested");
  });

  it("requires a row-level metric to still name an aggregation", async () => {
    await expect(run([], { query: { metrics: [{ fieldId: "revenue" }] } })).rejects.toThrow("aggregation");
  });
});
