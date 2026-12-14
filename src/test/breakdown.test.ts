import { describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget, DrillState, FilterState, QuerySpec } from "../document/types";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "sales",
  name: "Sales",
  kind: "csv",
  fileName: "sales.csv",
  fields: [
    { id: "quarter", sourceName: "Quarter", name: "Quarter", type: "text", role: "dimension" },
    { id: "country", sourceName: "Country", name: "Country", type: "text", role: "dimension" },
    { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  ],
};

const rows = [
  { Quarter: "Q1", Region: "EMEA", Revenue: 50 },
  { Quarter: "Q1", Region: "APAC", Revenue: 30 },
  { Quarter: "Q1", Region: "LATAM", Revenue: 10 },
  { Quarter: "Q1", Region: "NA", Revenue: 5 },
  { Quarter: "Q2", Region: "EMEA", Revenue: 20 },
  { Quarter: "Q2", Region: "NA", Revenue: 90 },
  { Quarter: "Q3", Region: "APAC", Revenue: 7 },
  { Quarter: "Q3", Region: "EMEA", Revenue: 3 },
  { Quarter: "Q4", Region: "NA", Revenue: 1 },
];

function bar(query: Partial<QuerySpec> = {}): DataWidget {
  return {
    id: "bar",
    type: "bar",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 8, h: 6 },
    query: {
      dimensions: [{ fieldId: "quarter" }, { fieldId: "region" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [],
      ...query,
    },
    style: {},
  };
}

async function run(widget: DataWidget, filters: FilterState = {}, data: Parameters<typeof runWidgetQuery>[0]["rows"] = rows, drill: DrillState = {}) {
  const report = { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [widget] }] };
  const result = await runWidgetQuery({ report, widgetId: widget.id, interaction: { filters, drill }, rows: data });
  if (!("main" in result)) throw new Error("expected a chart result");
  return result.main;
}

const categories = (main: { rows: unknown[][] }) => [...new Set(main.rows.map((r) => r[0]))];

describe("bar chart breakdown results", () => {
  it("runs totals within each ranked series and Others, and takes shares of every filtered category and series", async () => {
    const query: Partial<QuerySpec> = {
      metrics: [
        { fieldId: "revenue", agg: "sum", showAs: "runningTotal" },
        { fieldId: "revenue", agg: "sum", showAs: "percentOfTotal" },
      ],
      sort: [{ column: "d0", dir: "asc" }],
      limit: 2, breakdownLimit: 1, breakdownOthers: true,
    };
    expect((await run(bar(query))).rows).toEqual([
      ["Q1", "NA", 5, 5 / 216, false],
      ["Q1", null, 90, 90 / 216, true],
      ["Q2", "NA", 95, 90 / 216, false],
      ["Q2", null, 110, 20 / 216, true],
    ]);
    expect((await run(bar({ ...query, breakdownOthers: false }))).rows).toEqual([
      ["Q1", "NA", 5, 5 / 216],
      ["Q2", "NA", 95, 90 / 216],
    ]);
  });

  it("takes a share of a non-additive metric over the sum of its groups, as a table does", async () => {
    const data = [
      { Quarter: "Q1", Region: "NA", Revenue: 100 },
      { Quarter: "Q1", Region: "EMEA", Revenue: 20 },
      { Quarter: "Q2", Region: "NA", Revenue: 10 },
      { Quarter: "Q2", Region: "EMEA", Revenue: 10 },
    ];
    const share = (agg: "avg" | "count_distinct") => run(bar({ metrics: [{ fieldId: "revenue", agg, showAs: "percentOfTotal" }] }), {}, data);
    expect((await share("avg")).rows).toEqual([
      ["Q1", "NA", 100 / 140],
      ["Q1", "EMEA", 20 / 140],
      ["Q2", "NA", 10 / 140],
      ["Q2", "EMEA", 10 / 140],
    ]);
    expect((await share("count_distinct")).rows.map((r) => r[2])).toEqual([0.25, 0.25, 0.25, 0.25]);
  });

  it("splits each category by breakdown value, ordered by category total", async () => {
    const main = await run(bar());
    expect(main.columns.slice(0, 3)).toEqual(["d0", "d1", "m0"]);
    expect(main.rows.map((r) => r.slice(0, 3))).toEqual([
      ["Q2", "NA", 90],
      ["Q2", "EMEA", 20],
      ["Q1", "NA", 5],
      ["Q1", "EMEA", 50],
      ["Q1", "APAC", 30],
      ["Q1", "LATAM", 10],
      ["Q3", "EMEA", 3],
      ["Q3", "APAC", 7],
      ["Q4", "NA", 1],
    ]);
  });

  it("applies the row limit to categories, not to category x breakdown pairs", async () => {
    const main = await run(bar({ limit: 2 }));
    expect(categories(main)).toEqual(["Q2", "Q1"]);
    expect(main.rows).toHaveLength(6); // every region of the two kept categories
  });

  it("sorts categories by the category total of the chosen metric, or by name", async () => {
    const byTotal = await run(bar({ sort: [{ column: "m0", dir: "asc" }], limit: 2 }));
    expect(categories(byTotal)).toEqual(["Q4", "Q3"]);
    const byName = await run(bar({ sort: [{ column: "d0", dir: "desc" }], limit: 2 }));
    expect(categories(byName)).toEqual(["Q4", "Q3"]);
  });

  it("keeps only the top N breakdown values by the first metric", async () => {
    const main = await run(bar({ breakdownLimit: 2 }));
    expect([...new Set(main.rows.map((r) => r[1]))].sort()).toEqual(["EMEA", "NA"]);
    expect(main.columns).not.toContain("other");
  });

  it("shows ten breakdown values by default", async () => {
    const wide = Array.from({ length: 12 }, (_, i) => ({ Quarter: "Q1", Region: `R${i}`, Revenue: 100 - i }));
    const main = await run(bar(), {}, wide);
    expect(main.rows).toHaveLength(10);
  });

  it("folds the remaining breakdown values into an Others bucket that keeps totals whole", async () => {
    const main = await run(bar({ breakdownLimit: 1, breakdownOthers: true }));
    const otherCol = main.columns.indexOf("other");
    expect(otherCol).toBeGreaterThan(-1);
    const q1 = main.rows.filter((r) => r[0] === "Q1").map((r) => [r[1], r[2], r[otherCol]]);
    expect(q1).toEqual([
      ["NA", 5, false],
      [null, 90, true], // EMEA 50 + APAC 30 + LATAM 10
    ]);
    expect(main.rows.reduce((sum, r) => sum + (r[2] as number), 0)).toBe(216);
  });

  it("matches both the category and breakdown value selected on another chart", async () => {
    const main = await run(bar(), {
      "xf:other": {
        dataSourceId: source.id,
        sourceWidgetId: "other",
        clauses: [
          { kind: "in", dimension: { fieldId: "quarter" }, values: ["Q1"] },
          { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] },
        ],
      },
    });
    expect(main.rows).toEqual([["Q1", "EMEA", 50]]);
  });

  it("keeps the breakdown when drilling into a category", async () => {
    const widget = {
      ...bar(),
      drill: { hierarchy: [{ fieldId: "quarter" }, { fieldId: "country" }] },
    };
    const main = await run(widget, {}, [
      { Quarter: "Q1", Country: "France", Region: "EMEA", Revenue: 50 },
      { Quarter: "Q1", Country: "Japan", Region: "APAC", Revenue: 30 },
      { Quarter: "Q2", Country: "France", Region: "EMEA", Revenue: 20 },
    ], { bar: ["Q1"] });
    expect(main.rows).toEqual([["France", "EMEA", 50], ["Japan", "APAC", 30]]);
  });

  it("narrows to the clicked category when another widget cross-filters it", async () => {
    const main = await run(bar(), {
      "xf:other": { dataSourceId: source.id, sourceWidgetId: "other", clause: { kind: "in", dimension: { fieldId: "quarter" }, values: ["Q1"] } },
    });
    expect(categories(main)).toEqual(["Q1"]);
  });
});

describe("line chart breakdown results", () => {
  const dated: DataSource = {
    ...source,
    fields: [...source.fields, { id: "ordered", sourceName: "Ordered", name: "Order date", type: "date", role: "dimension" }],
  };
  const datedRows = [
    { Quarter: "Q1", Region: "EMEA", Revenue: 50, Ordered: "2024-02-03" },
    { Quarter: "Q1", Region: "NA", Revenue: 5, Ordered: "2024-01-09" },
    { Quarter: "Q2", Region: "EMEA", Revenue: 20, Ordered: "2024-02-20" },
    { Quarter: "Q2", Region: "NA", Revenue: 90, Ordered: "2024-03-05" },
    { Quarter: "Q2", Region: "APAC", Revenue: 7, Ordered: "2024-03-06" },
  ];
  const line = (query: Partial<QuerySpec> = {}): DataWidget => ({
    ...bar({ dimensions: [{ fieldId: "ordered", granularity: "month" }, { fieldId: "region" }], ...query }),
    id: "line",
    type: "line",
  });
  async function runLine(widget: DataWidget) {
    const report = { ...createEmptyReport(), dataSources: [dated], pages: [{ ...createPage(), widgets: [widget] }] };
    const result = await runWidgetQuery({ report, widgetId: widget.id, interaction: { filters: {}, drill: {} }, rows: datedRows });
    if (!("main" in result)) throw new Error("expected a chart result");
    return result.main;
  }

  it("splits each month by breakdown value, in date order", async () => {
    const main = await runLine(line());
    expect(main.columns.slice(0, 3)).toEqual(["d0", "d1", "m0"]);
    expect(main.rows.map((r) => [String(r[0]).slice(0, 7), r[1], r[2]])).toEqual([
      ["2024-01", "NA", 5],
      ["2024-02", "EMEA", 70],
      ["2024-03", "NA", 90],
      ["2024-03", "APAC", 7],
    ]);
  });

  it("returns every metric for each month and breakdown value", async () => {
    const main = await runLine(line({ metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "revenue", agg: "max" }] }));
    expect(main.columns.slice(0, 4)).toEqual(["d0", "d1", "m0", "m1"]);
    const mar = main.rows.filter((r) => String(r[0]).startsWith("2024-03"));
    expect(mar.map((r) => [r[1], r[2], r[3]])).toEqual([["NA", 90, 90], ["APAC", 7, 7]]);
  });

  it("applies Top N and Others to the line breakdown values", async () => {
    const main = await runLine(line({ breakdownLimit: 1, breakdownOthers: true }));
    const otherCol = main.columns.indexOf("other");
    expect(main.rows.filter((r) => r[otherCol] === true).map((r) => [String(r[0]).slice(0, 7), r[2]])).toEqual([
      ["2024-02", 70],
      ["2024-03", 7],
    ]);
  });
});
