import { describe, expect, it } from "vitest";
import type { Field, QuerySpec, SavedFilter } from "../document/types";
import { bigqueryDialect, duckdbDialect, postgresDialect, postgresTablePath } from "./dialect";
import { buildHistogramQuery, MAX_HISTOGRAM_BINS } from "./histogramQuery";
import { savedFilterPredicate } from "./savedFilters";
import type { SqlSource } from "./sql";

const fields: Field[] = [
  { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
  { id: "order_date", sourceName: "Order Date", name: "Order Date", type: "date", role: "dimension" },
];

const duckdbSource: SqlSource = { table: "sales", fields, dialect: duckdbDialect };
const bigquerySource: SqlSource = { table: "my-proj.analytics.sales", fields, dialect: bigqueryDialect };
const postgresSource: SqlSource = { table: postgresTablePath("public", "sales"), fields, dialect: postgresDialect };

function spec(partial: Partial<QuerySpec> = {}): QuerySpec {
  return {
    dimensions: [{ fieldId: "revenue" }],
    metrics: [],
    filters: [],
    sort: [],
    ...partial,
  };
}

describe("buildHistogramQuery", () => {
  it("returns null when no dimension is chosen and rejects non-numeric value fields or bad overrides", () => {
    expect(buildHistogramQuery(spec({ dimensions: [] }), duckdbSource)).toBeNull();
    expect(() => buildHistogramQuery(spec({ dimensions: [{ fieldId: "region" }] }), duckdbSource)).toThrow(/must be numeric/);
    expect(() => buildHistogramQuery(spec(), duckdbSource, [], { binCount: 1 })).toThrow(/bin count/);
    expect(() => buildHistogramQuery(spec(), duckdbSource, [], { binCount: 101 })).toThrow(/bin count/);
    expect(() => buildHistogramQuery(spec(), duckdbSource, [], { binCount: 5.5 })).toThrow(/bin count/);
    expect(() => buildHistogramQuery(spec(), duckdbSource, [], { binWidth: 0 })).toThrow(/bin width/);
    expect(() => buildHistogramQuery(spec(), duckdbSource, [], { binWidth: -10 })).toThrow(/bin width/);
  });

  it("computes automatic 1-2-5 nice bins in SQL with null counts and bin cap", () => {
    const q = buildHistogramQuery(spec(), duckdbSource)!;
    expect(q).toContain("COUNT(*) - COUNT(__x) AS __nulls");
    expect(q).toContain('SELECT CASE WHEN CAST("revenue" AS DOUBLE) - CAST("revenue" AS DOUBLE) = 0 THEN CAST("revenue" AS DOUBLE) END AS __x');
    expect(q).toContain("hist_raw AS");
    expect(q).toContain("hist_step AS");
    expect(q).toContain("hist_params AS");
    expect(q).toContain(`WHERE hist_g.__bin IS NULL OR hist_g.__bin < ${MAX_HISTOGRAM_BINS}`);
    expect(q).toContain("MAX(ABS(__x - ROUND(__x))) = 0");
    expect(q).toMatch(/ORDER BY hist_g\.__bin ASC$/);
  });

  it("supports explicit bin count and bin width overrides (binWidth wins if both given)", () => {
    const byCount = buildHistogramQuery(spec(), duckdbSource, [], { binCount: 12 })!;
    expect(byCount).not.toContain("hist_raw");
    expect(byCount).toContain("(__max - __min) / CAST(12 AS DOUBLE)");
    expect(byCount).toContain("ELSE CAST(12 AS BIGINT) END AS __bins");

    const byWidth = buildHistogramQuery(spec(), duckdbSource, [], { binCount: 12, binWidth: 25 })!;
    expect(byWidth).not.toContain("CAST(12 AS DOUBLE)");
    expect(byWidth).toContain("CAST(25 AS DOUBLE)");
    expect(byWidth).toContain("FLOOR(__min / CAST(25 AS DOUBLE)) * CAST(25 AS DOUBLE)");
    expect(byWidth).toContain("(__max - __min) / CAST(25 AS DOUBLE) > CAST(10000.0 AS DOUBLE)");
  });

  it("applies inline filters, cross-filters, and saved filters in both stats and grouping scans", () => {
    const saved: SavedFilter = {
      id: "sf1",
      name: "Non-negative",
      dataSourceId: "ds",
      mode: "include",
      match: "all",
      conditions: [{ fieldId: "revenue", op: "gte", value: 0 }],
    };
    const q = buildHistogramQuery(
      spec({ filters: [{ kind: "in", dimension: { fieldId: "region" }, values: ["West"] }] }),
      duckdbSource,
      [savedFilterPredicate(saved), { kind: "range", dimension: { fieldId: "revenue" }, from: 10, to: 100, toExclusive: true }],
    )!;
    expect(q).toContain(`WHERE "region" IN ('West') AND COALESCE(("revenue" >= 0), FALSE) AND "revenue" >= 10 AND "revenue" < 100`);
    expect(q).toContain(`AND CAST("revenue" AS DOUBLE) - CAST("revenue" AS DOUBLE) = 0 AND hist_params.__n > 0`);
  });

  it("supports breakdown dimension with Top N and Others", () => {
    const q = buildHistogramQuery(
      spec({ dimensions: [{ fieldId: "revenue" }, { fieldId: "region" }], breakdownLimit: 5, breakdownOthers: true }),
      duckdbSource,
    )!;
    expect(q).toContain("hist_g AS MATERIALIZED");
    expect(q).toContain("hist_top AS MATERIALIZED");
    expect(q).toContain("QUALIFY __brk <= 5");
    expect(q).toContain("hist_top.__brk IS NULL AS __other");
    expect(q).toContain("GROUP BY hist_g.__bin, hist_g.__bins, hist_top.__brk");
    expect(q).toContain("LEFT JOIN hist_top ON hist_g.__d1 IS NOT DISTINCT FROM hist_top.__d1");
  });

  it("compiles dialect-specific SQL for BigQuery and PostgreSQL", () => {
    const bq = buildHistogramQuery(
      spec({ dimensions: [{ fieldId: "revenue" }, { fieldId: "region" }], breakdownLimit: 4 }),
      bigquerySource,
    )!;
    expect(bq).toContain("FROM `my-proj.analytics.sales`");
    expect(bq).toContain("CAST(`revenue` AS FLOAT64)");
    expect(bq).toContain("CAST(SUM(__m0) AS INT64)");
    expect(bq).toContain("GROUP BY hist_g.__bin, hist_g.__bins, hist_top.__brk)");
    expect(bq).not.toMatch(/GROUP BY[^)]*hist_params\.__origin/);
    expect(bq).toContain("WHERE TRUE QUALIFY __brk <= 4");
    expect(bq).not.toContain("MATERIALIZED");

    const pg = buildHistogramQuery(
      spec({ dimensions: [{ fieldId: "revenue" }, { fieldId: "region" }], breakdownLimit: 4 }),
      postgresSource,
    )!;
    expect(pg).toContain('FROM "public"."sales"');
    expect(pg).toContain('CAST("revenue" AS DOUBLE PRECISION)');
    expect(pg).toContain("SELECT * FROM (SELECT __d1, ROW_NUMBER()");
    expect(pg).toContain(") AS __q WHERE __brk <= 4");
  });
});
