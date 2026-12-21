import { describe, expect, it } from "vitest";
import { MAX_CHART_METRICS, MAX_COMBO_SERIES } from "../document/chartStyle";
import type { Field, QuerySpec } from "../document/types";
import { CHART_META, CHART_TYPES, chartMeta, CONTROL_META, CONTROL_TYPES_LIST } from "./meta";
import { specIssue } from "./spec";

const q = (p: Partial<QuerySpec>): QuerySpec => ({ dimensions: [], metrics: [], filters: [], sort: [], ...p });
const field = (id: string): Field => ({ id, sourceName: id, name: id, type: "text", role: "dimension" });

describe("specIssue", () => {
  it("asks for a dimension, then a metric", () => {
    expect(specIssue("bar", q({}))).toBe("Choose a dimension");
    expect(specIssue("bar", q({ dimensions: [{ fieldId: "a" }] }))).toBe("Choose a metric");
    expect(specIssue("bar", q({ dimensions: [{ fieldId: "a" }], metrics: [{ fieldId: "*", agg: "count" }] }))).toBeNull();
  });

  it("scorecard only needs a metric", () => {
    expect(specIssue("scorecard", q({}))).toBe("Choose a metric");
    expect(specIssue("scorecard", q({ metrics: [{ fieldId: "*", agg: "count" }] }))).toBeNull();
  });

  it("table needs at least one column", () => {
    expect(specIssue("table", q({}))).toBe("Add a dimension or metric");
    expect(specIssue("table", q({ dimensions: [{ fieldId: "a" }] }))).toBeNull();
  });

  it("a heatmap needs both axes; a gauge only a value", () => {
    const count = [{ fieldId: "*", agg: "count" as const }];
    expect(specIssue("heatmap", q({ dimensions: [{ fieldId: "a" }], metrics: count }))).toBe("Choose the y axis");
    expect(specIssue("heatmap", q({ dimensions: [{ fieldId: "a" }, { fieldId: "b" }], metrics: count }))).toBeNull();
    expect(specIssue("gauge", q({ metrics: count }))).toBeNull();
    // A treemap's second dimension is an optional breakdown.
    expect(specIssue("treemap", q({ dimensions: [{ fieldId: "a" }], metrics: count }))).toBeNull();
  });

  it("a scatter needs a point and X and Y metrics; colour and size are optional", () => {
    const sum = (fieldId: string) => ({ fieldId, agg: "sum" as const });
    expect(specIssue("scatter", q({ metrics: [sum("x"), sum("y")] }))).toBe("Choose a dimension");
    expect(specIssue("scatter", q({ dimensions: [{ fieldId: "a" }] }))).toBe("Choose a metric");
    expect(specIssue("scatter", q({ dimensions: [{ fieldId: "a" }], metrics: [sum("x")] }))).toBe("Choose the Y axis metric");
    expect(specIssue("scatter", q({ dimensions: [{ fieldId: "a" }], metrics: [sum("x"), sum("y")] }))).toBeNull();
    expect(specIssue("scatter", q({ dimensions: [{ fieldId: "a" }, { fieldId: "b" }], metrics: [sum("x"), sum("y"), sum("z")] }))).toBeNull();
  });

  it("area and combo charts need a dimension and a metric", () => {
    const count = [{ fieldId: "*", agg: "count" as const }];
    expect(specIssue("area", q({ metrics: count }))).toBe("Choose a dimension");
    expect(specIssue("combo", q({ dimensions: [{ fieldId: "a" }] }))).toBe("Choose a metric");
    expect(specIssue("combo", q({ dimensions: [{ fieldId: "a" }], metrics: count }))).toBeNull();
  });

  it("maps need a geo field", () => {
    const count = [{ fieldId: "*", agg: "count" as const }];
    const fields = [field("a"), { ...field("country"), semantic: "country" as const }];
    expect(specIssue("filledMap", q({ dimensions: [{ fieldId: "a" }], metrics: count }), fields)).toBe("Choose a country or region field");
    expect(specIssue("bubbleMap", q({ dimensions: [{ fieldId: "a" }], metrics: count }), fields)).toBe("Choose a country, region, city or lat/long field");
    expect(specIssue("bubbleMap", q({ dimensions: [{ fieldId: "country" }], metrics: count }), fields)).toBeNull();
    expect(specIssue("filledMap", q({ dimensions: [{ fieldId: "country" }], metrics: count }), fields)).toBeNull();
  });

  it("a filled map takes a country or region field only, before querying; a bubble map takes cities and lat/long", () => {
    const count = [{ fieldId: "*", agg: "count" as const }];
    const fields = [
      { ...field("city"), semantic: "city" as const },
      { ...field("point"), semantic: "latlong" as const },
      { ...field("state"), semantic: "region" as const },
    ];
    expect(specIssue("filledMap", q({ dimensions: [{ fieldId: "city" }], metrics: count }), fields)).toBe("Choose a country or region field");
    expect(specIssue("filledMap", q({ dimensions: [{ fieldId: "point" }], metrics: count }), fields)).toBe("Choose a country or region field");
    expect(specIssue("filledMap", q({ dimensions: [{ fieldId: "state" }], metrics: count }), fields)).toBeNull();
    expect(specIssue("bubbleMap", q({ dimensions: [{ fieldId: "city" }], metrics: count }), fields)).toBeNull();
    expect(specIssue("bubbleMap", q({ dimensions: [{ fieldId: "point" }], metrics: count }), fields)).toBeNull();
  });

  it("flags fields that no longer exist", () => {
    expect(specIssue("table", q({ dimensions: [{ fieldId: "gone" }] }), [field("a")])).toMatch(/no longer/);
    expect(specIssue("table", q({ dimensions: [{ fieldId: "a" }] }), [field("a")])).toBeNull();
  });

  it("histogram needs a numeric field and box plot needs a category and a numeric field", () => {
    const num: Field = { id: "rev", sourceName: "rev", name: "Revenue", type: "number", role: "metric" };
    const agg: Field = { ...num, id: "avg_rev", formula: "avg([rev])" };
    const fields = [field("region"), num, agg];
    expect(specIssue("histogram", q({}), fields)).toBe("Choose a numeric field");
    expect(specIssue("histogram", q({ dimensions: [{ fieldId: "region" }] }), fields)).toBe("Choose a numeric field");
    expect(specIssue("histogram", q({ dimensions: [{ fieldId: "avg_rev" }] }), fields)).toBe("Choose a numeric field");
    expect(specIssue("histogram", q({ dimensions: [{ fieldId: "rev" }] }), fields)).toBeNull();
    expect(specIssue("histogram", q({ dimensions: [{ fieldId: "rev" }, { fieldId: "region" }] }), fields)).toBeNull();

    expect(specIssue("boxplot", q({}), fields)).toBe("Choose a dimension");
    expect(specIssue("boxplot", q({ dimensions: [{ fieldId: "region" }] }), fields)).toBe("Choose a numeric value field");
    expect(specIssue("boxplot", q({ dimensions: [{ fieldId: "region" }, { fieldId: "region" }] }), fields)).toBe("Choose a numeric field");
    expect(specIssue("boxplot", q({ dimensions: [{ fieldId: "region" }, { fieldId: "rev" }] }), fields)).toBeNull();
  });

  it("keeps chart and control metadata limits aligned with report schema validators", () => {
    const valueAxes = CHART_TYPES.filter((t) => chartMeta(t).valueAxes);
    expect(Math.max(...valueAxes.map((t) => chartMeta(t).maxMetrics))).toBe(MAX_CHART_METRICS);
    expect(CHART_META.combo.maxMetrics).toBe(MAX_COMBO_SERIES);
    expect([...CONTROL_TYPES_LIST].sort()).toEqual(Object.keys(CONTROL_META).sort());
  });
});
