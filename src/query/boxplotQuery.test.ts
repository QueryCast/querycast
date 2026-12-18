import { describe, expect, it } from "vitest";
import type { DataWidget, Field, QuerySpec, SavedFilter } from "../document/types";
import { bigqueryDialect, duckdbDialect, postgresDialect, postgresTablePath } from "./dialect";
import { buildBoxplotQuery, MAX_BOXPLOT_OUTLIERS_PER_CATEGORY } from "./boxplotQuery";
import { savedFilterPredicate } from "./savedFilters";
import type { SqlSource } from "./sql";
import { buildChartQueryBundle } from "./widgetQueryBundle";

const fields: Field[] = [
  { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
  { id: "order_date", sourceName: "Order Date", name: "Order Date", type: "date", role: "dimension", nativeType: "DATE" },
  { id: "score", sourceName: "Score", name: "Score", type: "number", role: "dimension", nativeType: "FLOAT64" },
  { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
];

const duckdbSource: SqlSource = { table: "sales", fields, dialect: duckdbDialect };
const bigquerySource: SqlSource = { table: "my-proj.analytics.sales", fields, dialect: bigqueryDialect };
const postgresSource: SqlSource = { table: postgresTablePath("public", "sales"), fields, dialect: postgresDialect };

function spec(partial: Partial<QuerySpec> = {}): QuerySpec {
  return {
    dimensions: [{ fieldId: "region" }, { fieldId: "revenue" }],
    metrics: [],
    filters: [],
    sort: [],
    limit: 12,
    ...partial,
  };
}

describe("buildBoxplotQuery", () => {
  it("returns null until both category and value dimensions are chosen, and requires a numeric value", () => {
    expect(buildBoxplotQuery(spec({ dimensions: [] }), duckdbSource)).toBeNull();
    expect(buildBoxplotQuery(spec({ dimensions: [{ fieldId: "region" }] }), duckdbSource)).toBeNull();
    expect(() =>
      buildBoxplotQuery(spec({ dimensions: [{ fieldId: "region" }, { fieldId: "region" }] }), duckdbSource),
    ).toThrow(/must be numeric/);
  });

  it("computes continuous quartiles, 1.5xIQR whiskers and capped outliers in DuckDB", () => {
    const q = buildBoxplotQuery(spec(), duckdbSource)!;
    expect(q).toContain('quantile_cont(CAST("revenue" AS DOUBLE), 0.25) AS __q1');
    expect(q).toContain('quantile_cont(CAST("revenue" AS DOUBLE), 0.5) AS __med');
    expect(q).toContain('quantile_cont(CAST("revenue" AS DOUBLE), 0.75) AS __q3');
    expect(q).toContain("QUALIFY __pos <= 12");
    expect(q).toContain("bp_whiskers AS");
    expect(q).toContain("bp_out AS");
    expect(q).toContain(`QUALIFY __ork <= ${MAX_BOXPLOT_OUTLIERS_PER_CATEGORY}`);
    expect(q).toContain("UNION ALL SELECT 'outlier' AS __kind");
    expect(q).toMatch(/ORDER BY __pos ASC, __kind ASC, outlier ASC NULLS LAST$/);
  });

  it("omits whisker re-scan and outlier union when outliers is false", () => {
    const q = buildBoxplotQuery(spec(), duckdbSource, [], { outliers: false })!;
    expect(q).not.toContain("bp_whiskers");
    expect(q).not.toContain("bp_out");
    expect(q).not.toContain("UNION ALL");
    expect(q).toContain("__min AS low");
    expect(q).toContain("__max AS high");
  });

  it("orders dates ascending, non-dates by median descending, and honours explicit d0 sort", () => {
    expect(buildBoxplotQuery(spec(), duckdbSource)!).toContain("ORDER BY __med DESC NULLS LAST, __d0 ASC NULLS LAST");
    expect(
      buildBoxplotQuery(spec({ dimensions: [{ fieldId: "order_date", granularity: "month" }, { fieldId: "revenue" }] }), duckdbSource)!,
    ).toContain("ORDER BY __d0 ASC NULLS LAST");
    expect(buildBoxplotQuery(spec({ sort: [{ column: "d0", dir: "desc" }] }), duckdbSource)!).toContain(
      "ORDER BY __d0 DESC NULLS LAST",
    );
  });

  it("applies inline filters, cross-filters, and saved filters", () => {
    const saved: SavedFilter = {
      id: "sf1",
      name: "Positive",
      dataSourceId: "ds",
      mode: "include",
      match: "all",
      conditions: [{ fieldId: "revenue", op: "gt", value: 0 }],
    };
    const q = buildBoxplotQuery(
      spec({ filters: [{ kind: "in", dimension: { fieldId: "region" }, values: ["West", "East"] }] }),
      duckdbSource,
      [savedFilterPredicate(saved)],
    )!;
    expect(q).toContain(`WHERE "region" IN ('West', 'East') AND COALESCE(("revenue" > 0), FALSE) AND CAST("revenue" AS DOUBLE) - CAST("revenue" AS DOUBLE) = 0`);
  });

  it("compiles window PERCENTILE_CONT for BigQuery (including FLOAT64 categories) and WITHIN GROUP for PostgreSQL", () => {
    const bq = buildBoxplotQuery(spec({ dimensions: [{ fieldId: "score" }, { fieldId: "revenue" }] }), bigquerySource)!;
    expect(bq).toContain("PERCENTILE_CONT(CAST(`revenue` AS FLOAT64), 0.25) OVER (PARTITION BY TO_JSON_STRING(`score`)) AS __q1");
    expect(bq).toContain("FROM bp_q_w GROUP BY __k");
    expect(bq).toContain("ANY_VALUE(__d0) AS __d0");
    expect(bq).toContain("GROUP BY bp_top.__pos");
    expect(bq).not.toContain("PARTITION BY `score`");
    expect(bq).not.toContain("GROUP BY bp_top.__d0");
    expect(bq).toContain("WHERE TRUE QUALIFY __pos <= 12");
    expect(bq).toContain(`WHERE TRUE QUALIFY __ork <= ${MAX_BOXPLOT_OUTLIERS_PER_CATEGORY}`);
    expect(bq).toContain("CAST(NULL AS INT64) AS n");
    expect(bq).not.toContain("WHERE TRUE QUALIFY __ork <= 50 WHERE");

    const pg = buildBoxplotQuery(spec(), postgresSource)!;
    expect(pg).toContain('percentile_cont(0.25) WITHIN GROUP (ORDER BY CAST("revenue" AS DOUBLE PRECISION)) AS __q1');
    expect(pg).toContain(") AS __q WHERE __pos <= 12");
    expect(pg).toContain(`) AS __q WHERE __ork <= ${MAX_BOXPLOT_OUTLIERS_PER_CATEGORY}`);
    expect(pg).toContain("CAST(NULL AS DOUBLE PRECISION) AS low");
  });

  it("defaults outliers off on live sources and on for local DuckDB unless explicitly overridden", () => {
    const baseWidget: DataWidget = {
      id: "w_box",
      type: "boxplot",
      dataSourceId: "ds",
      layout: { x: 0, y: 0, w: 24, h: 14 },
      query: spec(),
      style: {},
    };
    const duckBundle = buildChartQueryBundle(baseWidget, duckdbSource, { filters: {}, drill: {} });
    expect(duckBundle.queries?.main).toContain("bp_whiskers");
    const bqDefault = buildChartQueryBundle(baseWidget, bigquerySource, { filters: {}, drill: {} });
    expect(bqDefault.queries?.main).not.toContain("bp_whiskers");
    const pgDefault = buildChartQueryBundle(baseWidget, postgresSource, { filters: {}, drill: {} });
    expect(pgDefault.queries?.main).not.toContain("bp_whiskers");
    const bqOptIn = buildChartQueryBundle(
      { ...baseWidget, style: { boxplotOutliers: true } },
      bigquerySource,
      { filters: {}, drill: {} },
    );
    expect(bqOptIn.queries?.main).toContain("bp_whiskers");
  });
});
