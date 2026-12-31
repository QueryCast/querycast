// Runs the shared planner under Bun, so a browser-only dependency creeping in fails here, not in production.
import { describe, expect, it } from "vitest";
import { isLiveSource, type DataSource, type DataWidget, type Field, type QuerySpec } from "../src/document/types";
import { DEFAULT_CALENDAR } from "../src/query/calendar";
import { bigqueryDialect, duckdbDialect, fieldDateKind } from "../src/query/dialect";
import { compileFormula } from "../src/query/formula";
import { buildHeatmapQuery } from "../src/query/heatmapQuery";
import {
  bigQueryTablePath,
  liveQueryCacheKey,
  liveQuerySchemaSignature,
  liveWidgetBaseKey,
  mergeLiveWidgetResults,
  projectWidgetForQuery,
  resolveSourceParameters,
  scopeControlFilters,
  scopeWidgetInteraction,
  selectSparklineOnlyKeys,
  type LiveWidgetQueryRequest,
} from "../src/query/liveProtocol";
import { buildControlOptionsQuery, buildOptionsSearchQuery } from "../src/query/options";
import { buildPivotQuery } from "../src/query/pivotQuery";
import type { QueryResult } from "../src/query/result";
import {
  buildBreakdownQuery,
  buildDistinctValuesQuery,
  buildPieQuery,
  buildQuery,
  buildRangeQuery,
  buildTableComparisonQuery,
  type SqlSource,
} from "../src/query/sql";
import { planControlQuery, planWidget } from "../src/query/widgetData";
import { buildChartQueryBundle, runChartQueryBundle } from "../src/query/widgetQueryBundle";

const fields: Field[] = [
  { id: "order_date", sourceName: "order_date", name: "Order date", type: "date", role: "dimension", nativeType: "DATE" },
  { id: "created_at", sourceName: "created_at", name: "Created at", type: "date", role: "dimension", nativeType: "TIMESTAMP" },
  { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension", nativeType: "STRING" },
  { id: "channel", sourceName: "channel", name: "Channel", type: "text", role: "dimension", nativeType: "STRING" },
  { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", nativeType: "FLOAT64" },
];

const duckSource: SqlSource = { table: "orders", fields, dialect: duckdbDialect };
const bqSource: SqlSource = { table: "my-project.sales.orders", fields, dialect: bigqueryDialect };

describe("server-side query planner import in Bun", () => {
  it("runs without browser globals", () => {
    expect(typeof globalThis.window).toBe("undefined");
    expect(typeof globalThis.document).toBe("undefined");
    expect(fieldDateKind(fields[0]!, bigqueryDialect)).toBe("DATE");
    expect(fieldDateKind(fields[1]!, bigqueryDialect)).toBe("TIMESTAMP");
  });

  it("compiles core SQL builders for both DuckDB and BigQuery", () => {
    const barSpec: QuerySpec = {
      dimensions: [{ fieldId: "region" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [{ kind: "range", dimension: { fieldId: "order_date" }, from: "2026-01-01", to: "2026-01-31" }],
      sort: [],
      limit: 10,
    };

    const duckBar = buildQuery(barSpec, duckSource);
    const bqBar = buildQuery(barSpec, bqSource);
    expect(duckBar).toContain('FROM "orders"');
    expect(duckBar).toContain("TIMESTAMP '2026-01-01'");
    expect(bqBar).toContain("FROM `my-project.sales.orders`");
    expect(bqBar).toContain("DATE '2026-01-01'");
    expect(bqBar).toContain("DATE '2026-02-01'");

    const duckPie = buildPieQuery(barSpec, duckSource, [], 5);
    const bqPie = buildPieQuery(barSpec, bqSource, [], 5);
    expect(duckPie).toContain('FROM "orders"');
    expect(bqPie).toContain("FROM `my-project.sales.orders`");
    expect(bqPie).toContain("__rk > 5 AS other");

    const bdSpec: QuerySpec = {
      dimensions: [{ fieldId: "region" }, { fieldId: "channel" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [],
      limit: 5,
      breakdownLimit: 3,
      breakdownOthers: true,
    };
    expect(buildBreakdownQuery(bdSpec, duckSource)).toContain("AS MATERIALIZED");
    expect(buildBreakdownQuery(bdSpec, bqSource)).not.toContain("MATERIALIZED");

    const cur = [{ kind: "range" as const, dimension: { fieldId: "order_date" }, from: "2026-02-01", to: "2026-02-07" }];
    const prev = [{ kind: "range" as const, dimension: { fieldId: "order_date" }, from: "2026-01-25", to: "2026-01-31" }];
    const cmpSpec: QuerySpec = { dimensions: [{ fieldId: "order_date", granularity: "day" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] };
    expect(buildTableComparisonQuery(cmpSpec, duckSource, cur, prev, { fieldId: "order_date", offset: { days: -7 } })).toContain("INTERVAL 7 DAY");
    expect(buildTableComparisonQuery(cmpSpec, bqSource, cur, prev, { fieldId: "order_date", offset: { days: -7 } })).toContain("DATE_ADD(__prev.d0, INTERVAL 7 DAY)");

    expect(buildDistinctValuesQuery({ fieldId: "region" }, bqSource)).toContain("FROM `my-project.sales.orders`");
    expect(buildRangeQuery({ fieldId: "order_date" }, bqSource)).toBe("SELECT MIN(`order_date`) AS min, MAX(`order_date`) AS max FROM `my-project.sales.orders`");
  });

  it("compiles control options, pivot, heatmap, and formula queries for DuckDB and BigQuery", () => {
    const dropdown: DataWidget = {
      id: "ctl_region",
      type: "dropdown",
      dataSourceId: "ds_1",
      layout: { x: 0, y: 0, w: 4, h: 1 },
      query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
      style: {},
    };
    expect(buildControlOptionsQuery(dropdown, duckSource, {})).toContain('FROM "orders"');
    expect(buildControlOptionsQuery(dropdown, bqSource, {})).toContain("FROM `my-project.sales.orders`");
    expect(buildOptionsSearchQuery({ fieldId: "region" }, duckSource, "north", 50)).toContain("ILIKE");
    expect(buildOptionsSearchQuery({ fieldId: "region" }, bqSource, "north", 50)).toContain("LOWER(CAST(`region` AS STRING)) LIKE");

    const matrixSpec: QuerySpec = {
      dimensions: [{ fieldId: "region" }, { fieldId: "channel" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [],
      pivotColumns: 1,
    };
    const heatmapSpec: QuerySpec = {
      dimensions: [{ fieldId: "region" }, { fieldId: "channel" }],
      metrics: [{ fieldId: "revenue", agg: "count_distinct" }],
      filters: [],
      sort: [],
    };
    expect(buildPivotQuery(matrixSpec, duckSource)).toContain('GROUPING("region", "channel") AS __gid');
    expect(buildPivotQuery(matrixSpec, bqSource)).toContain("pv_base AS (SELECT");
    expect(buildPivotQuery(matrixSpec, bqSource)).not.toContain("pv_g");
    expect(buildHeatmapQuery(heatmapSpec, duckSource)).toContain('GROUPING("region", "channel") AS __gid');
    expect(buildHeatmapQuery(heatmapSpec, bqSource)).toContain("(GROUPING(`region`) * 2 + GROUPING(`channel`)) AS __gid");

    expect(compileFormula("sumIf([revenue], [region] = \"North\")", fields, { dialect: duckdbDialect }).sql).toContain("FILTER (WHERE");
    expect(compileFormula("sumIf([revenue], [region] = \"North\")", fields, { dialect: bigqueryDialect }).sql).toBe(
      "SUM(IF((CAST(`region` AS STRING) = 'North'), `revenue`, NULL))",
    );
  });

  it("imports and runs widgetData, widgetQueryBundle, and liveProtocol cleanly in Bun", async () => {
    const bqDs: DataSource = {
      id: "ds_bq",
      name: "Orders",
      kind: "bigquery",
      fileName: "my-project.sales.orders",
      fields,
      bigquery: { projectId: "my-project", datasetId: "sales", tableId: "orders", billingProjectId: "bi-billing", location: "US" },
      parameters: [{ id: "p_tax", name: "Tax", type: "number", defaultValue: 0.1 }],
    };
    expect(isLiveSource(bqDs)).toBe(true);
    expect(bigQueryTablePath(bqDs.bigquery!)).toBe("my-project.sales.orders");

    const barWidget: DataWidget = {
      id: "w_bar",
      type: "bar",
      dataSourceId: "ds_bq",
      layout: { x: 0, y: 0, w: 12, h: 6 },
      query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
      style: {},
    };
    const barPlan = planWidget({
      widget: barWidget,
      source: bqSource,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      today: "2026-03-15",
    });
    expect(barPlan.kind).toBe("ready");
    if (barPlan.kind !== "ready") throw new Error("expected ready bar plan");
    expect(barPlan.queries.main).toContain("FROM `my-project.sales.orders`");

    const scorecard: DataWidget = {
      id: "w_score",
      type: "scorecard",
      dataSourceId: "ds_bq",
      layout: { x: 0, y: 0, w: 6, h: 4 },
      query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
      style: { showSparkline: true },
    };
    const scorePlan = planWidget({
      widget: scorecard,
      source: bqSource,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      today: "2026-03-15",
    });
    expect(scorePlan.kind).toBe("anchor");
    if (scorePlan.kind !== "anchor") throw new Error("expected anchor plan");
    expect(scorePlan.anchorFieldId).toBe("order_date");
    expect(scorePlan.queries?.main).toContain("SUM(`revenue`)");
    const resolved = scorePlan.resolve(["2026-03-01", "2026-03-15"]);
    expect(resolved.kind).toBe("ready");
    if (resolved.kind !== "ready") throw new Error("expected resolved ready plan");
    expect(resolved.queries.sparkline).toContain("FROM `my-project.sales.orders`");
    expect(resolved.sparklineMeta?.granularity).toBe("day");

    const dropdown: DataWidget = {
      id: "ctl_region",
      type: "dropdown",
      dataSourceId: "ds_bq",
      layout: { x: 0, y: 0, w: 4, h: 1 },
      query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
      style: {},
    };
    const slider: DataWidget = {
      id: "ctl_rev",
      type: "slider",
      dataSourceId: "ds_bq",
      layout: { x: 0, y: 0, w: 4, h: 1 },
      query: { dimensions: [{ fieldId: "revenue" }], metrics: [], filters: [], sort: [] },
      style: {},
    };
    expect(planControlQuery(dropdown, bqSource, {})).toContain("FROM `my-project.sales.orders`");
    expect(planControlQuery(slider, bqSource, {})).toBe("SELECT MIN(`revenue`) AS min, MAX(`revenue`) AS max FROM `my-project.sales.orders`");

    const bundle = buildChartQueryBundle(barWidget, bqSource, { filters: {}, drill: {} });
    expect(bundle.queries).not.toBeNull();
    const result = await runChartQueryBundle(bundle.queries!, async (): Promise<QueryResult> => ({
      columns: ["d0", "m0"],
      rows: [["North", 1200]],
    }));
    expect(result.main.rows).toEqual([["North", 1200]]);

    const scoped = scopeWidgetInteraction(barWidget, {
      filters: {
        other_src: { dataSourceId: "ds_other", sourceWidgetId: "ctl_other", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["East"] } },
        "xf:w_bar": { dataSourceId: "ds_bq", sourceWidgetId: "w_bar", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["North"] } },
        ctl_ch: { dataSourceId: "ds_bq", sourceWidgetId: "ctl_ch", clause: { kind: "in", dimension: { fieldId: "channel" }, values: ["Web"] } },
      },
      drill: { w_other: ["A"] },
    });
    expect(Object.keys(scoped.filters)).toEqual(["ctl_ch"]);
    expect(scoped.drill).toEqual({});
    expect(scopeControlFilters({ ...dropdown, cascadeOptions: false }, scoped.filters)).toEqual({});
    expect(resolveSourceParameters(bqDs, { p_tax: 0.2, unrelated: "ignored" })).toEqual({ p_tax: 0.2 });

    const rev = liveQuerySchemaSignature(bqDs);
    // Cosmetic field edits leave the query-relevant schema signature unchanged.
    const renamedDs: DataSource = {
      ...bqDs,
      fields: bqDs.fields.map((f) => (f.id === "revenue" ? { ...f, name: "Total Revenue", numberFormat: "currency", description: "Gross" } : f)),
    };
    expect(liveQuerySchemaSignature(renamedDs)).toBe(rev);
    // Formula or parameter edits change the signature.
    const formulaDs: DataSource = {
      ...bqDs,
      fields: [...bqDs.fields, { id: "net", sourceName: "", name: "Net", type: "number", role: "metric", formula: "[revenue] * 0.9" }],
    };
    expect(liveQuerySchemaSignature(formulaDs)).not.toBe(rev);

    const baseReq = {
      kind: "widget" as const,
      dataSourceId: "ds_bq",
      sourceRevision: rev,
      widgetId: barWidget.id,
      widget: projectWidgetForQuery(barWidget),
      interaction: scoped,
      today: "2026-03-15",
    };
    const reqA: LiveWidgetQueryRequest = { ...baseReq };
    const reqB: LiveWidgetQueryRequest = {
      today: "2026-03-15",
      interaction: scoped,
      widgetId: barWidget.id,
      widget: projectWidgetForQuery({
        ...barWidget,
        layout: { x: 8, y: 4, w: 20, h: 10 },
        style: { title: "Renamed", color: "#ff0000" },
        query: {
          ...barWidget.query,
          dimensions: barWidget.query.dimensions.map((d) => ({ ...d, label: "Area" })),
          metrics: barWidget.query.metrics.map((m) => ({ ...m, label: "Sales" })),
        },
      }),
      sourceRevision: rev,
      dataSourceId: "ds_bq",
      kind: "widget",
      bypassCache: true,
    };
    expect(liveQueryCacheKey("rep_1", reqA)).toBe(liveQueryCacheKey("rep_1", reqB));
    expect(projectWidgetForQuery({ ...scorecard, style: { title: "KPI", showSparkline: true } }).style).toEqual({ showSparkline: true });

    const histWidget: DataWidget = {
      id: "w_hist",
      type: "histogram",
      dataSourceId: "ds_bq",
      layout: { x: 0, y: 0, w: 24, h: 14 },
      query: { dimensions: [{ fieldId: "revenue" }], metrics: [], filters: [], sort: [] },
      style: { histogramBinCount: 10, histogramDisplay: "overlaid", title: "Dist" },
    };
    expect(projectWidgetForQuery(histWidget).style).toEqual({ histogramBinCount: 10 });
    const histPlan = planWidget({
      widget: histWidget,
      source: bqSource,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      today: "2026-03-15",
    });
    expect(histPlan.kind).toBe("ready");
    expect(histPlan.kind === "ready" ? histPlan.queries.main : "").toContain("FROM `my-project.sales.orders`");

    const boxWidget: DataWidget = {
      id: "w_box",
      type: "boxplot",
      dataSourceId: "ds_bq",
      layout: { x: 0, y: 0, w: 24, h: 14 },
      query: { dimensions: [{ fieldId: "region" }, { fieldId: "revenue" }], metrics: [], filters: [], sort: [] },
      style: { boxplotOutliers: false, horizontal: true },
    };
    expect(projectWidgetForQuery(boxWidget).style).toEqual({ boxplotOutliers: false });
    const boxPlan = planWidget({
      widget: boxWidget,
      source: bqSource,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      today: "2026-03-15",
    });
    expect(boxPlan.kind).toBe("ready");
    expect(boxPlan.kind === "ready" ? boxPlan.queries.main : "").toContain("PERCENTILE_CONT");

    const baseKey = liveWidgetBaseKey(baseReq);
    expect(
      selectSparklineOnlyKeys({
        baseKey,
        snapshotBaseKey: baseKey,
        snapshotUsedSparklineOnlyKeys: false,
        onlyAddsSparkline: true,
        plannedSparkline: true,
        plannedSparklineComparison: true,
      }),
    ).toEqual(["sparkline", "sparklineComparison"]);
    // Subsequent re-render after sparkline settled stays on onlyKeys (no full refetch).
    expect(
      selectSparklineOnlyKeys({
        baseKey,
        snapshotBaseKey: baseKey,
        snapshotUsedSparklineOnlyKeys: true,
        onlyAddsSparkline: false,
        plannedSparkline: true,
        plannedSparklineComparison: false,
      }),
    ).toEqual(["sparkline"]);
    // Fast anchor before main arrived -> undefined (full bundle).
    expect(
      selectSparklineOnlyKeys({
        baseKey,
        snapshotBaseKey: null,
        snapshotUsedSparklineOnlyKeys: false,
        onlyAddsSparkline: false,
        plannedSparkline: true,
        plannedSparklineComparison: false,
      }),
    ).toBeUndefined();
    const merged = mergeLiveWidgetResults(
      { main: { columns: ["m0"], rows: [[1200]] } },
      { sparkline: { columns: ["d0", "m0"], rows: [["2026-03-01", 100]] } },
      ["sparkline"],
    );
    expect(merged).toEqual({
      main: { columns: ["m0"], rows: [[1200]] },
      sparkline: { columns: ["d0", "m0"], rows: [["2026-03-01", 100]] },
    });
  });
});
