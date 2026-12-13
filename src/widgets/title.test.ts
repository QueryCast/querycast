import { describe, expect, it } from "vitest";
import type { Field, DataWidget } from "../document/types";
import { autoTitle, metricDisplayName } from "./title";

const fields: Field[] = [
  { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" },
  { id: "country", sourceName: "country", name: "Country", type: "text", role: "dimension" },
  { id: "date", sourceName: "order_date", name: "Order date", type: "date", role: "dimension" },
  { id: "units", sourceName: "units", name: "Units", type: "number", role: "metric" },
  { id: "orders", sourceName: "orders", name: "Orders", type: "number", role: "metric" },
  { id: "usd", sourceName: "revenueUSD", name: "Revenue USD", type: "number", role: "metric" },
  { id: "rev", sourceName: "rev", name: "Revenue", type: "number", role: "metric" },
];
const w = (type: DataWidget["type"], dims: string[], metrics: DataWidget["query"]["metrics"]): DataWidget => ({
  id: "w",
  type,
  dataSourceId: "ds",
  layout: { x: 0, y: 0, w: 4, h: 4 },
  query: { dimensions: dims.map((fieldId) => ({ fieldId })), metrics, filters: [], sort: [] },
  style: {},
});

describe("autoTitle", () => {
  it("metric by dimension", () => {
    expect(autoTitle(w("bar", ["region"], [{ fieldId: "rev", agg: "sum" }]), fields)).toBe("Revenue by region");
  });
  it("uses date granularity when present", () => {
    const widget = w("line", ["date"], [{ fieldId: "rev", agg: "sum" }]);
    expect(autoTitle(widget, fields)).toBe("Revenue by order date");
    widget.query.dimensions = [{ fieldId: "date", granularity: "month" }];
    expect(autoTitle(widget, fields)).toBe("Revenue by month");
  });
  it("prefixes non-sum metrics and preserves acronyms", () => {
    expect(autoTitle(w("bar", ["region"], [{ fieldId: "usd", agg: "avg" }]), fields))
      .toBe("Average revenue USD by region");
  });
  it("joins two metrics with and and longer lists with commas", () => {
    const widget = w("bar", ["region"], [{ fieldId: "rev", agg: "sum" }, { fieldId: "units", agg: "sum" }]);
    expect(autoTitle(widget, fields)).toBe("Revenue and units by region");
    widget.query.metrics.push({ fieldId: "orders", agg: "sum" });
    expect(autoTitle(widget, fields)).toBe("Revenue, units and orders by region");
  });
  it("lists several dimensions for tables", () => {
    expect(autoTitle(w("table", ["region", "country"], [{ fieldId: "*", agg: "count" }]), fields)).toBe("Records by region and country");
  });
  it("falls back to the type label when empty", () => {
    expect(autoTitle(w("pie", [], []), fields)).toBe("Pie chart");
  });
  it("scorecards are just the metric", () => {
    expect(autoTitle(w("scorecard", [], [{ fieldId: "*", agg: "count" }]), fields)).toBe("Records");
  });
  it("uses the chart's own names for renamed fields as typed", () => {
    const widget = w("line", [], [{ fieldId: "usd", agg: "avg", label: "Avg Sale" }, { fieldId: "units", agg: "sum" }]);
    widget.query.dimensions = [{ fieldId: "date", granularity: "month", label: "Order Month" }];
    expect(autoTitle(widget, fields)).toBe("Avg Sale and units by Order Month");
  });
});

describe("metricDisplayName", () => {
  const rev = fields.find((f) => f.id === "rev")!;
  it("formats aggregations explicitly for pickers", () => {
    expect(metricDisplayName({ fieldId: "rev", agg: "sum" }, rev)).toBe("Sum of Revenue");
    expect(metricDisplayName({ fieldId: "rev", agg: "avg" }, rev)).toBe("Average of Revenue");
    expect(metricDisplayName({ fieldId: "rev", agg: "min" }, rev)).toBe("Minimum of Revenue");
    expect(metricDisplayName({ fieldId: "rev", agg: "max" }, rev)).toBe("Maximum of Revenue");
    expect(metricDisplayName({ fieldId: "rev", agg: "count" }, rev)).toBe("Count of Revenue");
    expect(metricDisplayName({ fieldId: "rev", agg: "count_distinct" }, rev)).toBe("Distinct count of Revenue");
    expect(metricDisplayName({ fieldId: "*", agg: "count" }, null)).toBe("Record count");
    expect(metricDisplayName({ fieldId: "rev" }, rev)).toBe("Revenue");
  });
});
