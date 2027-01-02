import type { QueryResult } from "./result";
import type { DataWidget, DrillState, FilterClause, FilterState, MetricChoiceState, QuerySpec, TableSortState } from "../document/types";
import { CHART_META, isChartType, pieMaxSlices } from "../widgets/meta";
import { breakdownComparisonSuppression, calculationComparisonSuppression, planComparison, supportsComparison, type ComparisonSpec, type ComparisonStatus } from "./comparisonSpec";
import { toIsoDate } from "./calendar";
import { effectiveSpec } from "./effectiveSpec";
import { buildBoxplotQuery } from "./boxplotQuery";
import { buildHeatmapQuery } from "./heatmapQuery";
import { buildHistogramQuery } from "./histogramQuery";
import { matchNamedPeriod } from "./namedPeriods";
import { buildPivotQuery } from "./pivotQuery";
import type { SavedFilterPredicate } from "./savedFilters";
import { planSparkline, type SparklineMeta } from "./sparkline";
import { buildBreakdownQuery, buildPieQuery, buildQuery, buildRangeQuery, buildRowCountQuery, buildTableComparisonQuery, hasBreakdown, onComparisonAxis, ROW_COUNT_COLUMN, type FilterPredicate, type QueryPage, type SqlSource } from "./sql";
import { activeDateRangeControl, widgetDateClause, type DateRangeAnchors } from "./widgetDateRange";

export type { SparklineMeta } from "./sparkline";

export type ChartQueryBundle<T> = {
  main: T;
  comparison?: T;
  totals?: T;
  /** Only runs for an empty page: otherwise the page's own query returns the count (`ROW_COUNT_COLUMN`). */
  rowCount?: T;
  sparkline?: T;
  sparklineComparison?: T;
};

export type WidgetQueryResults = ChartQueryBundle<QueryResult> | { options: QueryResult };

function buildTotalsQuery(
  widget: DataWidget,
  spec: QuerySpec,
  source: SqlSource,
  extraFilters: readonly FilterPredicate[],
): string | null {
  if (widget.type !== "table" || !widget.style.showTotals || spec.metrics.length === 0) {
    return null;
  }
  return buildQuery(
    { dimensions: [], metrics: spec.metrics, filters: spec.filters, sort: [] },
    source,
    extraFilters,
    undefined,
    spec.dimensions,
  );
}

function tablePageWindow(widget: DataWidget, spec: QuerySpec, tablePage: number | undefined): QueryPage | null {
  const pageSize = widget.type === "table" ? widget.style.pageSize : undefined;
  if (pageSize === undefined) return null;
  const offset = Math.max(0, Math.floor(tablePage ?? 0)) * pageSize;
  // The table's own row limit still caps how many rows can be paged through.
  const limit = spec.limit === undefined ? pageSize : Math.max(0, Math.min(pageSize, spec.limit - offset));
  return { limit, offset };
}

export function buildChartQueryBundle(
  widget: DataWidget,
  baseSource: SqlSource,
  interaction: { filters: FilterState; drill: DrillState; tableSort?: TableSortState; tablePage?: number; metricChoice?: MetricChoiceState },
  anchors: DateRangeAnchors = {},
  savedFilters: readonly SavedFilterPredicate[] = [],
  download = false,
): {
  spec: QuerySpec;
  queries: ChartQueryBundle<string> | null;
  anchorQuery?: string;
  anchorFieldId?: string;
  comparisonStatus: ComparisonStatus;
  sparklineMeta?: SparklineMeta;
} {
  const source = anchors.calendar ? { ...baseSource, calendar: anchors.calendar } : baseSource;
  const { spec, extraFilters } = effectiveSpec(widget, interaction.filters, interaction.drill, interaction.tableSort, interaction.metricChoice);
  const rowLimit = isChartType(widget.type) ? CHART_META[widget.type].rowLimit : null;
  const sqlSpec = rowLimit?.appliedBy === "renderer" ? { ...spec, limit: undefined } : spec;
  // The control's clause replaces the widget date range rather than ANDing with it.
  const control = activeDateRangeControl(widget, source.fields, interaction.filters);
  const clause = widget.dateRange && !control ? widgetDateClause(widget, source.fields, anchors) : null;
  const wantsComparison = widget.comparison !== undefined && supportsComparison(widget.type);
  const dynamicFilters: FilterClause[] = clause ? [...extraFilters, clause] : extraFilters;
  const withSaved = (dynamic: readonly FilterClause[]): readonly FilterPredicate[] =>
    savedFilters.length > 0 ? [...savedFilters, ...dynamic] : dynamic;
  const filters = withSaved(dynamicFilters);
  const page = tablePageWindow(widget, spec, interaction.tablePage);
  const main =
    widget.type === "histogram"
      ? buildHistogramQuery(spec, source, filters, {
          binCount: widget.style.histogramBinCount,
          binWidth: widget.style.histogramBinWidth,
        })
      : widget.type === "boxplot"
        ? buildBoxplotQuery(spec, source, filters, {
            outliers: widget.style.boxplotOutliers ?? (source.dialect === undefined || source.dialect.id === "duckdb"),
          })
        : hasBreakdown(widget.type, spec)
          ? buildBreakdownQuery(spec, source, filters)
          : widget.type === "heatmap"
            ? buildHeatmapQuery(spec, source, filters)
            : widget.type === "pivot"
              ? buildPivotQuery(spec, source, filters, {
                  rowTotals: widget.style.pivotRowTotals !== false,
                  columnTotals: widget.style.pivotColumnTotals !== false,
                  detailOnly: download,
                })
              : widget.type === "pie"
                ? buildPieQuery(spec, source, filters, pieMaxSlices(spec.limit))
                : buildQuery(sqlSpec, source, filters, page ?? undefined);
  if (main === null) return { spec, queries: null, comparisonStatus: { state: "off" } };
  const currentPeriod = control ?? clause;
  const totals = buildTotalsQuery(widget, spec, source, filters);
  const rowCount = page ? buildRowCountQuery(spec, source, filters) : null;
  let comparisonStatus: ComparisonStatus = { state: "off" };
  let comparisonPlan: ComparisonSpec | null = null;
  let comparison: string | null = null;
  if (wantsComparison && widget.comparison) {
    // A named period compares as a custom day span (same number of days before; previous year = same dates a year earlier).
    const customPeriod =
      (!control && widget.dateRange?.kind === "named") ||
      (control?.kind === "range" &&
        matchNamedPeriod(
          { from: toIsoDate(control.from) ?? undefined, to: toIsoDate(control.to) ?? undefined },
          anchors.namedPeriods,
        ) !== null);
    // Saved filters are static (not interaction state), so planComparison never shifts or suppresses on them.
    const plan = planComparison({ mode: widget.comparison, spec: sqlSpec, extraFilters: dynamicFilters, currentPeriod, calendar: anchors.calendar, customPeriod });
    const calculationPaused = calculationComparisonSuppression(spec, source.fields, hasBreakdown(widget.type, spec));
    if ("suppressed" in plan) {
      comparisonStatus = { state: "suppressed", ...plan.suppressed };
    } else if (calculationPaused) {
      comparisonStatus = { state: "suppressed", ...calculationPaused };
    } else if (widget.type === "table") {
      const status: ComparisonStatus = { state: "on", offset: plan.offset, dateFieldId: plan.dateFieldId, current: plan.current, previous: plan.previous };
      if (spec.metrics.length === 0) {
        return {
          spec,
          queries: { main, ...(totals !== null && { totals }), ...(rowCount !== null && { rowCount }) },
          comparisonStatus: status,
        };
      }
      const alignment =
        currentPeriod?.kind === "range"
          ? { fieldId: currentPeriod.dimension.fieldId, offset: plan.offset }
          : undefined;
      const prevFilters = withSaved(plan.extraFilters);
      const compMain = buildTableComparisonQuery(spec, source, filters, prevFilters, alignment, page ?? undefined);
      if (compMain === null) return { spec, queries: null, comparisonStatus: { state: "off" } };
      const compTotals = widget.style.showTotals
        ? buildTableComparisonQuery(
            { dimensions: [], metrics: spec.metrics, filters: spec.filters, sort: [] },
            source,
            filters,
            prevFilters,
            undefined,
            undefined,
            spec.dimensions,
          )
        : null;
      return {
        spec,
        queries: {
          main: compMain,
          ...(compTotals !== null && { totals: compTotals }),
          ...(rowCount !== null && { rowCount }),
        },
        comparisonStatus: status,
      };
    } else {
      const breakdown = hasBreakdown(widget.type, plan.spec);
      const paused = breakdown ? breakdownComparisonSuppression(plan.spec.metrics.length) : null;
      if (paused) {
        comparisonStatus = { state: "suppressed", ...paused };
      } else {
        comparisonPlan = plan;
        const prevFilters = withSaved(plan.extraFilters);
        const dim = plan.spec.dimensions[0];
        // The chart reads a running total through dates, or carries a breakdown series over categories it has no rows
        // in, so it needs the earlier period's other categories, in order.
        const carriesTotals =
          plan.spec.metrics.some((m) => m.showAs === "runningTotal") &&
          (breakdown || source.fields.find((f) => f.id === dim?.fieldId)?.type === "date");
        const alignment = dim && plan.spec.limit !== undefined && !carriesTotals
          ? { fieldId: plan.dateFieldId, offset: plan.offset }
          : undefined;
        if (breakdown) {
          comparison = buildBreakdownQuery(plan.spec, source, prevFilters, filters, alignment);
        } else {
          comparison = buildQuery({ ...plan.spec, limit: undefined }, source, prevFilters);
          if (comparison && dim && alignment) comparison = onComparisonAxis(comparison, main, dim, alignment, source);
        }
        comparisonStatus = { state: "on", offset: plan.offset, dateFieldId: plan.dateFieldId, current: plan.current, previous: plan.previous };
      }
    }
  }

  const withoutSparkline: ChartQueryBundle<string> = {
    main,
    ...(comparison !== null && { comparison }),
    ...(totals !== null && { totals }),
    ...(rowCount !== null && { rowCount }),
  };
  const spark = planSparkline({ widget, spec, source, currentPeriod, filters: dynamicFilters, comparisonPlan, anchors, savedFilters });
  if (spark.kind === "pending") {
    // Only the sparkline needs the date bounds (they pick its bucket size): the value's own queries can run meanwhile.
    return {
      spec,
      queries: withoutSparkline,
      anchorQuery: buildRangeQuery({ fieldId: spark.fieldId }, source, savedFilters),
      anchorFieldId: spark.fieldId,
      comparisonStatus,
    };
  }

  const queries: ChartQueryBundle<string> = {
    ...withoutSparkline,
    ...(spark.kind === "ready" && { sparkline: spark.sparkline }),
    ...(spark.kind === "ready" && spark.sparklineComparison && { sparklineComparison: spark.sparklineComparison }),
  };
  return {
    spec,
    queries,
    comparisonStatus,
    ...(spark.kind === "ready" && { sparklineMeta: spark.meta }),
  };
}

function splitRowCount(page: QueryResult): { main: QueryResult; rowCount?: QueryResult } {
  const i = page.columns.indexOf(ROW_COUNT_COLUMN);
  if (i < 0) return { main: page };
  const main = { columns: page.columns.filter((_, c) => c !== i), rows: page.rows.map((row) => row.filter((_, c) => c !== i)) };
  return page.rows.length > 0 ? { main, rowCount: { columns: ["n"], rows: [[page.rows[0]![i]]] } } : { main };
}

export async function runChartQueryBundle(
  queries: ChartQueryBundle<string>,
  query: (sql: string) => Promise<QueryResult>,
): Promise<ChartQueryBundle<QueryResult>> {
  const [page, comparison, totals, sparkline, sparklineComparison] = await Promise.all([
    query(queries.main),
    queries.comparison === undefined ? undefined : query(queries.comparison),
    queries.totals === undefined ? undefined : query(queries.totals),
    queries.sparkline === undefined ? undefined : query(queries.sparkline),
    queries.sparklineComparison === undefined ? undefined : query(queries.sparklineComparison),
  ]);
  // A paged table's page carries the row count; the count query only runs for an empty page (e.g. past the last one).
  const split = queries.rowCount === undefined ? { main: page } : splitRowCount(page);
  const main = split.main;
  const rowCount = queries.rowCount === undefined ? undefined : (split.rowCount ?? (await query(queries.rowCount)));
  return {
    main,
    ...(comparison && { comparison }),
    ...(totals && { totals }),
    ...(rowCount && { rowCount }),
    ...(sparkline && { sparkline }),
    ...(sparklineComparison && { sparklineComparison }),
  };
}
