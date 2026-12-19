import { describe, expect, it } from "vitest";
import type { DataWidget, Field } from "../document/types";
import { chartData, type ChartDataInput } from "./chartData";

const region: Field = { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" };
const city: Field = { id: "city", sourceName: "city", name: "City", type: "text", role: "dimension" };
const date: Field = { id: "date", sourceName: "order_date", name: "Order Date", type: "date", role: "dimension" };
const revenue: Field = { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", semantic: "currency", currency: "USD" };

function input(widget: Pick<DataWidget, "type" | "query"> & Partial<DataWidget>, rest: Omit<ChartDataInput, "widget">): ChartDataInput {
  return { widget: { id: "w", dataSourceId: "ds", layout: { x: 0, y: 0, w: 12, h: 12 }, style: {}, ...widget }, ...rest };
}

const sumRevenue = { fieldId: "revenue", agg: "sum" as const };

describe("chartData", () => {
  it("lines each row up with its comparison period, under the chart's own labels and formats", () => {
    const data = chartData(
      input(
        { type: "line", comparison: "previousPeriod", query: { dimensions: [{ fieldId: "date", granularity: "month" }], metrics: [sumRevenue], filters: [], sort: [] } },
        {
          result: { columns: ["d0", "m0"], rows: [["2024-03-01", 1000], ["2024-04-01", 2500]] },
          comparison: { columns: ["d0", "m0"], rows: [["2024-03-01", 900]] },
          comparisonStatus: { state: "on", offset: { months: -1 }, dateFieldId: "date" },
          dimensionFields: [date],
          metricFields: [revenue],
          metricLabels: ["Revenue"],
        },
      ),
    );
    expect(data.columns).toEqual([
      { label: "Order Date", numeric: false },
      { label: "Revenue", numeric: true },
      { label: "Revenue (previous period)", numeric: true },
    ]);
    expect(data.rows).toEqual([
      { cells: ["Mar 2024", "$1,000.00", ""], element: { value: "2024-03-01" } },
      { cells: ["Apr 2024", "$2,500.00", "$900.00"], element: { value: "2024-04-01" } },
    ]);
  });

  it("labels and formats Show as metrics as the chart does, carrying a running total's comparison through missing periods", () => {
    const share = { ...sumRevenue, showAs: "percentOfTotal" as const };
    const running = { ...sumRevenue, showAs: "runningTotal" as const };
    const data = chartData(
      input(
        { type: "line", comparison: "previousPeriod", query: { dimensions: [{ fieldId: "date", granularity: "month" }], metrics: [share, running], filters: [], sort: [] } },
        {
          result: { columns: ["d0", "m0", "m1"], rows: [["2024-03-01", 0.25, 1000], ["2024-04-01", 0.75, 4000]] },
          comparison: { columns: ["d0", "m0", "m1"], rows: [["2024-02-01", 1, 900]] },
          comparisonStatus: { state: "on", offset: { months: -1 }, dateFieldId: "date" },
          dimensionFields: [date],
          metricFields: [revenue, revenue],
          metricLabels: ["", ""],
        },
      ),
    );
    expect(data.columns.map((c) => c.label)).toEqual([
      "Order Date",
      "Revenue (% of total)",
      "Revenue (running total)",
      "Revenue (% of total) (previous period)",
      "Revenue (running total) (previous period)",
    ]);
    expect(data.rows.map((r) => r.cells)).toEqual([
      ["Mar 2024", "25%", "$1,000.00", "100%", "$900.00"],
      ["Apr 2024", "75%", "$4,000.00", "", "$900.00"],
    ]);
  });

  it("shows a breakdown's running total in a month where that series has no rows, as the chart draws it", () => {
    const running = { ...sumRevenue, showAs: "runningTotal" as const };
    const data = chartData(
      input(
        { type: "line", comparison: "previousPeriod", query: { dimensions: [{ fieldId: "date", granularity: "month" }, { fieldId: "region" }], metrics: [running], filters: [], sort: [] } },
        {
          result: { columns: ["d0", "d1", "m0"], rows: [["2024-03-01", "A", 10], ["2024-03-01", "B", 3], ["2024-04-01", "B", 7]] },
          comparison: { columns: ["d0", "d1", "m0"], rows: [["2024-02-01", "A", 8], ["2024-02-01", "B", 1], ["2024-03-01", "B", 2]] },
          comparisonStatus: { state: "on", offset: { months: -1 }, dateFieldId: "date" },
          dimensionFields: [date, region],
          metricFields: [revenue],
          metricLabels: [""],
        },
      ),
    );
    expect(data.rows).toEqual([
      { cells: ["Mar 2024", "A", "$10.00", "$8.00"], element: { value: "2024-03-01", second: "A" } },
      { cells: ["Mar 2024", "B", "$3.00", "$1.00"], element: { value: "2024-03-01", second: "B" } },
      { cells: ["Apr 2024", "A", "$10.00", "$8.00"] },
      { cells: ["Apr 2024", "B", "$7.00", "$2.00"], element: { value: "2024-04-01", second: "B" } },
    ]);
  });

  it("shows a missing value as the zero a bar chart draws, but keeps a Show as calculation blank", () => {
    const avgRevenue = { fieldId: "revenue", agg: "avg" as const };
    const data = chartData(
      input(
        { type: "bar", query: { dimensions: [{ fieldId: "region" }], metrics: [avgRevenue, { ...sumRevenue, showAs: "percentChange" as const }], filters: [], sort: [] } },
        {
          result: { columns: ["d0", "m0", "m1"], rows: [["A", null, null], ["B", 20, 0.5]] },
          dimensionFields: [region],
          metricFields: [revenue, revenue],
          metricLabels: ["", ""],
        },
      ),
    );
    expect(data.rows.map((r) => r.cells)).toEqual([
      ["A", "$0.00", ""],
      ["B", "$20.00", "50%"],
    ]);
  });

  it("keeps a real breakdown row whose metrics are null, with the zero the chart draws or a blank calculation", () => {
    const avgRevenue = { fieldId: "revenue", agg: "avg" as const };
    const rows = (showAs?: "percentChange") =>
      chartData(
        input(
          { type: "bar", query: { dimensions: [{ fieldId: "date", granularity: "month" }, { fieldId: "region" }], metrics: [{ ...avgRevenue, showAs }], filters: [], sort: [] } },
          {
            result: { columns: ["d0", "d1", "m0"], rows: [["2024-03-01", "A", null], ["2024-03-01", "B", 4], ["2024-04-01", "A", 5]] },
            dimensionFields: [date, region],
            metricFields: [revenue],
            metricLabels: [""],
          },
        ),
      ).rows;
    expect(rows()).toEqual([
      { cells: ["Mar 2024", "A", "$0.00"], element: { value: "2024-03-01", second: "A" } },
      { cells: ["Mar 2024", "B", "$4.00"], element: { value: "2024-03-01", second: "B" } },
      { cells: ["Apr 2024", "A", "$5.00"], element: { value: "2024-04-01", second: "A" } },
    ]);
    expect(rows("percentChange").map((r) => r.cells)).toEqual([
      ["Mar 2024", "A", ""],
      ["Mar 2024", "B", "400%"],
      ["Apr 2024", "A", "500%"],
    ]);
  });

  it("keeps a month the chart draws only a comparison point for, with no row action", () => {
    const data = chartData(
      input(
        { type: "line", comparison: "previousPeriod", query: { dimensions: [{ fieldId: "date", granularity: "month" }], metrics: [sumRevenue], filters: [], sort: [] } },
        {
          result: { columns: ["d0", "m0"], rows: [["2024-04-01", 10], ["2024-06-01", 20]] },
          comparison: { columns: ["d0", "m0"], rows: [["2024-04-01", 99]] },
          comparisonStatus: { state: "on", offset: { months: -1 }, dateFieldId: "date" },
          dimensionFields: [date],
          metricFields: [revenue],
          metricLabels: [""],
        },
      ),
    );
    expect(data.rows).toEqual([
      { cells: ["Apr 2024", "$10.00", ""], element: { value: "2024-04-01" } },
      { cells: ["May 2024", "", "$99.00"] },
      { cells: ["Jun 2024", "$20.00", ""], element: { value: "2024-06-01" } },
    ]);
  });

  it("matches a breakdown's comparison by category and series, and filters an Others row by its category only", () => {
    const data = chartData(
      input(
        { type: "bar", comparison: "previousPeriod", query: { dimensions: [{ fieldId: "region" }, { fieldId: "city" }], metrics: [sumRevenue], filters: [], sort: [] } },
        {
          result: { columns: ["d0", "d1", "m0", "other"], rows: [["EMEA", "Paris", 10, false], ["EMEA", null, 5, true], ["APAC", "Tokyo", 7, false]] },
          comparison: { columns: ["d0", "d1", "m0", "other"], rows: [["APAC", "Tokyo", 6, false], ["EMEA", null, 4, true], ["EMEA", "Paris", 8, false]] },
          comparisonStatus: { state: "on" },
          dimensionFields: [region, city],
          metricFields: [revenue],
          metricLabels: ["Revenue"],
        },
      ),
    );
    expect(data.rows).toEqual([
      { cells: ["EMEA", "Paris", "$10.00", "$8.00"], element: { value: "EMEA", second: "Paris" } },
      { cells: ["EMEA", "Others", "$5.00", "$4.00"], element: { value: "EMEA" } },
      { cells: ["APAC", "Tokyo", "$7.00", "$6.00"], element: { value: "APAC", second: "Tokyo" } },
    ]);
  });

  it("offers no filter on a pie's Other slice", () => {
    const data = chartData(
      input(
        { type: "pie", query: { dimensions: [{ fieldId: "region" }], metrics: [sumRevenue], filters: [], sort: [] } },
        {
          result: { columns: ["d0", "m0", "other"], rows: [["EMEA", 10, false], [null, 3, true]] },
          dimensionFields: [region],
          metricFields: [revenue],
          metricLabels: ["Revenue"],
        },
      ),
    );
    expect(data.rows).toEqual([{ cells: ["EMEA", "$10.00"], element: { value: "EMEA" } }, { cells: ["Other", "$3.00"] }]);
  });

  it("lists only the points a scatter or treemap draws", () => {
    const units: Field = { id: "units", sourceName: "units", name: "Units", type: "number", role: "metric" };
    const scatter = chartData(
      input(
        { type: "scatter", query: { dimensions: [{ fieldId: "city" }], metrics: [sumRevenue, { fieldId: "units", agg: "sum" }], filters: [], sort: [] } },
        { result: { columns: ["d0", "m0", "m1"], rows: [["A", 10, 2], ["B", 20, null]] }, dimensionFields: [city], metricFields: [revenue, units], metricLabels: ["", ""] },
      ),
    );
    expect(scatter.rows).toEqual([{ cells: ["A", "$10.00", "2"], element: { value: "A" } }]);
    const treemap = chartData(
      input(
        { type: "treemap", query: { dimensions: [{ fieldId: "region" }], metrics: [sumRevenue], filters: [], sort: [] } },
        { result: { columns: ["d0", "m0"], rows: [["A", 10], ["B", 0], ["C", null]] }, dimensionFields: [region], metricFields: [revenue], metricLabels: [""] },
      ),
    );
    expect(treemap.rows).toEqual([{ cells: ["A", "$10.00"], element: { value: "A" } }]);
  });

  it("omits second filter value on scatter with a Colour dimension and honours row limit while reporting totalRows", () => {
    const units: Field = { id: "units", sourceName: "units", name: "Units", type: "number", role: "metric" };
    const data = chartData(
      input(
        {
          type: "scatter",
          query: {
            dimensions: [{ fieldId: "city" }, { fieldId: "region" }],
            metrics: [sumRevenue, { fieldId: "units", agg: "sum" }],
            filters: [],
            sort: [],
          },
        },
        {
          result: { columns: ["d0", "d1", "m0", "m1"], rows: [["Paris", "EMEA", 10, 2], ["Tokyo", "APAC", 7, 1]] },
          dimensionFields: [city, region],
          metricFields: [revenue, units],
          metricLabels: ["Revenue", "Units"],
        },
      ),
      1,
    );
    expect(data.totalRows).toBe(2);
    expect(data.rows).toEqual([{ cells: ["Paris", "EMEA", "$10.00", "2"], element: { value: "Paris" } }]);
  });

  it("lists a histogram's bins as the chart labels them, each filtering by its exact range", () => {
    const units: Field = { id: "units", sourceName: "units", name: "Units", type: "number", role: "metric" };
    const cols = ["bin", "bin_start", "bin_end", "d1", "m0", "bin_step", "bin_origin", "bin_count", "null_count", "bin_min", "bin_max", "bin_whole"];
    const meta = [1, 1, 3, 0, 1, 3, 1];
    const data = chartData(
      input(
        { type: "histogram", query: { dimensions: [{ fieldId: "units" }, { fieldId: "region" }], metrics: [], filters: [], sort: [] } },
        {
          result: {
            columns: cols,
            rows: [
              [0, 1, 2, "EMEA", 4, ...meta],
              [0, 1, 2, "APAC", 1, ...meta],
              [2, 3, 4, "EMEA", 2, ...meta],
            ],
          },
          dimensionFields: [units, region],
          metricFields: [],
          metricLabels: [],
        },
      ),
    );
    expect(data.columns.map((c) => c.label)).toEqual(["Units", "Region", "Count"]);
    // The empty middle bin draws no bar; the last bin holds the maximum, 3, and filters to it alone.
    expect(data.rows).toEqual([
      { cells: ["1", "EMEA", "4"], element: { range: { from: 1, to: 2, toExclusive: true }, second: "EMEA" } },
      { cells: ["1", "APAC", "1"], element: { range: { from: 1, to: 2, toExclusive: true }, second: "APAC" } },
      { cells: ["3", "EMEA", "2"], element: { range: { from: 3, to: 3 }, second: "EMEA" } },
    ]);
  });

  it("lists a box plot's five numbers, adding whiskers and outliers only when a box has outliers", () => {
    const cols = ["__kind", "d0", "low", "q1", "median", "q3", "high", "min", "max", "n", "outlier", "__pos"];
    const box = (rows: unknown[][]) =>
      chartData(
        input(
          { type: "boxplot", query: { dimensions: [{ fieldId: "region" }, { fieldId: "revenue" }], metrics: [], filters: [], sort: [] } },
          { result: { columns: cols, rows }, dimensionFields: [region, revenue], metricFields: [], metricLabels: [] },
        ),
      );
    const plain = box([["box", "East", 10, 30, 55, 75, 130, 10, 130, 25, null, 1]]);
    expect(plain.columns.map((c) => c.label)).toEqual(["Region", "Min", "Q1", "Median", "Q3", "Max", "Count"]);
    expect(plain.rows).toEqual([{ cells: ["East", "$10.00", "$30.00", "$55.00", "$75.00", "$130.00", "25"], element: { value: "East" } }]);
    const withOutlier = box([
      ["box", "West", 20, 50, 80, 110, 180, 20, 310, 40, null, 1],
      ["outlier", "West", null, null, null, null, null, null, null, null, 310, 1],
    ]);
    expect(withOutlier.columns.map((c) => c.label)).toEqual(["Region", "Min", "Lower whisker", "Q1", "Median", "Q3", "Upper whisker", "Max", "Count", "Outlier values"]);
    expect(withOutlier.rows[0]!.cells).toEqual(["West", "$20.00", "$20.00", "$50.00", "$80.00", "$110.00", "$180.00", "$310.00", "40", "1"]);
  });
});
