import { describe, expect, it } from "bun:test";
import type { DataWidget, Field } from "../../src/document/types";
import { bigqueryDialect, postgresDialect } from "../../src/query/dialect";
import { mysqlDialect } from "../../src/query/mysqlDialect";
import { sqlserverDialect } from "../../src/query/sqlserverDialect";
import type { SqlSource } from "../../src/query/sql";
import { buildChartQueryBundle } from "../../src/query/widgetQueryBundle";
import { coalesceLiveSql, parseSimpleAggregate, rewriteComparisonTable, type CoalesceOptions } from "./coalesce";

const fields: Field[] = [
  { id: "event_ts", sourceName: "event_ts", name: "Event TS", type: "date", role: "dimension", nativeType: "TIMESTAMP" },
  { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" },
  { id: "campaign", sourceName: "campaign", name: "Campaign", type: "text", role: "dimension" },
  { id: "customer_id", sourceName: "customer_id", name: "Customer", type: "text", role: "dimension" },
  { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric" },
  { id: "units", sourceName: "units", name: "Units", type: "number", role: "metric" },
  { id: "cost", sourceName: "cost", name: "Cost", type: "number", role: "metric" },
];

const bqSource = { table: "proj.ds.events", fields, dialect: bigqueryDialect };
const pgSource = { table: '"public"."events"', fields, dialect: postgresDialect };
const dateRange = { kind: "fixed" as const, from: "2026-11-16", to: "2026-12-15" };
const emptyInteraction = { filters: {}, drill: {} };

const makeWidget = (id: string, type: DataWidget["type"], query: DataWidget["query"], extra: Partial<DataWidget> = {}): DataWidget => ({
  id,
  type,
  dataSourceId: "ds1",
  layout: { x: 0, y: 0, w: 4, h: 3 },
  style: {},
  query,
  ...extra,
});

describe("coalesceLiveSql", () => {
  it("folds same-WHERE scorecards, sparklines, and time series from 20 statements down to 6 parallel scans", () => {
    const widgets: DataWidget[] = [
      makeWidget("sc_rev", "scorecard", { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] }, {
        dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod", style: { showSparkline: true },
      }),
      makeWidget("sc_units", "scorecard", { dimensions: [], metrics: [{ fieldId: "units", agg: "sum" }], filters: [], sort: [] }, {
        dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod", style: { showSparkline: true },
      }),
      makeWidget("sc_cost", "scorecard", { dimensions: [], metrics: [{ fieldId: "cost", agg: "sum" }], filters: [], sort: [] }, {
        dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod", style: { showSparkline: true },
      }),
      makeWidget("sc_cust", "scorecard", { dimensions: [], metrics: [{ fieldId: "customer_id", agg: "count_distinct" }], filters: [], sort: [] }, {
        dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod", style: { showSparkline: true },
      }),
      makeWidget("ch_ts", "line", {
        dimensions: [{ fieldId: "event_ts", granularity: "day" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "cost", agg: "sum" }],
        filters: [],
        sort: [{ column: "d0", dir: "asc" }],
      }, { dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod" }),
      makeWidget("ch_tbl", "table", {
        dimensions: [{ fieldId: "campaign" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "units", agg: "sum" }],
        filters: [],
        sort: [{ column: "m0", dir: "desc" }],
      }, { dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod", style: { showTotals: true, pageSize: 25 } }),
    ];

    const allSql: string[] = [];
    for (const w of widgets) {
      const bundle = buildChartQueryBundle(w, bqSource, emptyInteraction, { today: "2026-12-16" });
      for (const [k, sql] of Object.entries(bundle.queries ?? {})) {
        if (k !== "rowCount" && typeof sql === "string") allSql.push(sql);
      }
    }
    // 4*4 scorecards + 2 line + 2 table (main + totals) = 20 statements
    expect(allSql.length).toBe(20);

    const plans = coalesceLiveSql(allSql);
    // 1 table.main (rewritten single-scan) + 1 table.totals + 1 cur daily + 1 prev daily + 1 cur scalar + 1 prev scalar = 6 plans
    expect(plans.length).toBe(6);
    expect(plans.flatMap((p) => p.originals).length).toBe(20);

    const curScalar = plans.find((p) => p.originals.length === 4 && p.sql.includes("2026-11-16"));
    expect(curScalar).toBeDefined();
    expect(curScalar!.sql).not.toContain("CASE WHEN");
    const splitCur = curScalar!.split({
      columns: ["__c0", "__c1", "__c2", "__c3"],
      rows: [[1000, 50, 400, 12]],
    });
    expect(splitCur.size).toBe(4);
    const revBundle = buildChartQueryBundle(widgets[0]!, bqSource, emptyInteraction, { today: "2026-12-16" });
    expect(splitCur.get(revBundle.queries!.main!)).toEqual({ columns: ["m0"], rows: [[1000]] });

    // Verify grouped daily split deduplicates shared revenue/cost between sparklines and line chart
    const dailyCurPlan = plans.find((p) => p.originals.length === 5 && p.sql.includes("2026-11-16"));
    expect(dailyCurPlan).toBeDefined();
    const splitDaily = dailyCurPlan!.split({
      columns: ["d0", "__c0", "__c1", "__c2", "__c3"],
      rows: [["2026-11-16", 100, 5, 40, 2]],
    });
    const tsBundle = buildChartQueryBundle(widgets[4]!, bqSource, emptyInteraction, { today: "2026-12-16" });
    expect(splitDaily.get(tsBundle.queries!.main!)).toEqual({
      columns: ["d0", "m0", "m1"],
      rows: [["2026-11-16", 100, 40]],
    });
  });

  it("keeps different WHERE clauses in separate parallel scans rather than merging via OR/CASE", () => {
    const q1 = "SELECT SUM(`revenue`) AS m0 FROM `proj.ds.events` WHERE `region` IN ('APAC') AND `event_ts` >= TIMESTAMP '2026-11-16' AND `event_ts` < TIMESTAMP '2026-12-16'";
    const q2 = "SELECT SUM(`revenue`) AS m0 FROM `proj.ds.events` WHERE `region` IN ('APAC') AND `event_ts` >= TIMESTAMP '2026-10-17' AND `event_ts` < TIMESTAMP '2026-11-16'";
    const plans = coalesceLiveSql([q1, q2]);
    expect(plans.length).toBe(2);
    expect(plans.map((p) => p.sql)).toEqual([q1, q2]);
  });

  it("never mixes unfiltered scalar queries with filtered scalar queries", () => {
    const q1 = "SELECT SUM(`revenue`) AS m0 FROM `proj.ds.events`";
    const q2 = "SELECT SUM(`units`) AS m0 FROM `proj.ds.events` WHERE `region` IN ('APAC')";
    const plans = coalesceLiveSql([q1, q2]);
    expect(plans.length).toBe(2);
  });

  it("works identically for PostgreSQL quoted identifiers", () => {
    const w1 = makeWidget("s1", "scorecard", { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] });
    const w2 = makeWidget("s2", "scorecard", { dimensions: [], metrics: [{ fieldId: "units", agg: "avg" }], filters: [], sort: [] });
    const q1 = buildChartQueryBundle(w1, pgSource, emptyInteraction).queries!.main;
    const q2 = buildChartQueryBundle(w2, pgSource, emptyInteraction).queries!.main;
    const plans = coalesceLiveSql([q1, q2]);
    expect(plans.length).toBe(1);
    const out = plans[0]!.split({ columns: ["__c0", "__c1"], rows: [[123, 4.5]] });
    expect(out.get(q1)).toEqual({ columns: ["m0"], rows: [[123]] });
    expect(out.get(q2)).toEqual({ columns: ["m0"], rows: [[4.5]] });
  });

  it("orders merged statements only by columns they select when a widget uses a dimension twice", () => {
    const month = { fieldId: "event_ts", granularity: "month" as const };
    const plansSortedBy = (sort: DataWidget["query"]["sort"]) =>
      coalesceLiveSql(
        ["revenue", "units"].map((fieldId, i) =>
          buildChartQueryBundle(
            makeWidget(`t${i}`, "table", { dimensions: [month, month], metrics: [{ fieldId, agg: "sum" }], filters: [], sort }),
            pgSource,
            emptyInteraction,
          ).queries!.main,
        ),
      );
    const merged = plansSortedBy([]);
    expect(merged.length).toBe(1);
    expect(merged[0]!.sql).toMatch(/ AS d0, SUM\("revenue"\) AS __c0, SUM\("units"\) AS __c1 .* ORDER BY d0 ASC NULLS LAST$/);

    const separate = plansSortedBy([{ column: "d1", dir: "desc" }]);
    expect(separate.length).toBe(2);
    for (const { sql } of separate) expect(sql).toMatch(/ AS d1, .* ORDER BY d1 DESC NULLS LAST, d0 ASC NULLS LAST$/);
  });

  it("leaves complex queries (LIMIT, HAVING, OVER, CTEs, subqueries, metric ORDER BY) untouched", () => {
    expect(parseSimpleAggregate("SELECT `region` AS d0, SUM(`revenue`) AS m0 FROM `p.d.t` GROUP BY `region` ORDER BY m0 DESC LIMIT 10")).toBeNull();
    expect(parseSimpleAggregate("SELECT `region` AS d0, SUM(`revenue`) AS m0, COUNT(*) OVER () AS __rows FROM `p.d.t` GROUP BY `region`")).toBeNull();
    expect(parseSimpleAggregate("WITH x AS (SELECT 1) SELECT SUM(a) AS m0 FROM x")).toBeNull();
    expect(parseSimpleAggregate("SELECT `region` AS d0, SUM(`revenue`) AS m0 FROM `p.d.t` GROUP BY `region` ORDER BY m0 DESC")).toBeNull();
  });

  it("rewrites non-date-aligned comparison tables into a single-scan conditional aggregation", () => {
    const tbl = makeWidget("ch_tbl", "table", {
      dimensions: [{ fieldId: "campaign" }, { fieldId: "region" }],
      metrics: [
        { fieldId: "revenue", agg: "sum" },
        { fieldId: "customer_id", agg: "count_distinct" },
      ],
      filters: [],
      sort: [{ column: "m0", dir: "desc" }],
      limit: 500,
    }, { dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod", style: { showTotals: true, pageSize: 25 } });

    const sql = buildChartQueryBundle(tbl, bqSource, emptyInteraction, { today: "2026-12-16" }).queries!.main;
    const rewritten = rewriteComparisonTable(sql);
    expect(rewritten).not.toBeNull();
    expect(rewritten!).toContain("WITH __agg AS (SELECT `campaign` AS d0, `region` AS d1");
    expect(rewritten!).toContain("HAVING COUNT(CASE WHEN (");
    // COUNT(DISTINCT ...) prev guards empty previous period to NULL to match LEFT JOIN semantics.
    expect(rewritten!).toContain("CASE WHEN COUNT(CASE WHEN (");
    expect(rewritten!).toContain("ELSE NULL END AS m1_prev");
    expect(rewritten!).toContain("LEAST(COUNT(*) OVER (), 500) AS __rows");
    expect(rewritten!).not.toContain("LEFT JOIN");
    expect(rewritten!).not.toContain("IS NOT DISTINCT FROM");
    expect(rewritten!).toContain("LIMIT 25 OFFSET 0");
  });

  it("leaves date-aligned and window-calculated comparison tables untouched", () => {
    const dateTbl = makeWidget("ch_dtbl", "table", {
      dimensions: [{ fieldId: "event_ts", granularity: "day" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [{ column: "d0", dir: "asc" }],
    }, { dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod", style: { pageSize: 25 } });
    const dateSql = buildChartQueryBundle(dateTbl, bqSource, emptyInteraction, { today: "2026-12-16" }).queries!.main;
    expect(rewriteComparisonTable(dateSql)).toBeNull();

    const calcTbl = makeWidget("ch_ctbl", "table", {
      dimensions: [{ fieldId: "campaign" }],
      metrics: [{ fieldId: "revenue", agg: "sum", showAs: "percentOfTotal" }],
      filters: [],
      sort: [{ column: "m0", dir: "desc" }],
    }, { dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod", style: { pageSize: 25 } });
    const calcSql = buildChartQueryBundle(calcTbl, bqSource, emptyInteraction, { today: "2026-12-16" }).queries!.main;
    expect(rewriteComparisonTable(calcSql)).toBeNull();
  });

  it("handles PostgreSQL standard_conforming_strings (ESCAPE '\\') in comparison table rewrites without splitting inside literals", () => {
    const tbl = makeWidget("ch_tbl_pg", "table", {
      dimensions: [{ fieldId: "campaign" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [{ kind: "contains", dimension: { fieldId: "region" }, text: "R AND D" }],
      sort: [{ column: "m0", dir: "desc" }],
    }, { dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod", style: { pageSize: 25 } });
    const sql = buildChartQueryBundle(tbl, pgSource, emptyInteraction, { today: "2026-12-16" }).queries!.main;
    const rewritten = rewriteComparisonTable(sql, { backslashEscapes: false });
    expect(rewritten).not.toBeNull();
    expect(rewritten!).toContain(`ESCAPE '\\'`);
    expect(rewritten!).toContain("R AND D");
    expect(rewritten!).not.toContain("LEFT JOIN");
  });

  it("merges MySQL widgets without reading keywords, quotes or comments inside their text and names", () => {
    const awkward = "it's \\' /* FROM */ -- ) ORDER BY `x` \\";
    const name = "region\\";
    const mysqlSource = { table: "`app`.`events`", fields: fields.map((f) => (f.id === "region" ? { ...f, id: name } : f)), dialect: mysqlDialect };
    const statements = ["revenue", "units"].map((fieldId) =>
      buildChartQueryBundle(
        makeWidget(fieldId, "bar", {
          dimensions: [{ fieldId: name }],
          metrics: [{ fieldId, agg: "sum" }],
          filters: [{ kind: "in", dimension: { fieldId: "campaign" }, values: [awkward] }],
          sort: [{ column: "d0", dir: "asc" }],
        }),
        mysqlSource,
        emptyInteraction,
      ).queries!.main.replace(/ LIMIT \d+$/, ""),
    );
    const plans = coalesceLiveSql(statements, { backslashEscapes: true, plainBackticks: true });
    expect(plans).toHaveLength(1);
    const where = `WHERE \`campaign\` IN (${mysqlDialect.literal(awkward)}) GROUP BY`;
    for (const sql of [...statements, plans[0]!.sql]) expect(sql).toContain(where);
    expect(plans[0]!.sql).toContain("SUM(`revenue`) AS __c0, SUM(`units`) AS __c1");
    const out = plans[0]!.split({ columns: ["d0", "__c0", "__c1"], rows: [["EMEA", 1, 2]] });
    expect(out.get(statements[1]!)).toEqual({ columns: ["d0", "m0"], rows: [["EMEA", 2]] });
  });

  it("merges SQL Server widgets without reading keywords, quotes or comments inside their text and names", () => {
    const awkward = "it's \\' /* FROM */ -- ) ORDER BY [x] ]] é \\";
    const name = "re]gion [FROM ' -- (";
    const sqlserverSource = { table: "[a.b]].c].[ev'ents]", fields: fields.map((f) => (f.id === "region" ? { ...f, id: name } : f)), dialect: sqlserverDialect };
    const statements = ["revenue", "units"].map((fieldId) =>
      buildChartQueryBundle(
        makeWidget(fieldId, "table", {
          dimensions: [{ fieldId: name }],
          metrics: [{ fieldId, agg: "sum" }],
          filters: [{ kind: "in", dimension: { fieldId: "campaign" }, values: [awkward] }],
          sort: [{ column: "d0", dir: "asc" }],
        }),
        sqlserverSource,
        emptyInteraction,
      ).queries!.main,
    );
    const plans = coalesceLiveSql(statements, { backslashEscapes: false, bracketIdentifiers: true });
    expect(plans.map((plan) => plan.sql)).toEqual([
      "SELECT [re]]gion [FROM ' -- (] AS d0, SUM(CAST([revenue] AS FLOAT)) AS __c0, SUM(CAST([units] AS FLOAT)) AS __c1 FROM [a.b]].c].[ev'ents] " +
        `WHERE [campaign] IN (${sqlserverDialect.literal(awkward)}) GROUP BY [re]]gion [FROM ' -- (] ` +
        "ORDER BY IIF([re]]gion [FROM ' -- (] IS NULL, 1, 0), d0 ASC",
    ]);
  });

  it("names every column of a rewritten comparison table, past the tenth metric and in its sort", () => {
    const metrics = Array.from({ length: 11 }, () => ({ fieldId: "revenue", agg: "sum" as const }));
    const tbl = makeWidget("t", "table", { dimensions: [{ fieldId: "campaign" }], metrics, filters: [], sort: [{ column: "m10_prev", dir: "asc" }] }, { dateRangeDimension: "event_ts", dateRange, comparison: "previousPeriod" });
    const rewritten = (source: SqlSource, options: CoalesceOptions) =>
      rewriteComparisonTable(buildChartQueryBundle(tbl, source, emptyInteraction, { today: "2026-12-16" }).queries!.main, options);
    expect(rewritten(bqSource, { backslashEscapes: true })).toContain("m10 AS m10, m10_prev AS m10_prev");
    expect(rewritten({ table: "[dbo].[events]", fields, dialect: sqlserverDialect }, { bracketIdentifiers: true })).toMatch(/ORDER BY IIF\(m10_prev IS NULL, 1, 0\), m10_prev ASC, IIF\(d0 IS NULL, 1, 0\), d0 ASC$/);
  });

  it("refuses to rewrite compound aggregate expressions or unexpected comparison totals columns", () => {
    const compound1 = "SELECT SUM(`revenue`) + (1) AS m0 FROM `p.d.t` WHERE `region` = 'North'";
    const compound2 = "SELECT SUM(`revenue`) + (1) AS m0 FROM `p.d.t` WHERE `region` = 'South'";
    const plans = coalesceLiveSql([compound1, compound2], { backslashEscapes: true });
    expect(plans).toHaveLength(2);
    expect(plans.map((p) => p.sql)).toEqual([compound1, compound2]);

    const bogusTotals =
      "SELECT _cur_0 AS m0, _prv_0 AS m0_prev, _cur_0 - _prv_0 AS m0_delta, 999 AS m0_pct " +
      "FROM (SELECT SUM(`revenue`) AS _cur_0 FROM `p.d.t` WHERE `d` >= '2026-01-01') __c " +
      "CROSS JOIN (SELECT SUM(`revenue`) AS _prv_0 FROM `p.d.t` WHERE `d` < '2026-01-01') __p";
    const totalsPlans = coalesceLiveSql([bogusTotals], { backslashEscapes: true });
    expect(totalsPlans).toHaveLength(1);
    expect(totalsPlans[0]!.sql).toBe(bogusTotals);
  });
});
