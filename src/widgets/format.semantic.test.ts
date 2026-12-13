import { describe, expect, it } from "vitest";
import type { Field } from "../document/types";
import {
  formatAxisValue,
  formatDimensionAxisValue,
  formatDimensionValue,
  formatMetricValue,
  formatValue,
  metricUsesFieldFormat,
  resolveMetricFormat,
} from "./format";

const field = (p: Partial<Field>): Field => ({ id: "f", sourceName: "f", name: "F", type: "number", role: "metric", ...p });
const revenue = field({ semantic: "currency", currency: "AUD" });
const margin = field({ semantic: "percent" });

describe("format chain with semantic types", () => {
  it("a currency field formats in its own code by default", () => {
    const fmt = resolveMetricFormat({ fieldId: "f", agg: "sum" }, revenue, {});
    expect(fmt).toEqual({ numberFormat: "currency", currency: "AUD" });
    expect(formatMetricValue(1234.5, revenue, fmt)).toBe("A$1,234.50");
  });

  it("a currency field without a code uses USD", () => {
    const fmt = resolveMetricFormat({ fieldId: "f", agg: "sum" }, field({ semantic: "currency" }), {});
    expect(formatMetricValue(1234.5, null, fmt)).toBe("$1,234.50");
  });

  it("a percent field formats as a percent", () => {
    const fmt = resolveMetricFormat({ fieldId: "f", agg: "avg" }, margin, { numberFormat: "integer" });
    expect(formatMetricValue(0.125, margin, fmt)).toBe("12.5%");
  });

  it("an explicit field format beats the semantic default, and a metric format beats both", () => {
    expect(resolveMetricFormat({ fieldId: "f", agg: "sum" }, { ...revenue, numberFormat: "compact" }, {})).toMatchObject({ numberFormat: "compact" });
    expect(resolveMetricFormat({ fieldId: "f", agg: "sum", numberFormat: "integer" }, revenue, {})).toMatchObject({ numberFormat: "integer" });
  });

  it("a count or distinct count does not take the field's unit", () => {
    expect(resolveMetricFormat({ fieldId: "f", agg: "count" }, revenue, {})).toEqual({});
    expect(resolveMetricFormat({ fieldId: "f", agg: "count_distinct" }, { ...margin, numberFormat: "percent" }, { numberFormat: "integer" })).toEqual({ numberFormat: "integer" });
    expect(formatMetricValue(3, revenue, resolveMetricFormat({ fieldId: "f", agg: "count" }, revenue, {}))).toBe("3");
  });

  it("a semantic type that does not fit the physical type is ignored", () => {
    expect(resolveMetricFormat({ fieldId: "f", agg: "count" }, field({ type: "text", semantic: "currency" }), {})).toEqual({});
    expect(resolveMetricFormat({ fieldId: "f", agg: "sum" }, field({ type: "text", semantic: "percent" }), { numberFormat: "compact" })).toEqual({ numberFormat: "compact" });
  });

  it("latitude and longitude show up to 4 decimals without grouping", () => {
    const lat = field({ semantic: "latitude", role: "dimension" });
    expect(formatValue(-37.813611, lat, {})).toBe("-37.8136");
    expect(formatValue(144.9631, field({ semantic: "longitude" }), {})).toBe("144.9631");
    expect(formatAxisValue(-37.8, lat, {})).toBe("-37.8");
  });

  it("says when a metric takes its field's format, by the same rule resolveMetricFormat uses", () => {
    const plain = field({});
    const lat = field({ semantic: "latitude", role: "dimension" });
    expect(metricUsesFieldFormat({ agg: "sum" }, revenue)).toBe(true);
    expect(metricUsesFieldFormat({ agg: "avg" }, lat)).toBe(true);
    expect(metricUsesFieldFormat({ agg: "sum" }, { ...plain, numberFormat: "integer" })).toBe(true);
    expect(metricUsesFieldFormat({ agg: "sum" }, plain)).toBe(false);
    expect(metricUsesFieldFormat({ agg: "count" }, revenue)).toBe(false);
    expect(metricUsesFieldFormat({ agg: "sum" }, null)).toBe(false);
    for (const [m, f] of [[{ agg: "sum" as const }, revenue], [{ agg: "sum" as const }, plain], [{ agg: "count" as const }, margin]] as const) {
      const fmt = resolveMetricFormat({ fieldId: "f", ...m }, f, { numberFormat: "compact" });
      expect(metricUsesFieldFormat(m, f)).toBe(fmt.numberFormat !== "compact");
    }
  });

  it("an average latitude keeps 4 decimals under the chart's default Auto format; its count stays a grouped count", () => {
    const lat = field({ semantic: "latitude", role: "dimension" });
    const avg = resolveMetricFormat({ fieldId: "f", agg: "avg" }, lat, { numberFormat: "auto" });
    expect(formatMetricValue(-37.813611, lat, avg)).toBe("-37.8136");
    const count = resolveMetricFormat({ fieldId: "f", agg: "count" }, lat, {});
    expect(formatMetricValue(12345, lat, count)).toBe("12,345");
  });
});

describe("dimension values format by their field", () => {
  const discount = field({ semantic: "percent", role: "dimension" });
  const price = field({ semantic: "currency", currency: "EUR", role: "dimension" });

  it("a percent or currency dimension (table cell, axis category, control option) shows its unit", () => {
    expect(formatDimensionValue(0.05, discount)).toBe("5%");
    expect(formatDimensionAxisValue(0.05, discount)).toBe("5%");
    expect(formatDimensionValue(12.5, price)).toBe("€12.50");
    expect(formatDimensionValue(12.5, field({ semantic: "currency", role: "dimension" }))).toBe("$12.50");
  });

  it("an explicit field format beats the semantic default", () => {
    expect(formatDimensionValue(0.05, { ...discount, numberFormat: "decimal2" })).toBe("0.05");
    expect(formatDimensionValue(1234, field({ numberFormat: "currency", currency: "GBP" }))).toBe("£1,234.00");
  });

  it("other dimensions are unchanged", () => {
    expect(formatDimensionValue(0.05, field({}))).toBe("0.05");
    expect(formatDimensionValue(-37.813611, field({ semantic: "latitude" }))).toBe("-37.8136");
    expect(formatDimensionValue("Victoria", field({ type: "text", semantic: "region" }))).toBe("Victoria");
    expect(formatDimensionValue("2024-03-01", field({ type: "date" }), "month")).toBe("Mar 2024");
    expect(formatDimensionValue(null, discount)).toBe("(null)");
  });
});
