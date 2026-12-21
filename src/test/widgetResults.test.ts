import { describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import { parseReport, serializeReport } from "../document/serialize";
import type { DataSource, DataWidget } from "../document/types";
import { defaultSpecFor } from "../widgets/defaults";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "sales",
  name: "Sales",
  kind: "csv",
  fileName: "sales.csv",
  fields: [
    { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
    { id: "city", sourceName: "City", name: "City", type: "text", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  ],
};

const chart: DataWidget = {
  id: "sales-chart",
  type: "bar",
  dataSourceId: source.id,
  layout: { x: 0, y: 0, w: 4, h: 3 },
  ...defaultSpecFor("bar", source.fields),
};

function reportWith(...widgets: DataWidget[]) {
  return {
    ...createEmptyReport(),
    dataSources: [source],
    pages: [{ ...createPage(), widgets }],
  };
}

it("shows the default bar chart's top ten regions by total revenue", async () => {
  const result = await runWidgetQuery({
    report: reportWith(chart),
    widgetId: chart.id,
    interaction: { filters: {}, drill: {} },
    rows: [
      ...Array.from({ length: 11 }, (_, i) => ({ Region: `Region ${i + 1}`, Revenue: i + 1 })),
      { Region: "Region 2", Revenue: "$18.00" },
    ],
  });

  expect("main" in result && result.main.rows).toEqual([
    ["Region 2", 20],
    ["Region 11", 11],
    ["Region 10", 10],
    ["Region 9", 9],
    ["Region 8", 8],
    ["Region 7", 7],
    ["Region 6", 6],
    ["Region 5", 5],
    ["Region 4", 4],
    ["Region 3", 3],
  ]);
});

const dropdown: DataWidget = {
  id: "region-control",
  type: "dropdown",
  dataSourceId: source.id,
  layout: { x: 0, y: 3, w: 4, h: 1 },
  query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
  style: {},
};

const sales = [
  { Region: "North", City: "York", Revenue: 30 },
  { Region: "North", City: "Leeds", Revenue: 15 },
  { Region: "South", City: "York", Revenue: 80 },
];

it("narrows the chart to the region selected in a dropdown", async () => {
  const result = await runWidgetQuery({
    report: reportWith(chart, dropdown),
    widgetId: chart.id,
    interaction: {
      filters: {
        [dropdown.id]: {
          dataSourceId: source.id,
          sourceWidgetId: dropdown.id,
          clause: { kind: "in", dimension: { fieldId: "region" }, values: ["North"] },
        },
      },
      drill: {},
    },
    rows: sales,
  });

  expect("main" in result && result.main.rows).toEqual([["North", 45]]);
});

it("shows cities within the region drilled into", async () => {
  const drilledChart = {
    ...chart,
    drill: { hierarchy: [{ fieldId: "region" }, { fieldId: "city" }] },
  };
  const result = await runWidgetQuery({
    report: reportWith(drilledChart),
    widgetId: drilledChart.id,
    interaction: { filters: {}, drill: { [drilledChart.id]: ["North"] } },
    rows: sales,
  });

  expect("main" in result && result.main.rows).toEqual([["York", 30], ["Leeds", 15]]);
});

it("shows a dropdown's distinct choices with row counts", async () => {
  const result = await runWidgetQuery({
    report: reportWith(chart, dropdown),
    widgetId: dropdown.id,
    interaction: { filters: {}, drill: {} },
    rows: sales,
  });

  expect("options" in result && result.options.rows).toEqual([["North", 2], ["South", 1]]);
});

it.each([
  { type: "dropdown", expected: [["North", 1]] },
  { type: "multiselect", expected: [["North", 1]] },
  { type: "fixedlist", expected: [["North", 1]] },
  { type: "fixedlist", cascadeOptions: false, expected: [["North", 2], ["South", 1]] },
  { type: "dropdown", cascadeOptions: false, expected: [["North", 2], ["South", 1]] },
] satisfies { type: DataWidget["type"]; cascadeOptions?: boolean; expected: unknown[][] }[])(
  "lists $type choices with cascadeOptions=$cascadeOptions",
  async ({ expected, ...settings }) => {
    const control = { ...dropdown, ...settings };
    const result = await runWidgetQuery({
      report: reportWith(chart, control),
      widgetId: control.id,
      interaction: {
        filters: {
          [control.id]: {
            sourceWidgetId: control.id,
            dataSourceId: source.id,
            clause: { kind: "in", dimension: { fieldId: "region" }, values: ["South"] },
          },
          ["xf:" + chart.id]: {
            sourceWidgetId: chart.id,
            dataSourceId: source.id,
            clause: { kind: "in", dimension: { fieldId: "city" }, values: ["Leeds"] },
          },
          other: {
            sourceWidgetId: "other",
            dataSourceId: "other-source",
            clause: { kind: "in", dimension: { fieldId: "region" }, values: ["South"] },
          },
        },
        drill: {},
      },
      rows: sales,
    });

    expect("options" in result && result.options.rows).toEqual(expected);
  },
);

const tableWidget: DataWidget = {
  id: "sales-table",
  type: "table",
  dataSourceId: source.id,
  layout: { x: 0, y: 0, w: 12, h: 6 },
  query: {
    dimensions: [{ fieldId: "region" }, { fieldId: "city" }],
    metrics: [{ fieldId: "revenue", agg: "sum" }],
    filters: [],
    sort: [{ column: "m0", dir: "desc" }],
    limit: 3,
  },
  style: {},
};

const manyCitySales = [
  { Region: "West", City: "Reno", Revenue: 900 },
  { Region: "West", City: "LA", Revenue: 800 },
  { Region: "South", City: "Miami", Revenue: 700 },
  { Region: "North", City: "York", Revenue: 600 },
  { Region: "North", City: "Leeds", Revenue: 500 },
  { Region: "Beta", City: "Lyon", Revenue: 20 },
  { Region: "Alpha", City: "Aarhus", Revenue: 10 },
  { Region: "Alpha", City: "Athens", Revenue: 50 },
];

it("sorts a table in the query with a saved multi-column sort beyond the row limit", async () => {
  const savedMulti: DataWidget = {
    ...tableWidget,
    query: {
      ...tableWidget.query,
      sort: [
        { column: "d0", dir: "asc" },
        { column: "m0", dir: "asc" },
      ],
    },
  };
  const result = await runWidgetQuery({
    report: reportWith(savedMulti),
    widgetId: savedMulti.id,
    interaction: { filters: {}, drill: {} },
    rows: manyCitySales,
  });

  expect("main" in result && result.main.rows).toEqual([
    ["Alpha", "Aarhus", 10],
    ["Alpha", "Athens", 50],
    ["Beta", "Lyon", 20],
  ]);
});

it("applies a view-mode multi-column table sort across all rows beyond the row limit", async () => {
  const result = await runWidgetQuery({
    report: reportWith(tableWidget),
    widgetId: tableWidget.id,
    interaction: {
      filters: {},
      drill: {},
      tableSort: {
        [tableWidget.id]: [
          { column: "d0", dir: "asc" },
          { column: "m0", dir: "desc" },
        ],
      },
    },
    rows: manyCitySales,
  });

  expect("main" in result && result.main.rows).toEqual([
    ["Alpha", "Athens", 50],
    ["Alpha", "Aarhus", 10],
    ["Beta", "Lyon", 20],
  ]);
});

it("clears a saved table sort when view-mode tableSort is explicitly empty", async () => {
  const savedAsc: DataWidget = {
    ...tableWidget,
    query: { ...tableWidget.query, sort: [{ column: "d0", dir: "asc" }] },
  };
  const result = await runWidgetQuery({
    report: reportWith(savedAsc),
    widgetId: savedAsc.id,
    interaction: { filters: {}, drill: {}, tableSort: { [savedAsc.id]: [] } },
    rows: manyCitySales,
  });

  expect("main" in result && result.main.rows).toEqual([
    ["West", "Reno", 900],
    ["West", "LA", 800],
    ["South", "Miami", 700],
  ]);
});

const datedSource: DataSource = {
  ...source,
  fields: [
    ...source.fields,
    { id: "ordered", sourceName: "Ordered", name: "Order date", type: "date", role: "dimension" },
    { id: "shipped", sourceName: "Shipped", name: "Ship date", type: "date", role: "dimension" },
  ],
};
const datedRows = [
  { Region: "North", Revenue: 30, Ordered: "2024-01-07", Shipped: "2024-02-10" },
  { Region: "North", Revenue: 15, Ordered: "2024-02-01", Shipped: "2024-02-26" },
  { Region: "South", Revenue: 80, Ordered: "2024-01-01", Shipped: "2024-03-01" },
];

it("limits a chart to its saved fixed dates using the first date field by default", async () => {
  const widget: DataWidget = { ...chart, dateRange: { kind: "fixed", from: "2024-01-01", to: "2024-01-07" } };
  const result = await runWidgetQuery({
    report: { ...reportWith(widget), dataSources: [datedSource] },
    widgetId: widget.id,
    interaction: { filters: {}, drill: {} },
    rows: datedRows,
  });
  expect("main" in result && result.main.rows).toEqual([["South", 80], ["North", 30]]);
});

it("counts a relative range back from today on its chosen date range dimension", async () => {
  const widget: DataWidget = { ...chart, dateRangeDimension: "shipped", dateRange: { kind: "relative", preset: "last7" } };
  const result = await runWidgetQuery({
    report: { ...reportWith(widget), dataSources: [datedSource] },
    widgetId: widget.id,
    interaction: { filters: {}, drill: {}, today: "2024-03-01" },
    rows: datedRows,
  });
  expect("main" in result && result.main.rows).toEqual([["South", 80], ["North", 15]]);
});

it("uses an active date range control on the chart's date range dimension in place of the widget range", async () => {
  const widget: DataWidget = { ...chart, dateRangeDimension: "ordered", dateRange: { kind: "relative", preset: "last7" } };
  const control: DataWidget = {
    ...dropdown,
    type: "daterange",
    query: { ...dropdown.query, dimensions: [{ fieldId: "ordered" }] },
  };
  const result = await runWidgetQuery({
    report: { ...reportWith(widget, control), dataSources: [datedSource] },
    widgetId: widget.id,
    interaction: {
      filters: {
        [control.id]: {
          dataSourceId: datedSource.id,
          sourceWidgetId: control.id,
          clause: { kind: "range", dimension: { fieldId: "ordered" }, from: "2024-01-07", to: "2024-01-07" },
        },
      },
      drill: {},
    },
    rows: datedRows,
  });
  expect("main" in result && result.main.rows).toEqual([["North", 30]]);
});

it("counts back from today even when the source contains later dates", async () => {
  const widget: DataWidget = { ...chart, dateRange: { kind: "relative", preset: "last7" } };
  const result = await runWidgetQuery({
    report: { ...reportWith(widget), dataSources: [datedSource] },
    widgetId: widget.id,
    interaction: { filters: {}, drill: {}, today: "2024-01-09" },
    rows: datedRows,
  });
  expect("main" in result && result.main.rows).toEqual([["North", 30]]);
});

describe("relative control defaults", () => {
  const rangeControl: DataWidget = {
    ...dropdown,
    id: "range-control",
    type: "daterange",
    dataSourceId: datedSource.id,
    query: { ...dropdown.query, dimensions: [{ fieldId: "ordered" }] },
  };
  const open = (control: DataWidget, today?: string) =>
    runWidgetQuery({
      report: { ...reportWith({ ...chart, dataSourceId: datedSource.id }, control), dataSources: [datedSource] },
      widgetId: chart.id,
      interaction: { filters: {}, drill: {}, today, opened: true },
      rows: datedRows,
    });

  it("opens on a relative default counted from today", async () => {
    const result = await open({ ...rangeControl, defaultDateRange: { kind: "relative", preset: "last7" } }, "2024-01-09");
    expect("main" in result && result.main.rows).toEqual([["North", 30]]);
  });

  it("filters to the preset's dates even when the data has none there (it never moves to where the data is)", async () => {
    const result = await open({ ...rangeControl, defaultDateRange: { kind: "relative", preset: "thisMonth" } }, "2026-11-25");
    expect("main" in result && result.main.rows).toEqual([]);
  });

  it("keeps opening older reports on their saved fixed default", async () => {
    const result = await open({
      ...rangeControl,
      defaultFilter: { kind: "range", dimension: { fieldId: "ordered" }, from: "2024-01-01", to: "2024-01-07" },
    });
    expect("main" in result && result.main.rows).toEqual([["South", 80], ["North", 30]]);
  });
});

it("groups relabelled regions and sums calculated revenue after export and import", async () => {
  const calculatedChart: DataWidget = {
    ...chart,
    query: {
      ...chart.query,
      dimensions: [{ fieldId: "market" }],
      metrics: [{ fieldId: "adjusted", agg: "sum" }],
    },
  };
  const report = reportWith(calculatedChart);
  report.dataSources = [{
    ...source,
    fields: [
      ...source.fields.map((field) => field.id === "region" ? { ...field, name: "Sales region" } : field),
      { id: "market", name: "Market", sourceName: "", type: "text", role: "dimension", formula: 'case([region] = "EMEA", "Europe", [region])' },
      { id: "adjusted", name: "Adjusted revenue", sourceName: "", type: "number", role: "metric", formula: "CASE WHEN [revenue] >= 0 THEN IF(true, [revenue] * 2 / (3 - 1), null) ELSE [revenue] / 0 END" },
    ],
  }];
  const serialized = serializeReport(report);
  const imported = parseReport(serialized);
  if (!imported.ok) throw new Error(imported.error);
  expect(serializeReport(imported.report)).toBe(serialized);

  const result = await runWidgetQuery({
    report: imported.report,
    widgetId: chart.id,
    interaction: { filters: {}, drill: {} },
    rows: [
      { Region: "EMEA", Revenue: 30 },
      { Region: "EMEA", Revenue: 15 },
      { Region: "APAC", Revenue: -1 },
    ],
  });
  expect("main" in result && result.main.rows).toEqual([["Europe", 45], ["APAC", null]]);
});

it("groups rows using logical precedence and membership in a calculated field", async () => {
  const formula = `CASE WHEN NOT [region] IN ("South", "West") AND [revenue] > 20
    OR [city] NOT IN ("Leeds", "York") THEN "Selected" ELSE "Other" END`;
  const result = await queryFormula(formula, "text");
  expect(result).toEqual([["Other", 95], ["Selected", 30]]);
});

async function queryFormula(formula: string, type: "text" | "number" | "boolean") {
  const report = reportWith({
    ...chart,
    query: {
      ...chart.query,
      dimensions: [{ fieldId: "calculated" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
    },
  });
  report.dataSources = [{
    ...source,
    fields: [...source.fields, { id: "calculated", name: "Calculated", sourceName: "", type, role: "dimension", formula }],
  }];
  const result = await runWidgetQuery({
    report,
    widgetId: chart.id,
    interaction: { filters: {}, drill: {} },
    rows: sales,
  });
  return "main" in result && result.main.rows;
}

it("recovers from empty values and zero denominators in a calculated metric", async () => {
  const formula = `if(isNull(nullIf([region], "South")) OR isEmpty(""),
    coalesce(safeDivide([revenue], 0), round(abs(-1.26), 1)), 0)`;
  expect(await queryFormula(formula, "number")).toEqual([[1.3, 125]]);
  expect(await queryFormula("power(0, -1)", "number")).toEqual([[null, 125]]);
});

it("normalizes and extracts text from an ENUM field in a calculated dimension", async () => {
  const formula = `if(contains(lower([city]), "or") AND startsWith([city], "Y") AND endsWith([city], "k")
    AND regexMatch([city], "^Y"), concat(upper(left([city], 1)), regexExtract([city], "Y(.*)", 1)),
    replace(trim(" Leed_ "), "_", right(substring([city], 2, length([city]) - 1), 1)))`;
  expect(await queryFormula(formula, "text")).toEqual([["York", 110], ["Leeds", 15]]);
});

it("calculates calendar parts and date arithmetic after casting imported text", async () => {
  const start = 'date("2024-02-29")';
  const end = `dateAdd(${start}, number("1"), "month")`;
  const formula = `if(year(${start}) = 2024 AND quarter(${start}) = 1 AND month(${end}) = 3
    AND week(${start}) = 9 AND dayOfWeek(${start}) = 4 AND NOT isNull(today()) AND NOT isNull(now()),
    DateDiff(dateTrunc(${start}, "month"), ${end}, "day") + day(${start}), -1)`;
  expect(await queryFormula(formula, "number")).toEqual([[86, 125]]);
});

it("calculates a bounded numeric result from mathematical functions", async () => {
  const formula = `least(40, greatest(0, ceil(sqrt(power([revenue], 2))) +
    floor(ln(1)) + log10(100) + number(text(1))))`;
  expect(await queryFormula(formula, "number")).toEqual([[40, 80], [33, 30], [18, 15]]);
});

it("treats nonfinite powers as empty inside a formula", async () => {
  const formula = "if(isNull(power(-[revenue], 0.5)) AND isNull(power(0, -1)), 1, 0)";
  expect(await queryFormula(formula, "number")).toEqual([[1, 125]]);
});

it("reports the formula position when a calculated field has an incompatible function argument", async () => {
  await expect(queryFormula("1 + ROUND([region])", "number")).rejects.toThrow("Expected number, found text at character 11");
});

describe("scorecard period comparison", () => {
  const scorecard: DataWidget = {
    id: "revenue-card",
    type: "scorecard",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 6, h: 4 },
    query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
    style: {},
    comparison: "previousPeriod",
  };
  const orders = [
    { Region: "North", Revenue: 10, Ordered: "2024-01-10" },
    { Region: "North", Revenue: 20, Ordered: "2024-02-03" },
    { Region: "South", Revenue: 5, Ordered: "2024-02-12" },
    { Region: "North", Revenue: 40, Ordered: "2024-03-02" },
    { Region: "South", Revenue: 100, Ordered: "2024-03-20" },
    { Region: "North", Revenue: 7, Ordered: "2023-03-05" },
  ];
  const run = (widget: DataWidget, interaction: Partial<Parameters<typeof runWidgetQuery>[0]["interaction"]> = {}, extra: DataWidget[] = []) =>
    runWidgetQuery({
      report: { ...reportWith(widget, ...extra), dataSources: [datedSource] },
      widgetId: widget.id,
      interaction: { filters: {}, drill: {}, ...interaction },
      rows: orders,
    });
  const mainAndComparison = (result: Awaited<ReturnType<typeof run>>) => {
    if (!("main" in result)) throw new Error("expected a chart result");
    return { current: result.main.rows, previous: result.comparison?.rows };
  };
  const forRange = (from: string, to: string, extra: Partial<DataWidget> = {}): DataWidget => ({
    ...scorecard,
    dateRange: { kind: "fixed", from, to },
    ...extra,
  });

  it("compares a month-to-date range with the same stretch of the previous month", async () => {
    const result = await run(forRange("2024-03-01", "2024-03-15"));
    expect(mainAndComparison(result)).toEqual({ current: [[40]], previous: [[25]] });
  });

  it("compares a whole month with the whole previous month", async () => {
    const result = await run(forRange("2024-03-01", "2024-03-31"));
    expect(mainAndComparison(result)).toEqual({ current: [[140]], previous: [[25]] });
  });

  it("compares a custom range with the same number of days just before it", async () => {
    const result = await run(forRange("2024-02-10", "2024-03-05"));
    expect(mainAndComparison(result)).toEqual({ current: [[45]], previous: [[20]] });
  });

  it("compares with the same dates a year earlier", async () => {
    const result = await run(forRange("2024-03-01", "2024-03-15", { comparison: "previousYear" }));
    expect(mainAndComparison(result)).toEqual({ current: [[40]], previous: [[7]] });
  });

  it("compares a relative range with the days before it", async () => {
    const result = await run({ ...scorecard, dateRange: { kind: "relative", preset: "last30" } }, { today: "2024-03-20" });
    expect(mainAndComparison(result)).toEqual({ current: [[140]], previous: [[25]] });
  });

  it("uses an empty previous period as a null value rather than dropping the comparison", async () => {
    const result = await run(forRange("2024-01-01", "2024-01-31"));
    expect(mainAndComparison(result)).toEqual({ current: [[10]], previous: [[null]] });
  });

  it("shows no comparison when it is off", async () => {
    const result = await run({ ...forRange("2024-03-01", "2024-03-15"), comparison: undefined });
    expect(mainAndComparison(result)).toEqual({ current: [[40]], previous: undefined });
  });

  it("takes the period from an active date range control instead of the widget range", async () => {
    const control: DataWidget = { ...dropdown, id: "date-control", type: "daterange", query: { ...dropdown.query, dimensions: [{ fieldId: "ordered" }] } };
    const result = await run(forRange("2024-01-01", "2024-01-31"), {
      filters: {
        [control.id]: {
          dataSourceId: source.id,
          sourceWidgetId: control.id,
          clause: { kind: "range", dimension: { fieldId: "ordered" }, from: "2024-03-01", to: "2024-03-15" },
        },
      },
    }, [control]);
    expect(mainAndComparison(result)).toEqual({ current: [[40]], previous: [[25]] });
  });

  it("applies other filters to both periods", async () => {
    const result = await run(forRange("2024-03-01", "2024-03-31"), {
      filters: {
        "region-control": {
          dataSourceId: source.id,
          sourceWidgetId: "region-control",
          clause: { kind: "in", dimension: { fieldId: "region" }, values: ["North"] },
        },
      },
    }, [dropdown]);
    expect(mainAndComparison(result)).toEqual({ current: [[40]], previous: [[20]] });
  });

  it("reports why comparison is unavailable when there is no current period", async () => {
    const result = await run({ ...scorecard });
    expect(mainAndComparison(result)).toEqual({ current: [[182]], previous: undefined });
    expect("main" in result && result.comparisonStatus).toMatchObject({ state: "suppressed", reason: "no-current-period" });
  });

  it("reports why comparison is unavailable when the period has no end", async () => {
    const result = await run(forRange("2024-03-01", "2024-03-31"), {
      filters: {
        "date-control": {
          dataSourceId: source.id,
          sourceWidgetId: "date-control",
          clause: { kind: "range", dimension: { fieldId: "ordered" }, from: "2024-03-01" },
        },
      },
    });
    expect("main" in result && result.comparisonStatus).toMatchObject({ state: "suppressed", reason: "open-period" });
  });

  const crossFilter = (granularity: "year" | "quarter" | "month" | "week" | "day" | undefined, ...values: (string | number | null)[]) => ({
    "xf:other-chart": {
      dataSourceId: source.id,
      sourceWidgetId: "other-chart",
      clause: { kind: "in" as const, dimension: { fieldId: "ordered", ...(granularity && { granularity }) }, values },
    },
  });

  it("compares a year the chart is drilled into with the year before", async () => {
    const result = await run(forRange("2024-01-01", "2024-12-31", { comparison: "previousYear" }), {
      filters: crossFilter("year", "2024-01-01"),
    });
    expect(mainAndComparison(result)).toEqual({ current: [[175]], previous: [[7]] });
    expect("main" in result && result.comparisonStatus).toMatchObject({ state: "on" });
  });

  it("shifts a month cross-filter by the previous period", async () => {
    const result = await run(forRange("2024-03-01", "2024-03-31"), { filters: crossFilter("month", "2024-03-01") });
    expect(mainAndComparison(result)).toEqual({ current: [[140]], previous: [[25]] });
  });

  it("shifts every value of a cross-filter and a quarter by whole months", async () => {
    const result = await run(forRange("2024-01-01", "2024-06-30"), { filters: crossFilter("quarter", "2024-01-01", "2024-04-01") });
    expect(mainAndComparison(result)).toEqual({ current: [[175]], previous: [[7]] });
  });

  it("shifts a day cross-filter by the number of days in a custom range", async () => {
    // 2024-02-10..2024-03-05 is 25 days; 2024-02-28 shifts 25 days back to 2024-02-03 (Revenue 20).
    const rows = [...orders, { Region: "North", Revenue: 11, Ordered: "2024-02-28" }];
    const result = await runWidgetQuery({
      report: { ...reportWith(forRange("2024-02-10", "2024-03-05")), dataSources: [datedSource] },
      widgetId: scorecard.id,
      interaction: { filters: crossFilter("day", "2024-02-28"), drill: {} },
      rows,
    });
    expect(mainAndComparison(result)).toEqual({ current: [[11]], previous: [[20]] });
  });

  it("shifts a cross-filter on the raw date value", async () => {
    const rows = [...orders, { Region: "South", Revenue: 13, Ordered: "2024-03-05" }];
    const runRaw = (values: string[]) =>
      runWidgetQuery({
        report: { ...reportWith(forRange("2024-03-01", "2024-03-31", { comparison: "previousYear" })), dataSources: [datedSource] },
        widgetId: scorecard.id,
        interaction: { filters: crossFilter(undefined, ...values), drill: {} },
        rows,
      });
    expect(mainAndComparison(await runRaw(["2024-03-05"]))).toEqual({ current: [[13]], previous: [[7]] });
    expect(mainAndComparison(await runRaw(["2024-03-02", "2024-03-05"]))).toEqual({ current: [[53]], previous: [[7]] });
  });

  it("finds the prior year's matching bucket", async () => {
    const result = await run(forRange("2024-03-01", "2024-03-31", { comparison: "previousYear" }), { filters: crossFilter("month", "2024-03-01") });
    expect(mainAndComparison(result)).toEqual({ current: [[140]], previous: [[7]] });
  });

  it("hides the comparison when a month cross-filter cannot move by a number of days", async () => {
    const result = await run(forRange("2024-02-10", "2024-03-05"), { filters: crossFilter("month", "2024-03-01") });
    expect(mainAndComparison(result)).toEqual({ current: [[40]], previous: undefined });
    expect("main" in result && result.comparisonStatus).toMatchObject({ state: "suppressed", reason: "unshiftable-filter" });
  });


  it("leaves filters on other date fields alone", async () => {
    const result = await run(forRange("2024-03-01", "2024-03-31"), {
      filters: {
        "xf:other-chart": {
          dataSourceId: source.id,
          sourceWidgetId: "other-chart",
          clause: { kind: "range", dimension: { fieldId: "shipped" }, from: "2000-01-01" },
        },
      },
    });
    expect("main" in result && result.comparisonStatus).toMatchObject({ state: "on" });
  });
});

describe("scorecard sparkline", () => {
  const scorecard: DataWidget = {
    id: "spark-card",
    type: "scorecard",
    dataSourceId: datedSource.id,
    layout: { x: 0, y: 0, w: 6, h: 4 },
    query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
    style: { showSparkline: true },
  };
  const rows = [
    { Region: "North", Revenue: 5, Ordered: "2023-03-04", Shipped: "2023-03-06" },
    { Region: "North", Revenue: 10, Ordered: "2024-01-03", Shipped: "2024-01-05" },
    { Region: "North", Revenue: 20, Ordered: "2024-02-05", Shipped: "2024-02-07" },
    { Region: "South", Revenue: 8, Ordered: "2024-02-05", Shipped: "2024-02-08" },
    { Region: "North", Revenue: 12, Ordered: "2024-02-19", Shipped: "2024-02-20" },
    { Region: "North", Revenue: 30, Ordered: "2024-03-03", Shipped: "2024-03-04" },
    { Region: "South", Revenue: 15, Ordered: "2024-03-03", Shipped: "2024-03-05" },
    { Region: "North", Revenue: 25, Ordered: "2024-03-10", Shipped: "2024-03-11" },
    { Region: "South", Revenue: 40, Ordered: "2024-09-15", Shipped: "2024-09-16" },
  ];
  const run = (widget: DataWidget, interaction: Partial<Parameters<typeof runWidgetQuery>[0]["interaction"]> = {}, extra: DataWidget[] = []) =>
    runWidgetQuery({
      report: { ...reportWith(widget, ...extra), dataSources: [datedSource] },
      widgetId: widget.id,
      interaction: { filters: {}, drill: {}, ...interaction },
      rows,
    });

  it("is off by default", async () => {
    const result = await run({ ...scorecard, style: {}, dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" } });
    if (!("main" in result)) throw new Error("expected a chart result");
    expect(result.sparkline).toBeUndefined();
    expect(result.sparklineComparison).toBeUndefined();
  });

  it("buckets by day for spans up to 31 days", async () => {
    const result = await run({ ...scorecard, dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" } });
    if (!("main" in result)) throw new Error("expected a chart result");
    expect(result.sparklineMeta).toEqual({
      granularity: "day",
      current: { from: "2024-03-01", to: "2024-03-31" },
    });
    expect(result.sparkline?.rows).toEqual([
      ["2024-03-03", 45],
      ["2024-03-10", 25],
    ]);
    expect(result.sparklineComparison).toBeUndefined();
  });

  it("buckets by week (Monday start) for spans from 32 to 180 days", async () => {
    const result = await run({ ...scorecard, dateRange: { kind: "fixed", from: "2024-01-01", to: "2024-03-31" } });
    if (!("main" in result)) throw new Error("expected a chart result");
    expect(result.sparklineMeta?.granularity).toBe("week");
    expect(result.sparkline?.rows).toEqual([
      ["2024-01-01", 10],
      ["2024-02-05", 28],
      ["2024-02-19", 12],
      ["2024-02-26", 45],
      ["2024-03-04", 25],
    ]);
  });

  it("buckets by month for spans over 180 days", async () => {
    const result = await run({ ...scorecard, dateRange: { kind: "fixed", from: "2024-01-01", to: "2024-12-31" } });
    if (!("main" in result)) throw new Error("expected a chart result");
    expect(result.sparklineMeta?.granularity).toBe("month");
    expect(result.sparkline?.rows).toEqual([
      ["2024-01-01", 10],
      ["2024-02-01", 40],
      ["2024-03-01", 70],
      ["2024-09-01", 40],
    ]);
  });

  it("returns the comparison period sparkline at the same granularity and applies active filters to both", async () => {
    const result = await run(
      { ...scorecard, comparison: "previousPeriod", dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" } },
      {
        filters: {
          "region-control": {
            dataSourceId: datedSource.id,
            sourceWidgetId: "region-control",
            clause: { kind: "in", dimension: { fieldId: "region" }, values: ["North"] },
          },
        },
      },
      [dropdown],
    );
    if (!("main" in result)) throw new Error("expected a chart result");
    expect(result.sparklineMeta).toEqual({
      granularity: "day",
      current: { from: "2024-03-01", to: "2024-03-31" },
      previous: { from: "2024-02-01", to: "2024-02-29" },
    });
    expect(result.sparkline?.rows).toEqual([
      ["2024-03-03", 30],
      ["2024-03-10", 25],
    ]);
    expect(result.sparklineComparison?.rows).toEqual([
      ["2024-02-05", 20],
      ["2024-02-19", 12],
    ]);
  });

  it("supports previous-year comparison sparkline overlay", async () => {
    const result = await run({
      ...scorecard,
      comparison: "previousYear",
      dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" },
    });
    if (!("main" in result)) throw new Error("expected a chart result");
    expect(result.sparklineComparison?.rows).toEqual([["2023-03-04", 5]]);
  });

  it("uses an active date range control's range and date field for the sparkline", async () => {
    const control: DataWidget = {
      ...dropdown,
      id: "ship-control",
      type: "daterange",
      query: { ...dropdown.query, dimensions: [{ fieldId: "shipped" }] },
    };
    const result = await run(
      { ...scorecard, dateRangeDimension: "shipped", dateRange: { kind: "fixed", from: "2024-01-01", to: "2024-12-31" } },
      {
        filters: {
          [control.id]: {
            dataSourceId: datedSource.id,
            sourceWidgetId: control.id,
            clause: { kind: "range", dimension: { fieldId: "shipped" }, from: "2024-03-01", to: "2024-03-15" },
          },
        },
      },
      [control],
    );
    if (!("main" in result)) throw new Error("expected a chart result");
    expect(result.sparklineMeta?.granularity).toBe("day");
    expect(result.sparkline?.rows).toEqual([
      ["2024-03-04", 30],
      ["2024-03-05", 15],
      ["2024-03-11", 25],
    ]);
  });

  it("buckets an all-time scorecard using the data's date bounds and omits comparison sparkline when suppressed", async () => {
    const result = await run({ ...scorecard, comparison: "previousPeriod" });
    if (!("main" in result)) throw new Error("expected a chart result");
    expect(result.sparklineMeta).toEqual({
      granularity: "month",
      current: { from: "2023-03-04", to: "2024-09-15" },
    });
    expect(result.sparkline?.rows).toEqual([
      ["2023-03-01", 5],
      ["2024-01-01", 10],
      ["2024-02-01", 40],
      ["2024-03-01", 70],
      ["2024-09-01", 40],
    ]);
    expect(result.sparklineComparison).toBeUndefined();
    expect(result.comparisonStatus).toMatchObject({ state: "suppressed", reason: "no-current-period" });
  });

  it("omits sparkline when the data source has no date field or on non-scorecard charts", async () => {
    const dateless = await runWidgetQuery({
      report: reportWith({ ...scorecard, dataSourceId: source.id }),
      widgetId: scorecard.id,
      interaction: { filters: {}, drill: {} },
      rows: sales,
    });
    if (!("main" in dateless)) throw new Error("expected a chart result");
    expect(dateless.sparkline).toBeUndefined();

    const barWithFlag = await run({ ...chart, dataSourceId: datedSource.id, style: { showSparkline: true } });
    if (!("main" in barWithFlag)) throw new Error("expected a chart result");
    expect(barWithFlag.sparkline).toBeUndefined();
  });
});

describe("saved filters", () => {
  const rows = [
    { Region: "North", City: "York", Revenue: 30, Ordered: "2024-03-05" },
    { Region: "North", City: "Leeds", Revenue: 15, Ordered: "2024-02-05" },
    { Region: "South", City: "Bristol", Revenue: 80, Ordered: "2024-03-10" },
    { Region: "East", City: "Norwich", Revenue: 40, Ordered: "2024-02-12" },
    { Region: null, City: "Unknown", Revenue: 25, Ordered: "2024-03-15" },
  ];

  const otherSource: DataSource = {
    id: "other_ds",
    name: "Other",
    kind: "csv",
    fileName: "other.csv",
    fields: [{ id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" }],
  };

  it("keeps blank rows when an exclude filter excludes a region, with exact row counts and sums", async () => {
    const scorecard: DataWidget = {
      id: "count-card",
      type: "scorecard",
      dataSourceId: datedSource.id,
      layout: { x: 0, y: 0, w: 6, h: 4 },
      query: {
        dimensions: [],
        metrics: [
          { fieldId: "*", agg: "count" },
          { fieldId: "revenue", agg: "sum" },
        ],
        filters: [],
        sort: [],
      },
      style: {},
      filterIds: ["flt_no_north"],
    };

    const report = {
      ...reportWith(scorecard),
      dataSources: [datedSource],
      filters: [
        {
          id: "flt_no_north",
          name: "Exclude North",
          dataSourceId: datedSource.id,
          mode: "exclude" as const,
          match: "all" as const,
          conditions: [{ fieldId: "region", op: "equals" as const, values: ["North"] }],
        },
      ],
    };

    const result = await runWidgetQuery({
      report,
      widgetId: scorecard.id,
      interaction: { filters: {}, drill: {} },
      rows,
    });
    expect("main" in result && result.main.rows).toEqual([[3, 145]]);
  });

  it("applies an include regex filter (including case-insensitive (?i) and partial matching)", async () => {
    const report = {
      ...reportWith({ ...chart, filterIds: ["flt_regex"] }),
      dataSources: [datedSource],
      filters: [
        {
          id: "flt_regex",
          name: "Nor* cities",
          dataSourceId: datedSource.id,
          mode: "include" as const,
          match: "all" as const,
          conditions: [{ fieldId: "city", op: "regex" as const, value: "(?i)or" }],
        },
      ],
    };

    const result = await runWidgetQuery({
      report,
      widgetId: chart.id,
      interaction: { filters: {}, drill: {} },
      rows,
    });
    expect("main" in result && result.main.rows).toEqual([
      ["East", 40],
      ["North", 30],
    ]);
  });

  it("ignores a page-level filter on another data source while applying one on the widget's source", async () => {
    const page1 = {
      ...createPage("P1"),
      id: "p1",
      widgets: [chart],
      filterIds: ["flt_other_source"],
    };
    const page2 = {
      ...createPage("P2"),
      id: "p2",
      widgets: [{ ...chart, id: "chart-p2" }],
      filterIds: ["flt_same_source", "flt_other_source"],
    };
    const report = {
      ...createEmptyReport(),
      dataSources: [datedSource, otherSource],
      pages: [page1, page2],
      filters: [
        {
          id: "flt_other_source",
          name: "Other source only North",
          dataSourceId: otherSource.id,
          mode: "include" as const,
          match: "all" as const,
          conditions: [{ fieldId: "region", op: "equals" as const, values: ["North"] }],
        },
        {
          id: "flt_same_source",
          name: "Starts with S",
          dataSourceId: datedSource.id,
          mode: "include" as const,
          match: "all" as const,
          conditions: [{ fieldId: "region", op: "startsWith" as const, value: "s" }],
        },
      ],
    };

    const r1 = await runWidgetQuery({
      report,
      widgetId: chart.id,
      interaction: { filters: {}, drill: {} },
      rows,
    });
    expect("main" in r1 && r1.main.rows).toEqual([
      ["South", 80],
      ["North", 45],
      ["East", 40],
      [null, 25],
    ]);

    const r2 = await runWidgetQuery({
      report,
      widgetId: "chart-p2",
      interaction: { filters: {}, drill: {} },
      rows,
    });
    expect("main" in r2 && r2.main.rows).toEqual([["South", 80]]);
  });

  it("applies saved filters to both current and comparison periods without shifting them, and narrows control options", async () => {
    const card: DataWidget = {
      id: "comp-card",
      type: "scorecard",
      dataSourceId: datedSource.id,
      layout: { x: 0, y: 0, w: 6, h: 4 },
      query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
      style: {},
      dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" },
      comparison: "previousPeriod",
    };
    const report = {
      ...reportWith(card, dropdown),
      dataSources: [datedSource],
      filters: [
        {
          id: "flt_no_north",
          name: "Exclude North",
          dataSourceId: datedSource.id,
          mode: "exclude" as const,
          match: "all" as const,
          conditions: [{ fieldId: "region", op: "equals" as const, values: ["North"] }],
        },
      ],
      filterIds: ["flt_no_north"],
    };

    const cardRes = await runWidgetQuery({
      report,
      widgetId: card.id,
      interaction: { filters: {}, drill: {} },
      rows,
    });
    if (!("main" in cardRes)) throw new Error("expected chart result");
    expect(cardRes.main.rows).toEqual([[105]]);
    expect(cardRes.comparison?.rows).toEqual([[40]]);

    const dropRes = await runWidgetQuery({
      report,
      widgetId: dropdown.id,
      interaction: { filters: {}, drill: {} },
      rows,
    });
    expect("options" in dropRes && dropRes.options.rows).toEqual([
      ["East", 1],
      ["South", 1],
      [null, 1],
    ]);
  });
});
