import { describe, expect, it } from "vitest";
import type { Field } from "../document/types";
import { formatAxisValue, formatMetricValue, formatValue, metricLabel, truncateLabel } from "./format";

describe("formatMetricValue", () => {
  it("is blank for a NULL, undefined or NaN metric value (division by zero)", () => {
    expect(formatMetricValue(null, numField, {})).toBe("");
    expect(formatMetricValue(undefined, numField, {})).toBe("");
    expect(formatMetricValue(Number.NaN, numField, { numberFormat: "currency" })).toBe("");
  });

  it("formats real numbers, including zero, like formatValue", () => {
    expect(formatMetricValue(0, numField, { numberFormat: "currency" })).toBe("$0.00");
    expect(formatMetricValue(1234.5, numField, { numberFormat: "decimal2" })).toBe("1,234.50");
  });

  it("leaves dimension NULLs with their (null) label", () => {
    expect(formatValue(null, numField, {})).toBe("(null)");
  });
});

const numField: Field = {
  id: "rev",
  sourceName: "revenue",
  name: "Revenue",
  type: "number",
  role: "metric",
};

const dateField: Field = {
  id: "dt",
  sourceName: "order_date",
  name: "Order Date",
  type: "date",
  role: "dimension",
};

const boolField: Field = {
  id: "active",
  sourceName: "is_active",
  name: "Active",
  type: "boolean",
  role: "dimension",
};

describe("formatValue", () => {
  it("handles null, undefined, and NaN", () => {
    expect(formatValue(null, numField, {})).toBe("(null)");
    expect(formatValue(undefined, null, {})).toBe("(null)");
    expect(formatValue(Number.NaN, numField, {})).toBe("(null)");
  });

  it("formats booleans as Yes/No", () => {
    expect(formatValue(true, boolField, {})).toBe("Yes");
    expect(formatValue(false, boolField, {})).toBe("No");
    expect(formatValue(true, null, {})).toBe("Yes");
    expect(formatValue(false, null, {})).toBe("No");
  });

  it("formats numbers in auto mode", () => {
    expect(formatValue(0, numField, {})).toBe("0");
    expect(formatValue(1234567, numField, {})).toBe("1,234,567");
    expect(formatValue(1234.567, numField, {})).toBe("1,234.57");
    expect(formatValue(0.045, numField, {})).toBe("0.045");
    expect(formatValue(-42.5, numField, {})).toBe("-42.5");
  });

  it("formats numbers in compact, integer, decimal2 modes", () => {
    expect(formatValue(1234, numField, { numberFormat: "compact" })).toBe("1.2K");
    expect(formatValue(3420000, numField, { numberFormat: "compact" })).toBe("3.4M");
    expect(formatValue(1234.6, numField, { numberFormat: "integer" })).toBe("1,235");
    expect(formatValue(12, numField, { numberFormat: "decimal2" })).toBe("12.00");
    expect(formatValue(1234.5, numField, { numberFormat: "decimal2" })).toBe("1,234.50");
  });

  it("formats percent by multiplying ratio by 100", () => {
    expect(formatValue(0.25, numField, { numberFormat: "percent" })).toBe("25%");
    expect(formatValue(0.125, numField, { numberFormat: "percent" })).toBe("12.5%");
    expect(formatValue(1, numField, { numberFormat: "percent" })).toBe("100%");
  });

  it("formats currency with USD default and custom currency", () => {
    expect(formatValue(1234.5, numField, { numberFormat: "currency" })).toBe("$1,234.50");
    expect(formatValue(1234.5, numField, { numberFormat: "currency", currency: "EUR" })).toBe(
      "€1,234.50",
    );
    expect(formatValue(10, numField, { numberFormat: "currency", currency: "NOTACURRENCY" })).toBe(
      "$10.00",
    );
  });

  it("formats dates across all granularities without timezone shift", () => {
    expect(formatValue("2024-01-06", dateField, {}, "year")).toBe("2024");
    expect(formatValue("2024-01-06", dateField, {}, "quarter")).toBe("Q1 2024");
    expect(formatValue("2024-07-01T00:00:00", dateField, {}, "quarter")).toBe("Q3 2024");
    expect(formatValue("2024-01-06", dateField, {}, "month")).toBe("Jan 2024");
    expect(formatValue("2024-01-06", dateField, {}, "week")).toBe("Week of 6 Jan 2024");
    expect(formatValue("2024-01-06", dateField, {}, "day")).toBe("6 Jan 2024");
    expect(formatValue("2024-01-06T00:00:00", dateField, {})).toBe("6 Jan 2024");
    expect(formatValue("2024-01-06T14:30:00", dateField, {})).toBe("6 Jan 2024, 14:30");
  });

  it("passes strings through unchanged", () => {
    expect(formatValue("United Kingdom", null, {})).toBe("United Kingdom");
  });
});

describe("formatAxisValue", () => {
  it("compacts large numbers and currencies for tight axes", () => {
    expect(formatAxisValue(1500000, numField, {})).toBe("1.5M");
    expect(formatAxisValue(250, numField, {})).toBe("250");
    expect(formatAxisValue(3400000, numField, { numberFormat: "currency" })).toBe("$3.4M");
    expect(formatAxisValue(50, numField, { numberFormat: "currency" })).toBe("$50");
    expect(formatAxisValue(0.42, numField, { numberFormat: "percent" })).toBe("42%");
  });

  it("shortens date labels for axes", () => {
    expect(formatAxisValue("2024-01-06", dateField, {}, "year")).toBe("2024");
    expect(formatAxisValue("2024-01-06", dateField, {}, "quarter")).toBe("Q1 '24");
    expect(formatAxisValue("2024-01-06", dateField, {}, "month")).toBe("Jan '24");
    expect(formatAxisValue("2024-01-06", dateField, {}, "week")).toBe("6 Jan '24");
    expect(formatAxisValue("2024-01-06", dateField, {}, "day")).toBe("6 Jan '24");
  });
});

describe("truncateLabel", () => {
  it("truncates long strings with ellipsis", () => {
    expect(truncateLabel("Short", 10)).toBe("Short");
    expect(truncateLabel("Very Long Category Name", 10)).toBe("Very Long…");
  });
});

describe("metricLabel", () => {
  it("labels * as Record count and prefixes non-sum aggregations", () => {
    expect(metricLabel({ fieldId: "*", agg: "count" }, null)).toBe("Record count");
    expect(metricLabel({ fieldId: "rev", agg: "sum" }, numField)).toBe("Revenue");
    expect(metricLabel({ fieldId: "rev", agg: "avg" }, numField)).toBe("Avg Revenue");
    expect(metricLabel({ fieldId: "rev", agg: "min" }, numField)).toBe("Min Revenue");
    expect(metricLabel({ fieldId: "rev", agg: "max" }, numField)).toBe("Max Revenue");
    expect(metricLabel({ fieldId: "rev", agg: "count" }, numField)).toBe("Count Revenue");
    expect(metricLabel({ fieldId: "rev", agg: "count_distinct" }, numField)).toBe(
      "Distinct Revenue",
    );
    expect(metricLabel({ fieldId: "rev", agg: "avg" }, null)).toBe("Avg rev");
  });
});

describe("fiscal date labels", () => {
  it("names a fiscal year by the year it ends in", () => {
    expect(formatValue("2025-07-01", null, {}, "fiscalYear", 7)).toBe("FY2026");
    expect(formatAxisValue("2025-07-01", null, {}, "fiscalYear", 7)).toBe("FY26");
    expect(formatValue("2026-01-01", null, {}, "fiscalYear")).toBe("FY2026");
  });

  it("labels fiscal quarters with their fiscal year", () => {
    expect(formatValue("2025-10-01", null, {}, "fiscalQuarter", 7)).toBe("FY2026 Q2");
    expect(formatAxisValue("2025-10-01", null, {}, "fiscalQuarter", 7)).toBe("Q2 FY26");
    expect(formatValue("2026-04-01T00:00:00", null, {}, "fiscalQuarter", 7)).toBe("FY2026 Q4");
    expect(formatValue("2026-04-01", null, {}, "fiscalQuarter")).toBe("FY2026 Q2");
  });

  it("labels fiscal periods with their fiscal year", () => {
    expect(formatValue("2026-07-01", null, {}, "fiscalPeriod", 7)).toBe("FY2027 P1");
    expect(formatAxisValue("2026-07-01", null, {}, "fiscalPeriod", 7)).toBe("P1 FY27");
    expect(formatValue("2026-06-01T00:00:00", null, {}, "fiscalPeriod", 7)).toBe("FY2026 P12");
    expect(formatValue("2026-03-01", null, {}, "fiscalPeriod")).toBe("FY2026 P3");
  });
});
