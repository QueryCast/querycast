/** Golden GoogleSQL, plus each known GoogleSQL gap. The same plans in DuckDB are covered by the other tests, unchanged. */
import { describe, expect, it } from "vitest";
import type { DataWidget, Field, FilterState, QuerySpec, SavedFilter } from "../document/types";
import { bigqueryDialect, duckdbDialect, type SqlDialect } from "./dialect";
import { compileFormula } from "./formula";
import { buildHeatmapQuery } from "./heatmapQuery";
import { buildControlOptionsQuery, buildOptionsSearchQuery } from "./options";
import { buildPivotQuery } from "./pivotQuery";
import { savedFilterPredicate } from "./savedFilters";
import { buildBreakdownQuery, buildQuery, buildRangeQuery, buildTableComparisonQuery, filterExpr, type SqlSource } from "./sql";
import { planControlQuery, planWidget } from "./widgetData";
import { buildChartQueryBundle } from "./widgetQueryBundle";

const fields: Field[] = [
  { id: "order_date", sourceName: "order_date", name: "Order date", type: "date", role: "dimension", nativeType: "DATE" },
  { id: "created_at", sourceName: "created_at", name: "Created at", type: "date", role: "dimension", nativeType: "TIMESTAMP" },
  { id: "shipped_at", sourceName: "shipped_at", name: "Shipped at", type: "date", role: "dimension", nativeType: "DATETIME" },
  { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension", nativeType: "STRING" },
  { id: "channel", sourceName: "channel", name: "Channel", type: "text", role: "dimension", nativeType: "STRING" },
  { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", nativeType: "FLOAT64" },
  { id: "units", sourceName: "units", name: "Units", type: "number", role: "metric", nativeType: "INT64" },
];

const source: SqlSource = { table: "my-project.sales.orders", fields, dialect: bigqueryDialect };
const NO_INTERACTION = { filters: {} as FilterState, drill: {} };
const TODAY = "2026-12-04";

function widget(type: DataWidget["type"], query: Partial<QuerySpec>, extra: Partial<DataWidget> = {}): DataWidget {
  return {
    id: `w_${type}`,
    type,
    dataSourceId: "ds_bq",
    layout: { x: 0, y: 0, w: 6, h: 4 },
    query: { dimensions: [], metrics: [], filters: [], sort: [], ...query },
    style: {},
    ...extra,
  } as DataWidget;
}

function dateControlFilter(fieldId: string, from: string, to: string): FilterState {
  return { ctl_date: { dataSourceId: "ds_bq", sourceWidgetId: "ctl_date", clause: { kind: "range", dimension: { fieldId }, from, to } } };
}

describe("BigQuery dialect primitives", () => {
  it("quotes identifiers and the table path with backticks", () => {
    expect(bigqueryDialect.quoteIdent("region")).toBe("`region`");
    expect(bigqueryDialect.quoteIdent("we`ird\\name")).toBe("`we\\`ird\\\\name`");
    expect(bigqueryDialect.tableRef("my-project.sales.orders")).toBe("`my-project.sales.orders`");
    expect(bigqueryDialect.tableRef("example.com:proj.sales.orders")).toBe("`example.com:proj.sales.orders`");
    expect(() => bigqueryDialect.tableRef("orders")).toThrow(/project\.dataset\.table/);
    expect(() => bigqueryDialect.tableRef("p.d.t` UNION ALL")).toThrow();
  });

  it("escapes string literals with backslashes, never by doubling quotes", () => {
    expect(bigqueryDialect.literal("O'Reilly")).toBe("'O\\'Reilly'");
    expect(bigqueryDialect.literal("C:\\temp")).toBe("'C:\\\\temp'");
    expect(bigqueryDialect.literal("two\nlines")).toBe("'two\\nlines'");
    expect(bigqueryDialect.literal(1.5)).toBe("1.5");
    expect(bigqueryDialect.literal(true)).toBe("TRUE");
    expect(bigqueryDialect.literal(null)).toBe("NULL");
  });

  it("builds GROUPING bit masks from one-argument GROUPING calls", () => {
    const sets = (dialect: SqlDialect, exprs: string[]) => dialect.groupingSets(exprs, [exprs, []], (column, gid) => `SELECT ${exprs.map(column).join(", ")}, ${gid} FROM t`);
    expect(sets(bigqueryDialect, ["a"])).toBe("SELECT a, GROUPING(a) FROM t GROUP BY GROUPING SETS ((a), ())");
    expect(sets(bigqueryDialect, ["a", "b"])).toBe("SELECT a, b, (GROUPING(a) * 2 + GROUPING(b)) FROM t GROUP BY GROUPING SETS ((a, b), ())");
    expect(sets(bigqueryDialect, ["a", "b", "c"])).toContain("(GROUPING(a) * 4 + GROUPING(b) * 2 + GROUPING(c))");
    expect(sets(duckdbDialect, ["a", "b"])).toContain("GROUPING(a, b)");
  });

  it("writes date literals of the column's own type, with whole-day upper bounds as the next day", () => {
    expect(bigqueryDialect.dateCompare("d", ">=", "2026-01-01", "DATE")).toBe("d >= DATE '2026-01-01'");
    expect(bigqueryDialect.dateCompare("d", "<=", "2026-01-31", "DATE")).toBe("d < DATE '2026-02-01'");
    expect(bigqueryDialect.dateCompare("d", "<=", "2024-02-28", "DATETIME")).toBe("d < DATETIME '2024-02-29'");
    expect(bigqueryDialect.dateCompare("d", "<=", "2026-12-31", "TIMESTAMP")).toBe("d < TIMESTAMP '2027-01-01'");
    expect(bigqueryDialect.dateCompare("d", ">", "2026-01-01T10:30:00", "TIMESTAMP")).toBe("d > TIMESTAMP '2026-01-01 10:30:00'");
    expect(bigqueryDialect.dateCompare("d", "<=", "2026-01-01T10:30:00", "DATE")).toBe("d <= DATE '2026-01-01'");
    expect(bigqueryDialect.dateCompare("d", "<", "2026-01-31T12:00:00", "DATE")).toBe("d < DATE '2026-02-01'");
    expect(bigqueryDialect.dateCompare("d", ">=", "2026-01-31T12:00:00", "DATE")).toBe("d >= DATE '2026-02-01'");
    expect(bigqueryDialect.dateCompare("d", ">=", "2026-01-31T00:00:00", "DATE")).toBe("d >= DATE '2026-01-31'");
    expect(() => bigqueryDialect.dateCompare("d", ">=", "next tuesday", "DATE")).toThrow(/ISO date/);
    expect(() => bigqueryDialect.dateCompare("d", ">=", "2026-02-31", "DATE")).toThrow(/valid ISO date/);
    expect(() => bigqueryDialect.dateCompare("d", "<=", "2026-02-31", "DATE")).toThrow(/valid ISO date/);
  });

  it("moves dates by days or months in their own type", () => {
    expect(bigqueryDialect.addInterval("x", 7, "DAY", "DATE")).toBe("DATE_ADD(x, INTERVAL 7 DAY)");
    expect(bigqueryDialect.addInterval("x", 12, "MONTH", "DATETIME")).toBe("DATETIME_ADD(x, INTERVAL 12 MONTH)");
    expect(bigqueryDialect.addInterval("x", 1, "DAY", "TIMESTAMP")).toBe("TIMESTAMP_ADD(x, INTERVAL 1 DAY)");
    expect(bigqueryDialect.addInterval("x", 12, "MONTH", "TIMESTAMP")).toBe("TIMESTAMP(DATETIME_ADD(DATETIME(x), INTERVAL 12 MONTH))");
  });
});

describe("date buckets on DATE, DATETIME and TIMESTAMP columns", () => {
  const bucket = (fieldId: string, granularity: NonNullable<QuerySpec["dimensions"][number]["granularity"]>, calendar?: SqlSource["calendar"]) =>
    buildQuery({ dimensions: [{ fieldId, granularity }], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] }, { ...source, calendar });

  it("truncates with the column first and the unit second, always to a DATE", () => {
    expect(bucket("order_date", "month")).toMatchInlineSnapshot(`"SELECT DATE_TRUNC(\`order_date\`, MONTH) AS d0, COUNT(*) AS m0 FROM \`my-project.sales.orders\` GROUP BY DATE_TRUNC(\`order_date\`, MONTH) ORDER BY d0 ASC NULLS LAST"`);
    expect(bucket("created_at", "month")).toMatchInlineSnapshot(`"SELECT DATE_TRUNC(DATE(\`created_at\`), MONTH) AS d0, COUNT(*) AS m0 FROM \`my-project.sales.orders\` GROUP BY DATE_TRUNC(DATE(\`created_at\`), MONTH) ORDER BY d0 ASC NULLS LAST"`);
    expect(bucket("shipped_at", "day")).toMatchInlineSnapshot(`"SELECT DATE(\`shipped_at\`) AS d0, COUNT(*) AS m0 FROM \`my-project.sales.orders\` GROUP BY DATE(\`shipped_at\`) ORDER BY d0 ASC NULLS LAST"`);
  });

  it("never reads an inherited property as a week start", () => {
    const bogus = { weekStart: "toString" } as unknown as SqlSource["calendar"];
    expect(bucket("order_date", "week", bogus)).toContain("WEEK(MONDAY)");
    expect(buildQuery({ dimensions: [{ fieldId: "order_date", granularity: "week" }], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] }, { ...source, dialect: duckdbDialect, calendar: bogus })).not.toContain("function");
  });

  it("uses BigQuery's own week starts and shifts fiscal years by months", () => {
    expect(bucket("order_date", "week")).toMatchInlineSnapshot(`"SELECT DATE_TRUNC(\`order_date\`, WEEK(MONDAY)) AS d0, COUNT(*) AS m0 FROM \`my-project.sales.orders\` GROUP BY DATE_TRUNC(\`order_date\`, WEEK(MONDAY)) ORDER BY d0 ASC NULLS LAST"`);
    expect(bucket("created_at", "week", { weekStart: "sunday" })).toMatchInlineSnapshot(`"SELECT DATE_TRUNC(DATE(\`created_at\`), WEEK(SUNDAY)) AS d0, COUNT(*) AS m0 FROM \`my-project.sales.orders\` GROUP BY DATE_TRUNC(DATE(\`created_at\`), WEEK(SUNDAY)) ORDER BY d0 ASC NULLS LAST"`);
    expect(bucket("order_date", "fiscalYear", { fiscalYearStartMonth: 7 })).toMatchInlineSnapshot(`"SELECT DATE_ADD(DATE_TRUNC(DATE_SUB(\`order_date\`, INTERVAL 6 MONTH), YEAR), INTERVAL 6 MONTH) AS d0, COUNT(*) AS m0 FROM \`my-project.sales.orders\` GROUP BY DATE_ADD(DATE_TRUNC(DATE_SUB(\`order_date\`, INTERVAL 6 MONTH), YEAR), INTERVAL 6 MONTH) ORDER BY d0 ASC NULLS LAST"`);
    expect(bucket("order_date", "fiscalQuarter", { fiscalYearStartMonth: 2 })).toMatchInlineSnapshot(`"SELECT DATE_ADD(DATE_TRUNC(DATE_SUB(\`order_date\`, INTERVAL 1 MONTH), QUARTER), INTERVAL 1 MONTH) AS d0, COUNT(*) AS m0 FROM \`my-project.sales.orders\` GROUP BY DATE_ADD(DATE_TRUNC(DATE_SUB(\`order_date\`, INTERVAL 1 MONTH), QUARTER), INTERVAL 1 MONTH) ORDER BY d0 ASC NULLS LAST"`);
  });

  it("filters a bucket with DATE literals and a raw column with literals of its own type", () => {
    const range = (fieldId: string, granularity?: "month") =>
      filterExpr({ kind: "range", dimension: { fieldId, ...(granularity && { granularity }) }, from: "2026-01-01", to: "2026-03-31" }, source);
    expect(range("order_date")).toMatchInlineSnapshot(`"\`order_date\` >= DATE '2026-01-01' AND \`order_date\` < DATE '2026-04-01'"`);
    expect(range("created_at")).toMatchInlineSnapshot(`"\`created_at\` >= TIMESTAMP '2026-01-01' AND \`created_at\` < TIMESTAMP '2026-04-01'"`);
    expect(range("shipped_at")).toMatchInlineSnapshot(`"\`shipped_at\` >= DATETIME '2026-01-01' AND \`shipped_at\` < DATETIME '2026-04-01'"`);
    expect(range("created_at", "month")).toMatchInlineSnapshot(`"DATE_TRUNC(DATE(\`created_at\`), MONTH) >= DATE '2026-01-01' AND DATE_TRUNC(DATE(\`created_at\`), MONTH) < DATE '2026-04-01'"`);
  });
});

describe("chart and control queries", () => {
  it("scorecard: one aggregate with fixed date literals (no CURRENT_DATE)", () => {
    const card = widget("scorecard", { metrics: [{ fieldId: "revenue", agg: "sum" }] }, { dateRange: { kind: "relative", preset: "last7" } });
    const plan = planWidget({ widget: card, source, calendar: { fiscalYearStartMonth: 1, weekStart: "monday", timeZone: "UTC" }, interaction: NO_INTERACTION, today: TODAY });
    expect(plan.kind).toBe("ready");
    if (plan.kind !== "ready") return;
    expect(plan.queries.main).toMatchInlineSnapshot(`"SELECT SUM(\`revenue\`) AS m0 FROM \`my-project.sales.orders\` WHERE \`order_date\` >= DATE '2026-11-28' AND \`order_date\` < DATE '2026-12-05'"`);
    expect(plan.queries.main).not.toMatch(/CURRENT_/);
  });

  it("scorecard compared with the same 7 days last year: two queries, each scanning only its own 7 days", () => {
    const card = widget("scorecard", { metrics: [{ fieldId: "revenue", agg: "sum" }] }, { comparison: "previousYear" });
    const filters = dateControlFilter("order_date", "2026-11-27", "2026-12-03");
    const { queries } = buildChartQueryBundle({ ...card, query: { ...card.query } }, source, { filters, drill: {} }, { today: TODAY });
    expect(queries?.main).toMatchInlineSnapshot(`"SELECT SUM(\`revenue\`) AS m0 FROM \`my-project.sales.orders\` WHERE \`order_date\` >= DATE '2026-11-27' AND \`order_date\` < DATE '2026-12-04'"`);
    expect(queries?.comparison).toMatchInlineSnapshot(`"SELECT SUM(\`revenue\`) AS m0 FROM \`my-project.sales.orders\` WHERE \`order_date\` >= DATE '2025-11-27' AND \`order_date\` < DATE '2025-12-04'"`);
  });

  it("this fiscal year so far compared with the whole previous fiscal year", () => {
    const card = widget("scorecard", { metrics: [{ fieldId: "revenue", agg: "sum" }] }, { comparison: "previousFullYear" });
    const filters = dateControlFilter("order_date", "2026-07-01", "2026-12-07");
    const { queries } = buildChartQueryBundle(card, source, { filters, drill: {} }, { today: TODAY, calendar: { fiscalYearStartMonth: 7 } });
    expect(queries?.main).toMatchInlineSnapshot(`"SELECT SUM(\`revenue\`) AS m0 FROM \`my-project.sales.orders\` WHERE \`order_date\` >= DATE '2026-07-01' AND \`order_date\` < DATE '2026-12-08'"`);
    expect(queries?.comparison).toMatchInlineSnapshot(`"SELECT SUM(\`revenue\`) AS m0 FROM \`my-project.sales.orders\` WHERE \`order_date\` >= DATE '2025-07-01' AND \`order_date\` < DATE '2026-07-01'"`);
  });

  it("bar: top regions by revenue, with an IN filter written in sorted order", () => {
    const bar = widget("bar", { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "revenue", agg: "sum" }], limit: 10 });
    const filters: FilterState = {
      ctl_channel: { dataSourceId: "ds_bq", sourceWidgetId: "ctl_channel", clause: { kind: "in", dimension: { fieldId: "channel" }, values: ["web", "Retail", "app", null] } },
    };
    const forward = buildChartQueryBundle(bar, source, { filters, drill: {} }).queries?.main;
    const reversed = buildChartQueryBundle(bar, source, {
      filters: { ctl_channel: { dataSourceId: "ds_bq", sourceWidgetId: "ctl_channel", clause: { kind: "in", dimension: { fieldId: "channel" }, values: [null, "app", "Retail", "web"] } } },
      drill: {},
    }).queries?.main;
    expect(forward).toMatchInlineSnapshot(`"SELECT \`region\` AS d0, SUM(\`revenue\`) AS m0 FROM \`my-project.sales.orders\` WHERE (\`channel\` IN ('Retail', 'app', 'web') OR \`channel\` IS NULL) GROUP BY \`region\` ORDER BY m0 DESC NULLS LAST, d0 ASC NULLS LAST LIMIT 10"`);
    expect(reversed).toBe(forward);
  });

  it("bar with a breakdown: CTEs without MATERIALIZED, QUALIFY after WHERE TRUE", () => {
    const spec: QuerySpec = {
      dimensions: [{ fieldId: "region" }, { fieldId: "channel" }],
      metrics: [{ fieldId: "units", agg: "sum" }],
      filters: [],
      sort: [],
      limit: 5,
      breakdownLimit: 3,
      breakdownOthers: true,
    };
    const sql = buildBreakdownQuery(spec, source);
    expect(sql).toMatchInlineSnapshot(`"WITH bd_g AS (SELECT \`region\` AS __d0, \`channel\` AS __d1, SUM(\`units\`) AS __m0 FROM \`my-project.sales.orders\`  GROUP BY \`region\`, \`channel\`), bd_cats AS (SELECT __d0, ROW_NUMBER() OVER (ORDER BY __c0 DESC NULLS LAST, __d0 ASC NULLS LAST) AS __crk FROM (SELECT __d0, SUM(bd_g.__m0) AS __c0 FROM bd_g GROUP BY __d0) WHERE TRUE QUALIFY __crk <= 5), bd_top AS (SELECT __d1, ROW_NUMBER() OVER (ORDER BY __v DESC NULLS LAST, __d1 ASC NULLS LAST) AS __brk FROM (SELECT bd_g.__d1 AS __d1, SUM(bd_g.__m0) AS __v FROM bd_g JOIN bd_cats ON bd_g.__d0 IS NOT DISTINCT FROM bd_cats.__d0 GROUP BY bd_g.__d1) WHERE TRUE QUALIFY __brk <= 3) SELECT bd_cats.__d0 AS d0, bd_top.__d1 AS d1, CASE WHEN bd_top.__brk IS NULL THEN SUM(bd_g.__m0) ELSE ANY_VALUE(bd_g.__m0) END AS m0, bd_top.__brk IS NULL AS other FROM bd_g JOIN bd_cats ON bd_g.__d0 IS NOT DISTINCT FROM bd_cats.__d0 LEFT JOIN bd_top ON bd_g.__d1 IS NOT DISTINCT FROM bd_top.__d1 GROUP BY bd_cats.__d0, bd_cats.__crk, bd_top.__d1, bd_top.__brk ORDER BY bd_cats.__crk, bd_top.__brk NULLS LAST"`);
    expect(sql).not.toMatch(/MATERIALIZED/);
  });

  it("line: revenue by month of a TIMESTAMP column", () => {
    const line = widget("line", { dimensions: [{ fieldId: "created_at", granularity: "month" }], metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "units", agg: "avg" }] });
    expect(buildChartQueryBundle(line, source, NO_INTERACTION).queries?.main).toMatchInlineSnapshot(`"SELECT DATE_TRUNC(DATE(\`created_at\`), MONTH) AS d0, SUM(\`revenue\`) AS m0, AVG(\`units\`) AS m1 FROM \`my-project.sales.orders\` GROUP BY DATE_TRUNC(DATE(\`created_at\`), MONTH) ORDER BY d0 ASC NULLS LAST"`);
  });

  it("table: a paged table with totals and its row count", () => {
    const table = widget(
      "table",
      { dimensions: [{ fieldId: "region" }, { fieldId: "channel" }], metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "units", agg: "count_distinct" }] },
      { style: { showTotals: true, pageSize: 25 } } as Partial<DataWidget>,
    );
    const { queries } = buildChartQueryBundle(table, source, { ...NO_INTERACTION, tablePage: 2 });
    expect(queries?.main).toMatchInlineSnapshot(`"SELECT \`region\` AS d0, \`channel\` AS d1, SUM(\`revenue\`) AS m0, COUNT(DISTINCT \`units\`) AS m1, COUNT(*) OVER () AS __rows FROM \`my-project.sales.orders\` GROUP BY \`region\`, \`channel\` ORDER BY m0 DESC NULLS LAST, d0 ASC NULLS LAST, d1 ASC NULLS LAST LIMIT 25 OFFSET 50"`);
    expect(queries?.totals).toMatchInlineSnapshot(`"SELECT SUM(\`revenue\`) AS m0, COUNT(DISTINCT \`units\`) AS m1 FROM \`my-project.sales.orders\`"`);
    expect(queries?.rowCount).toMatchInlineSnapshot(`"SELECT COUNT(*) AS n FROM (SELECT \`region\` AS d0, \`channel\` AS d1 FROM \`my-project.sales.orders\` GROUP BY \`region\`, \`channel\` ORDER BY d0 ASC NULLS LAST, d1 ASC NULLS LAST)"`);
  });

  it("table compared with the previous period: a LEFT JOIN aligned on DATE_ADD", () => {
    const spec: QuerySpec = { dimensions: [{ fieldId: "order_date", granularity: "day" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] };
    const cur = [{ kind: "range" as const, dimension: { fieldId: "order_date" }, from: "2026-11-27", to: "2026-12-03" }];
    const prev = [{ kind: "range" as const, dimension: { fieldId: "order_date" }, from: "2026-11-20", to: "2026-11-26" }];
    expect(buildTableComparisonQuery(spec, source, cur, prev, { fieldId: "order_date", offset: { days: -7 } })).toMatchInlineSnapshot(`"WITH __cur AS (SELECT \`order_date\` AS d0, SUM(\`revenue\`) AS m0 FROM \`my-project.sales.orders\` WHERE \`order_date\` >= DATE '2026-11-27' AND \`order_date\` < DATE '2026-12-04' GROUP BY \`order_date\`), __prev AS (SELECT \`order_date\` AS d0, SUM(\`revenue\`) AS m0 FROM \`my-project.sales.orders\` WHERE \`order_date\` >= DATE '2026-11-20' AND \`order_date\` < DATE '2026-11-27' GROUP BY \`order_date\`) SELECT __cur.d0 AS d0, __cur.m0 AS m0, __prev.m0 AS m0_prev, (CAST(__cur.m0 AS FLOAT64) - CAST(__prev.m0 AS FLOAT64)) AS m0_delta, CASE WHEN __cur.m0 IS NULL OR __prev.m0 IS NULL OR __prev.m0 = 0 THEN NULL ELSE (CAST(__cur.m0 AS FLOAT64) - CAST(__prev.m0 AS FLOAT64)) / ABS(CAST(__prev.m0 AS FLOAT64)) END AS m0_pct FROM __cur LEFT JOIN __prev ON __cur.d0 IS NOT DISTINCT FROM DATE_ADD(__prev.d0, INTERVAL 7 DAY) ORDER BY d0 ASC NULLS LAST"`);
  });

  it("pie: top slices and one Other row", () => {
    const pie = widget("pie", { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "revenue", agg: "sum" }], limit: 6 });
    expect(buildChartQueryBundle(pie, source, NO_INTERACTION).queries?.main).toMatchInlineSnapshot(
      `"WITH pie_g AS (SELECT \`region\` AS d0, SUM(\`revenue\`) AS m0 FROM \`my-project.sales.orders\` GROUP BY \`region\` ORDER BY m0 DESC NULLS LAST, d0 ASC NULLS LAST), pie_r AS (SELECT d0 AS __d0, m0 AS __m0, ROW_NUMBER() OVER (ORDER BY m0 DESC, d0 ASC NULLS LAST) AS __rk FROM pie_g WHERE m0 > 0) SELECT CASE WHEN __rk <= 6 THEN __d0 END AS d0, SUM(__m0) AS m0, __rk > 6 AS other FROM pie_r GROUP BY 1, 3 ORDER BY other ASC, m0 DESC NULLS LAST, d0 ASC NULLS LAST"`,
    );
  });

  it("dropdown: distinct values, cascading on other filters, and server-side search", () => {
    const dropdown = widget("dropdown", { dimensions: [{ fieldId: "region" }] });
    const filters = dateControlFilter("created_at", "2026-01-01", "2026-06-30");
    expect(buildControlOptionsQuery(dropdown, source, filters)).toMatchInlineSnapshot(`"SELECT \`region\` AS value, COUNT(*) AS count FROM \`my-project.sales.orders\` WHERE \`created_at\` >= TIMESTAMP '2026-01-01' AND \`created_at\` < TIMESTAMP '2026-07-01' GROUP BY \`region\` ORDER BY count DESC, value ASC NULLS LAST LIMIT 500"`);
    expect(buildOptionsSearchQuery({ fieldId: "region" }, source, "50%_off", 500)).toMatchInlineSnapshot(`"SELECT \`region\` AS value, COUNT(*) AS count FROM \`my-project.sales.orders\` WHERE LOWER(CAST(\`region\` AS STRING)) LIKE '%50\\\\%\\\\_off%' GROUP BY \`region\` ORDER BY count DESC, value ASC NULLS LAST LIMIT 500"`);
  });

  it("date range control: min and max bounds", () => {
    const control = widget("daterange", { dimensions: [{ fieldId: "shipped_at" }] });
    expect(planControlQuery(control, source, {})).toMatchInlineSnapshot(`"SELECT MIN(\`shipped_at\`) AS min, MAX(\`shipped_at\`) AS max FROM \`my-project.sales.orders\`"`);
    expect(buildRangeQuery({ fieldId: "order_date" }, source)).toMatchInlineSnapshot(`"SELECT MIN(\`order_date\`) AS min, MAX(\`order_date\`) AS max FROM \`my-project.sales.orders\`"`);
  });

  it("saved filters: case-insensitive LIKE without ILIKE or ESCAPE, REGEXP_CONTAINS, and typed date bounds", () => {
    const saved: SavedFilter = {
      id: "sf",
      name: "Saved",
      dataSourceId: "ds_bq",
      mode: "include",
      match: "all",
      conditions: [
        { fieldId: "region", op: "contains", value: "north" },
        { fieldId: "channel", op: "startsWith", value: "it's" },
        { fieldId: "channel", op: "regex", value: "^(web|app)$" },
        { fieldId: "shipped_at", op: "between", value: "2026-01-01", to: "2026-01-31" },
        { fieldId: "created_at", op: "gt", value: "2026-01-01T08:00:00" },
      ],
    } as SavedFilter;
    expect(filterExpr(savedFilterPredicate(saved), source)).toMatchInlineSnapshot(`"COALESCE((LOWER(CAST(\`region\` AS STRING)) LIKE '%north%' AND LOWER(CAST(\`channel\` AS STRING)) LIKE 'it\\'s%' AND REGEXP_CONTAINS(CAST(\`channel\` AS STRING), '^(web|app)$') AND (\`shipped_at\` >= DATETIME '2026-01-01' AND \`shipped_at\` < DATETIME '2026-02-01') AND \`created_at\` > TIMESTAMP '2026-01-01 08:00:00'), FALSE)"`);
  });
});

describe("formulas", () => {
  const compile = (formula: string) => compileFormula(formula, fields, { dialect: bigqueryDialect }).sql;

  it("skips NULLs in greatest and least as DuckDB does, and takes one argument as itself", () => {
    expect(compile("greatest([revenue], [units])")).toMatchInlineSnapshot(`"GREATEST(COALESCE(\`revenue\`, \`units\`), COALESCE(\`units\`, \`revenue\`))"`);
    expect(compile("least([revenue], [units], 0)")).toMatchInlineSnapshot(`"LEAST(COALESCE(\`revenue\`, \`units\`, CAST(0 AS FLOAT64)), COALESCE(\`units\`, \`revenue\`, CAST(0 AS FLOAT64)), COALESCE(CAST(0 AS FLOAT64), \`revenue\`, \`units\`))"`);
    expect(compile("greatest([revenue])")).toMatchInlineSnapshot(`"(\`revenue\`)"`);
    // DuckDB's own GREATEST already skips NULLs: unchanged.
    expect(compileFormula("greatest([revenue], [units])", fields).sql).toBe('greatest("revenue", "units")');
  });

  it("writes conditional aggregates as COUNTIF and SUM(IF …) instead of FILTER (WHERE …)", () => {
    expect(compile('countIf([region] = "North")')).toMatchInlineSnapshot(`"CAST(COUNTIF((CAST(\`region\` AS STRING) = 'North')) AS FLOAT64)"`);
    expect(compile("sumIf([revenue], [units] > 2)")).toMatchInlineSnapshot(`"SUM(IF((\`units\` > CAST(2 AS FLOAT64)), \`revenue\`, NULL))"`);
    expect(compile("avgIf([revenue], [units] > 2)")).toMatchInlineSnapshot(`"AVG(IF((\`units\` > CAST(2 AS FLOAT64)), \`revenue\`, NULL))"`);
    expect(compileFormula("countIf([units] > 2)", fields).sql).toBe("CAST(COUNT(*) FILTER (WHERE (\"units\" > CAST(2 AS DOUBLE))) AS DOUBLE)");
  });

  it("turns DATE and DATETIME columns into TIMESTAMPs inside formulas, and casts with GoogleSQL types", () => {
    // NULL where DuckDB gives NaN or Infinity, which results show as empty, instead of failing the query.
    expect(compile("power([revenue], 0.5)")).toBe("SAFE.POWER(`revenue`, CAST(0.5 AS FLOAT64))");
    expect(compile("dateDiff([order_date], [created_at], \"day\")")).toMatchInlineSnapshot(`"DATETIME_DIFF(DATETIME(\`created_at\`), DATETIME(TIMESTAMP(\`order_date\`)), DAY)"`);
    expect(compile("dateDiff([created_at], [shipped_at], \"hour\")")).toMatchInlineSnapshot(`"DATETIME_DIFF(DATETIME(TIMESTAMP(\`shipped_at\`)), DATETIME(\`created_at\`), HOUR)"`);
    expect(compile("concat([region], \" - \", [channel])")).toMatchInlineSnapshot(`"CONCAT(COALESCE(CAST(\`region\` AS STRING), ''), COALESCE(' - ', ''), COALESCE(CAST(\`channel\` AS STRING), ''))"`);
    expect(compile("dateAdd([order_date], 2, \"week\")")).toMatchInlineSnapshot(`"TIMESTAMP_ADD(TIMESTAMP(\`order_date\`), INTERVAL ((CAST(TRUNC(CAST(CAST(2 AS FLOAT64) AS FLOAT64)) AS INT64)) * 7) DAY)"`);
    expect(compile("dateAdd([created_at], 1, \"month\")")).toMatchInlineSnapshot(`"TIMESTAMP(DATETIME_ADD(DATETIME(\`created_at\`), INTERVAL CAST(TRUNC(CAST(CAST(1 AS FLOAT64) AS FLOAT64)) AS INT64) MONTH))"`);
    expect(compile("number(text([units]))")).toMatchInlineSnapshot(
      `"SAFE_CAST(NULLIF(REGEXP_REPLACE(CAST(\`units\` + 0 AS STRING), r'\\.0$|^[-+]?(?i:inf|nan)$', ''), '') AS FLOAT64)"`,
    );
    expect(compile("text([created_at])")).toBe("CAST(DATETIME(`created_at`) AS STRING)");
    expect(compile("number([units] > 2)")).toBe("CAST(CAST((`units` > CAST(2 AS FLOAT64)) AS INT64) AS FLOAT64)");
    expect(compile("trim([region])")).toBe("TRIM(CAST(`region` AS STRING), ' ')");
    expect(compile("left([region], 3)")).toMatchInlineSnapshot(`"LEFT(CAST(\`region\` AS STRING), CAST(TRUNC(CAST(CAST(3 AS FLOAT64) AS FLOAT64)) AS INT64))"`);
  });

  it("rounds x * 10^digits for digits known while compiling, as local sources do, and with BigQuery's own ROUND for digits from a field", () => {
    expect(compile("round([revenue], 2)")).toBe("(round(`revenue` * CAST(1e2 AS FLOAT64)) / CAST(1e2 AS FLOAT64))");
    expect(compile("round([revenue], [units])")).toMatchInlineSnapshot(`"round(\`revenue\`, CAST(CAST(TRUNC(CAST(\`units\` AS FLOAT64)) AS INT64) AS INT64))"`);
  });

  it("fails at compile time, with a message, for what BigQuery can't run yet", () => {
    expect(() => compile("median([revenue])")).toThrow(/Median isn't available on BigQuery sources yet/);
    expect(() => compile("percentile([revenue], 0.9)")).toThrow(/Percentile isn't available on BigQuery sources yet/);
    expect(() => compile("[revenue] % 2")).toThrow(/% isn't available on BigQuery/);
    expect(() => compile("today()")).toThrow(/today\(\) isn't available on BigQuery/);
    // DuckDB is unchanged.
    expect(compileFormula("median([revenue])", fields).sql).toBe('MEDIAN("revenue")');
  });

  it("a median metric fails the widget's plan with the same message", () => {
    const withMedian: Field[] = [...fields, { id: "med", sourceName: "med", name: "Median revenue", type: "number", role: "metric", formula: "median([revenue])" }];
    const card = widget("scorecard", { metrics: [{ fieldId: "med" }] });
    const plan = planWidget({ widget: card, source: { ...source, fields: withMedian }, calendar: { fiscalYearStartMonth: 1, weekStart: "monday", timeZone: "UTC" }, interaction: NO_INTERACTION, today: TODAY });
    expect(plan).toEqual({ kind: "error", message: expect.stringMatching(/Median isn't available on BigQuery sources yet/) });
  });
});

describe("pivot and heatmap grouping sets", () => {
  it("replace multi-argument GROUPING with a sum of one-argument calls", () => {
    const simplePivot = buildPivotQuery(
      { dimensions: [{ fieldId: "region" }, { fieldId: "channel" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [], pivotColumns: 1 } as QuerySpec,
      source,
    );
    expect(simplePivot).toContain("pv_base AS (SELECT");
    expect(simplePivot).not.toContain("pv_g");
    expect(simplePivot).not.toContain("GROUPING SETS");
    expect(simplePivot).toContain("TO_JSON_STRING(pv_rows.__r0) = TO_JSON_STRING(pv_cc.__r0)");
    expect(simplePivot).not.toMatch(/MATERIALIZED/);
    const nestedPivot = buildPivotQuery(
      { dimensions: [{ fieldId: "region" }, { fieldId: "channel" }, { fieldId: "order_date" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [], pivotColumns: 1, limit: 100 } as QuerySpec,
      source,
    );
    expect(nestedPivot).toContain("pv_base AS (SELECT");
    expect(nestedPivot).not.toContain("pv_g");
    expect(nestedPivot).toContain("(GROUPING(__b0) * 2 + GROUPING(__b1)) AS __gid");
    const distinctPivot = buildPivotQuery(
      { dimensions: [{ fieldId: "region" }, { fieldId: "channel" }], metrics: [{ fieldId: "units", agg: "count_distinct" }], filters: [], sort: [], pivotColumns: 1 } as QuerySpec,
      source,
    );
    expect(distinctPivot).not.toContain("pv_base");
    expect(distinctPivot).toContain("(GROUPING(`region`) * 2 + GROUPING(`channel`)) AS __gid");
    const heatmap = buildHeatmapQuery(
      { dimensions: [{ fieldId: "region" }, { fieldId: "channel" }], metrics: [{ fieldId: "units", agg: "count_distinct" }], filters: [], sort: [] },
      source,
    );
    expect(heatmap).toContain("(GROUPING(`region`) * 2 + GROUPING(`channel`)) AS __gid");
  });
});
