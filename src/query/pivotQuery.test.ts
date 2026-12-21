import { describe, expect, it } from "vitest";
import type { Field, QuerySpec } from "../document/types";
import { bigqueryDialect, postgresDialect } from "./dialect";
import { buildPivotQuery, pivotColumnCount } from "./pivotQuery";
import type { SqlSource } from "./sql";

const fields: Field[] = [
  { id: "order_date", sourceName: "Order Date", name: "Order Date", type: "date", role: "dimension" },
  { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
  { id: "category", sourceName: "Category", name: "Category", type: "text", role: "dimension" },
  { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
];
const source: SqlSource = { table: "sales", fields };

const spec = (over: Partial<QuerySpec> = {}): QuerySpec => ({
  dimensions: [{ fieldId: "region" }, { fieldId: "order_date", granularity: "year" }],
  pivotColumns: 1,
  metrics: [
    { fieldId: "revenue", agg: "sum" },
    { fieldId: "revenue", agg: "avg" },
  ],
  filters: [],
  sort: [],
  limit: 100,
  ...over,
});

const kinds = (sql: string) => [...sql.matchAll(/'(cell|row|col|all)' AS __kind/g)].map((m) => m[1]);

describe("buildPivotQuery", () => {
  it("returns null with nothing to query", () => {
    expect(buildPivotQuery(spec({ dimensions: [], metrics: [], pivotColumns: undefined }), source)).toBeNull();
  });

  it("aggregates once with GROUPING SETS: cells, row totals, column totals and the grand total", () => {
    const sql = buildPivotQuery(spec(), source)!;
    const region = `"region"`;
    const year = `CAST(date_trunc('year', "order_date") AS DATE)`;
    expect(sql).toMatch(/^WITH pv_g AS MATERIALIZED \(SELECT /);
    expect(sql).toContain(`GROUPING(${region}, ${year}) AS __gid`);
    expect(sql).toContain(`GROUP BY GROUPING SETS ((${region}, ${year}), (${region}), (${year}), ())`);
    // Each kind reads its own grouping set: GROUPING is 0 for a cell, 1 for a row total (year not grouped), 2 for a
    // column total and 3 for the grand total.
    expect(sql).toContain("FROM pv_g WHERE __gid = 0) AS pv_c");
    expect(sql).toContain("SELECT __r0, __m0, __m1, 1 AS __lvl,");
    expect(sql).toContain("FROM pv_g WHERE __gid = 1");
    expect(sql).toContain("SELECT __c0, __m0, __m1 FROM pv_g WHERE __gid = 2");
    expect(sql).toContain("SELECT __m0, __m1 FROM pv_g WHERE __gid = 3) AS pv_all");
    expect(sql.split(`FROM "sales"`).length - 1).toBe(1);
    expect(sql).toContain("pv_rows AS MATERIALIZED (");
    expect(sql).toContain("pv_top AS MATERIALIZED (");
    expect(sql).toContain("pv_cols AS MATERIALIZED (");
    expect(kinds(sql)).toEqual(["row", "col", "all"]);
    // Rows: by m0 descending (the first row dimension is text), ties by the row dimension, cut at the row limit.
    expect(sql).toContain("ROW_NUMBER() OVER (ORDER BY __m0 DESC NULLS LAST, __r0 ASC NULLS LAST) AS __o0");
    expect(sql).toContain("QUALIFY __before < 100");
    // Columns: the top 20 by m0, displayed in column order.
    expect(sql).toContain("QUALIFY __crk <= 20");
    expect(sql).toContain("ROW_NUMBER() OVER (ORDER BY __c0 ASC NULLS LAST) AS __cn FROM pv_top");
    // Tuples match NULL-safely; never a plain IN.
    expect(sql).toContain("pv_rows.__r0 IS NOT DISTINCT FROM pv_cc.__r0");
    expect(sql).toContain("pv_c.__c0 IS NOT DISTINCT FROM pv_cols.__c0");
    expect(sql).not.toMatch(/\bIN \(SELECT/);
    // The grand total is the empty grouping set over the raw rows (a true average), not a sum of cells.
    expect(sql).toContain(`AVG("revenue") AS __m1`);
    expect(sql).toContain(`'all' AS __kind, NULL AS __rn, NULL AS __cn, NULL AS __total_rows, NULL AS __total_cols, NULL AS __lvl, NULL AS __cells FROM (`);
    expect(sql).toMatch(/ORDER BY __rn NULLS FIRST, __cn NULLS FIRST$/);
  });

  it("lists coinciding grouping sets once", () => {
    // Without column dimensions the cell and column sets do not exist: rows and the grand total only.
    const noColumns = buildPivotQuery(spec({ dimensions: [{ fieldId: "region" }], pivotColumns: undefined }), source)!;
    expect(noColumns).toContain(`GROUP BY GROUPING SETS (("region"), ())`);
    // The same field as row and column: cells, row totals and column totals are one set, read by all three.
    const same = buildPivotQuery(spec({ dimensions: [{ fieldId: "region" }, { fieldId: "region" }] }), source)!;
    expect(same).toContain(`GROUP BY GROUPING SETS (("region"), ())`);
    expect(same.match(/WHERE __gid = 0/g)).toHaveLength(3);
    // Metrics only: one aggregate, no grouping.
    const metricsOnly = buildPivotQuery(spec({ dimensions: [], pivotColumns: undefined }), source)!;
    expect(metricsOnly).not.toContain("GROUPING");
    expect(metricsOnly).toContain("0 AS __gid");
  });

  it("leaves the empty grouping set out when the grand total is off", () => {
    expect(buildPivotQuery(spec(), source, [], { rowTotals: false })).toContain(`GROUPING SETS (("region", CAST(date_trunc('year', "order_date") AS DATE)), ("region"), (CAST(date_trunc('year', "order_date") AS DATE)))`);
  });

  it("returns the same columns from every part", () => {
    const sql = buildPivotQuery(spec(), source)!;
    const parts = sql.slice(sql.lastIndexOf(") SELECT ") + 2).split(" UNION ALL ");
    for (const part of parts) {
      const projection = part.slice(0, part.indexOf(" FROM "));
      const aliases = [...projection.matchAll(/ AS (d\d|m\d|__kind|__rn|__cn|__total_rows|__total_cols|__lvl|__cells)\b/g)].map((m) => m[1]);
      expect(aliases).toEqual(["d0", "d1", "m0", "m1", "__kind", "__rn", "__cn", "__total_rows", "__total_cols", "__lvl", "__cells"]);
    }
  });

  it("skips the grand total when either totals switch is off", () => {
    expect(kinds(buildPivotQuery(spec(), source, [], { rowTotals: false })!)).toEqual(["row", "col"]);
    expect(kinds(buildPivotQuery(spec(), source, [], { columnTotals: false })!)).toEqual(["row", "col"]);
    expect(kinds(buildPivotQuery(spec(), source, [], { rowTotals: true, columnTotals: true })!)).toEqual(["row", "col", "all"]);
  });

  it("is rows x metrics without column dimensions, with the grand total as the Total row", () => {
    const noColumns = spec({ dimensions: [{ fieldId: "region" }], pivotColumns: undefined });
    const sql = buildPivotQuery(noColumns, source)!;
    expect(kinds(sql)).toEqual(["row", "all"]);
    expect(sql).not.toContain("pv_cols");
    // Row totals have nothing to add here, so only the column totals switch matters.
    expect(kinds(buildPivotQuery(noColumns, source, [], { rowTotals: false })!)).toEqual(["row", "all"]);
    expect(kinds(buildPivotQuery(noColumns, source, [], { columnTotals: false })!)).toEqual(["row"]);
  });

  it("is columns x metrics without row dimensions", () => {
    const noRows = spec({ pivotColumns: 2 });
    const sql = buildPivotQuery(noRows, source)!;
    expect(kinds(sql)).toEqual(["col", "all"]);
    expect(sql).not.toContain("pv_rows");
    expect(kinds(buildPivotQuery(noRows, source, [], { rowTotals: false })!)).toEqual(["col"]);
  });

  it("orders each row level by date, or by a sort on its dimension or a metric, then nests the levels", () => {
    const dateRows = spec({ dimensions: [{ fieldId: "order_date", granularity: "month" }, { fieldId: "region" }], pivotColumns: undefined });
    const nested = buildPivotQuery(dateRows, source)!;
    expect(nested).not.toContain("pv_o0");
    expect(nested).toContain("ROW_NUMBER() OVER (PARTITION BY __lvl ORDER BY __r0 ASC NULLS LAST) END AS __s0");
    expect(nested).toContain("ROW_NUMBER() OVER (PARTITION BY __lvl ORDER BY __m0 DESC NULLS LAST, __r1 ASC NULLS LAST) END AS __s1");
    expect(nested).toContain("MAX(__s0) OVER (PARTITION BY __r0)");
    // A subtotal row has no rank at the deeper levels, so it sorts first in its group.
    expect(nested).toContain("ROW_NUMBER() OVER (ORDER BY __o0 ASC NULLS FIRST, __o1 ASC NULLS FIRST) AS __rn");
    expect(buildPivotQuery(spec({ sort: [{ column: "m1", dir: "asc" }] }), source)).toContain("ORDER BY __m1 ASC NULLS LAST, __r0 ASC NULLS LAST) AS __o0");
    expect(buildPivotQuery(spec({ sort: [{ column: "d0", dir: "desc" }] }), source)).toContain("ORDER BY __r0 DESC NULLS LAST) AS __o0");
    // d1 is a column dimension, and m5 does not exist: both are ignored.
    expect(buildPivotQuery(spec({ sort: [{ column: "d1", dir: "asc" }, { column: "m5", dir: "asc" }] }), source)).toContain(
      "ORDER BY __m0 DESC NULLS LAST, __r0 ASC NULLS LAST) AS __o0",
    );
  });

  it("folds multi-level rows and cells into one window pass and one cell part across dialects", () => {
    const multi = spec({
      dimensions: [{ fieldId: "region" }, { fieldId: "category" }, { fieldId: "order_date", granularity: "year" }],
      pivotColumns: 1,
    });
    const duck = buildPivotQuery(multi, source)!;
    expect(kinds(duck)).toEqual(["row", "col", "all"]);
    expect(duck).toContain("MAX(__s0) OVER (PARTITION BY __r0)");
    expect(duck).toContain("ON pv_rows.__lvl = pv_cc.__lvl AND pv_rows.__r0 IS NOT DISTINCT FROM pv_cc.__r0 AND pv_rows.__r1 IS NOT DISTINCT FROM pv_cc.__r1");

    const bq = buildPivotQuery(multi, { table: "p.d.sales", fields, dialect: bigqueryDialect })!;
    expect(kinds(bq)).toEqual(["row", "col", "all"]);
    expect(bq).toContain("MAX(__s0) OVER (PARTITION BY TO_JSON_STRING(STRUCT(__r0)))");
    expect(bq).toContain("TO_JSON_STRING(STRUCT(pv_rows.__r0 AS _0, pv_rows.__r1 AS _1)) = TO_JSON_STRING(STRUCT(pv_cc.__r0 AS _0, pv_cc.__r1 AS _1))");
    expect(bq).toContain("pv_base AS (SELECT");
    expect(bq).not.toContain("pv_g");

    const pg = buildPivotQuery(multi, { table: `"public"."sales"`, fields, dialect: postgresDialect })!;
    expect(kinds(pg)).toEqual(["row", "col", "all"]);
    expect(pg).toContain("MAX(__s0) OVER (PARTITION BY __r0)");
  });

  it("applies the column limit, an absent row limit, and widget plus extra filters to every part", () => {
    const sql = buildPivotQuery(
      spec({ columnLimit: 5, limit: undefined, filters: [{ kind: "in", dimension: { fieldId: "category" }, values: ["A"] }] }),
      source,
      [{ kind: "in", dimension: { fieldId: "region" }, values: ["North", null] }],
    )!;
    expect(sql).toContain("QUALIFY __crk <= 5");
    expect(sql).not.toContain("QUALIFY __rn <=");
    const where = `WHERE "category" IN ('A') AND ("region" IN ('North') OR "region" IS NULL)`;
    // The one grouped scan reads the filtered rows; every part is built from it.
    expect(sql.split(where).length - 1).toBe(1);
    expect(sql).toContain(`FROM "sales" ${where} GROUP BY GROUPING SETS`);
  });

  it("caps live display rows before packing while keeping the overflow signal and full CSV detail", () => {
    const large = spec({
      dimensions: [{ fieldId: "region" }, { fieldId: "category" }, { fieldId: "order_date" }],
      limit: 10_000,
      columnLimit: 40,
    });
    const bq = { table: "p.d.sales", fields, dialect: bigqueryDialect };
    for (const live of [
      bq,
      { table: '"public"."sales"', fields, dialect: postgresDialect },
    ]) {
      const sql = buildPivotQuery(large, live)!;
      expect(sql).toContain("__before < 10000 AND __rn <= 10001");
      expect(buildPivotQuery(large, live, [], { detailOnly: true })).not.toContain("__rn <= 10001");
    }
    const wide = buildPivotQuery(large, bq)!;
    expect(wide).not.toContain("SELECT COUNT(*) FROM pv_cols");
    expect(wide).toContain("__rn * __width <= 250000");
    expect(buildPivotQuery(large, source)).not.toContain("__rn <= 10001");
  });

  it("rejects invalid limits", () => {
    expect(() => buildPivotQuery(spec({ limit: -1 }), source)).toThrow(/LIMIT/);
    expect(() => buildPivotQuery(spec({ columnLimit: 2.5 }), source)).toThrow(/Column limit/);
  });

  it("emits only detail body rows when detailOnly is set, keeping group ranking and limits", () => {
    const multi = spec({
      dimensions: [{ fieldId: "region" }, { fieldId: "category" }, { fieldId: "order_date", granularity: "year" }],
      pivotColumns: 1,
    });
    const matrixSql = buildPivotQuery(multi, source, [], { detailOnly: true })!;
    expect(kinds(matrixSql)).toEqual(["cell"]);
    expect(matrixSql).toContain("pv_rows.__lvl = 2");
    expect(matrixSql).not.toContain("pv_rows.__lvl = pv_c.__lvl");

    const rowOnly = spec({ dimensions: [{ fieldId: "region" }, { fieldId: "category" }], pivotColumns: undefined });
    const rowSql = buildPivotQuery(rowOnly, source, [], { detailOnly: true })!;
    expect(kinds(rowSql)).toEqual(["row"]);
    expect(rowSql).toContain("FROM pv_rows WHERE __lvl = 2");
    expect(rowSql).toContain("MAX(__s0) OVER (PARTITION BY __r0)");
  });

  it("clamps pivotColumns to the dimensions there are", () => {
    expect(pivotColumnCount({ dimensions: [{ fieldId: "a" }], pivotColumns: 3 })).toBe(1);
    expect(pivotColumnCount({ dimensions: [{ fieldId: "a" }] })).toBe(0);
    expect(pivotColumnCount({ dimensions: [{ fieldId: "a" }], pivotColumns: -1 })).toBe(0);
  });
});
