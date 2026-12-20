import { describe, expect, it } from "vitest";
import type { Field } from "../document/types";
import { defaultControlField, defaultSpecFor, specForDroppedField } from "./defaults";

const f = (id: string, type: Field["type"], role: Field["role"]): Field => ({ id, sourceName: id, name: id, type, role });
const fields: Field[] = [
  f("date", "date", "dimension"),
  f("region", "text", "dimension"),
  f("country", "text", "dimension"),
  f("product", "text", "dimension"),
  f("units", "number", "metric"),
  f("revenue", "number", "metric"),
  f("returned", "boolean", "dimension"),
];

describe("defaultSpecFor, advanced chart types", () => {
  it("funnel and treemap: a category by the metric, descending; the funnel starts with labels on", () => {
    expect(defaultSpecFor("funnel", fields)).toMatchObject({ query: { dimensions: [{ fieldId: "region" }], sort: [{ column: "m0", dir: "desc" }], limit: 10 }, style: { showLabels: true } });
    expect(defaultSpecFor("treemap", fields)).toMatchObject({ query: { dimensions: [{ fieldId: "region" }], limit: 20 }, style: { showLabels: false } });
  });

  it("waterfall: months in date order", () => {
    expect(defaultSpecFor("waterfall", fields).query).toMatchObject({ dimensions: [{ fieldId: "date", granularity: "month" }], sort: [{ column: "d0", dir: "asc" }], limit: 12 });
  });

  it("gauge: one metric, no dimension", () => {
    expect(defaultSpecFor("gauge", fields).query).toMatchObject({ dimensions: [], metrics: [{ fieldId: "units", agg: "sum" }] });
  });

  it("heatmap: a date across and a category down", () => {
    expect(defaultSpecFor("heatmap", fields).query.dimensions).toEqual([{ fieldId: "date", granularity: "month" }, { fieldId: "region" }]);
  });

  it("area: like a line chart, a date in date order", () => {
    expect(defaultSpecFor("area", fields)).toMatchObject({
      query: { dimensions: [{ fieldId: "date", granularity: "month" }], metrics: [{ fieldId: "units", agg: "sum" }], sort: [{ column: "d0", dir: "asc" }] },
      style: { showLegend: false },
    });
  });

  it("combo: a category with two metrics (bars and a line) and a legend", () => {
    expect(defaultSpecFor("combo", fields)).toMatchObject({
      query: { dimensions: [{ fieldId: "date", granularity: "month" }], metrics: [{ fieldId: "units", agg: "sum" }, { fieldId: "revenue", agg: "sum" }], sort: [{ column: "d0", dir: "asc" }] },
      style: { showLegend: true },
    });
    expect(defaultSpecFor("combo", fields).query.limit).toBeUndefined();
    // One number field: the second metric is the record count.
    const one = fields.filter((x) => x.id !== "revenue" && x.id !== "date");
    expect(defaultSpecFor("combo", one).query).toMatchObject({ dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "units", agg: "sum" }, { fieldId: "*", agg: "count" }], limit: 12 });
  });

  it("scatter: a category as the point, two different metrics for X and Y, the point limit", () => {
    expect(defaultSpecFor("scatter", fields).query).toMatchObject({
      dimensions: [{ fieldId: "region" }],
      metrics: [{ fieldId: "units", agg: "sum" }, { fieldId: "revenue", agg: "sum" }],
      sort: [{ column: "m1", dir: "desc" }],
      limit: 500,
    });
  });

  it("pivot: a category in rows and the year in columns", () => {
    expect(defaultSpecFor("pivot", fields).query).toMatchObject({ dimensions: [{ fieldId: "region" }, { fieldId: "date", granularity: "year" }], pivotColumns: 1, limit: 500 });
  });

  it("maps: the first fitting geo field, or none (the setup hint asks for one)", () => {
    const geo = [...fields, { ...f("city", "text", "dimension"), semantic: "city" as const }, { ...f("nation", "text", "dimension"), semantic: "country" as const }];
    expect(defaultSpecFor("filledMap", geo).query.dimensions).toEqual([{ fieldId: "nation" }]);
    expect(defaultSpecFor("bubbleMap", geo).query.dimensions).toEqual([{ fieldId: "city" }]);
    expect(defaultSpecFor("filledMap", fields).query.dimensions).toEqual([]);
  });
});

describe("defaultSpecFor", () => {
  it("scorecard: first metric, summed, no dimensions", () => {
    const { query } = defaultSpecFor("scorecard", fields);
    expect(query.dimensions).toEqual([]);
    expect(query.metrics).toEqual([{ fieldId: "units", agg: "sum" }]);
  });

  it("bar: first text dimension + first metric, top 10 by metric", () => {
    const { query } = defaultSpecFor("bar", fields);
    expect(query.dimensions).toEqual([{ fieldId: "region" }]);
    expect(query.metrics).toEqual([{ fieldId: "units", agg: "sum" }]);
    expect(query.sort).toEqual([{ column: "m0", dir: "desc" }]);
    expect(query.limit).toBe(10);
  });

  it("bar: skips high-cardinality fields when counts are known", () => {
    const { query } = defaultSpecFor("bar", fields, 0, { region: 5000, country: 14 });
    expect(query.dimensions).toEqual([{ fieldId: "country" }]);
  });

  it("variant rotates dimension and metric", () => {
    const { query } = defaultSpecFor("bar", fields, 1);
    expect(query.dimensions[0]!.fieldId).toBe("country");
    expect(query.metrics[0]!.fieldId).toBe("revenue");
  });

  it("line: first date field at month granularity, sorted by date", () => {
    const { query } = defaultSpecFor("line", fields);
    expect(query.dimensions).toEqual([{ fieldId: "date", granularity: "month" }]);
    expect(query.sort).toEqual([{ column: "d0", dir: "asc" }]);
    expect(query.limit).toBeUndefined();
  });

  it("line without a date falls back to a dimension", () => {
    const { query } = defaultSpecFor("line", fields.filter((x) => x.id !== "date"));
    expect(query.dimensions[0]!.fieldId).toBe("region");
  });

  it("pie: prefers a low-cardinality dimension, legend on", () => {
    const { query, style } = defaultSpecFor("pie", fields, 0, { region: 3, country: 14, product: 30 });
    expect(query.dimensions).toEqual([{ fieldId: "region" }]);
    expect(query.limit).toBe(10);
    expect(style.showLegend).toBe(true);
  });

  it("pie: picks the smallest known cardinality when none is <= 8", () => {
    const { query } = defaultSpecFor("pie", fields, 0, { region: 20, country: 14, product: 30 });
    expect(query.dimensions[0]!.fieldId).toBe("country");
  });

  it("table: two dimensions and two metrics", () => {
    const { query } = defaultSpecFor("table", fields);
    expect(query.dimensions.map((d) => d.fieldId)).toEqual(["region", "country"]);
    expect(query.metrics.map((m) => m.fieldId)).toEqual(["units", "revenue"]);
  });

  it("falls back to record count when there are no numeric metrics", () => {
    const textOnly = fields.filter((x) => x.type !== "number");
    expect(defaultSpecFor("scorecard", textOnly).query.metrics).toEqual([{ fieldId: "*", agg: "count" }]);
    expect(defaultSpecFor("bar", textOnly).query.metrics).toEqual([{ fieldId: "*", agg: "count" }]);
  });

  it("returns an empty dimension list when the source has no dimensions", () => {
    const metricsOnly = fields.filter((x) => x.role === "metric");
    expect(defaultSpecFor("bar", metricsOnly).query.dimensions).toEqual([]);
  });
});

describe("specForDroppedField", () => {
  it("maps field kinds to chart types", () => {
    expect(specForDroppedField(fields[0]!, fields).type).toBe("line");
    expect(specForDroppedField(fields[4]!, fields).type).toBe("scorecard");
    const bar = specForDroppedField(fields[2]!, fields);
    expect(bar.type).toBe("bar");
    expect(bar.spec.query.dimensions).toEqual([{ fieldId: "country" }]);
  });
});

describe("defaultControlField", () => {
  const fields = [
    { id: "d", sourceName: "d", name: "d", type: "date" as const, role: "dimension" as const },
    { id: "region", sourceName: "region", name: "region", type: "text" as const, role: "dimension" as const },
    { id: "sku", sourceName: "sku", name: "sku", type: "text" as const, role: "dimension" as const },
    { id: "n", sourceName: "n", name: "n", type: "number" as const, role: "metric" as const },
  ];
  it("date range -> first date field", () => {
    expect(defaultControlField("daterange", fields)?.id).toBe("d");
    expect(defaultControlField("daterange", fields.filter((f) => f.type !== "date"))).toBeUndefined();
  });
  it("input box -> a text field, slider -> a number field (metrics first), checkbox -> a boolean field", () => {
    const more = [...fields, { id: "vip", sourceName: "vip", name: "vip", type: "boolean" as const, role: "dimension" as const }];
    expect(defaultControlField("input", more)?.id).toBe("region");
    expect(defaultControlField("slider", more)?.id).toBe("n");
    expect(defaultControlField("checkbox", more)?.id).toBe("vip");
    expect(defaultControlField("checkbox", fields)).toBeUndefined();
  });
  it("dropdown / multiselect -> a categorical field, rotating, skipping huge ones when known", () => {
    expect(defaultControlField("dropdown", fields)?.id).toBe("region");
    expect(defaultControlField("dropdown", fields, 1)?.id).toBe("sku");
    expect(defaultControlField("multiselect", fields, 0, { region: 100_000, sku: 20 })?.id).toBe("sku");
  });
});
