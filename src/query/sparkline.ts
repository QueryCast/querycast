import type { DataWidget, FilterClause, QuerySpec, WeekStart } from "../document/types";
import { isIsoDate, sparklineGranularity, type ClosedDateRange, type SparklineGranularity } from "./calendar";
import type { ComparisonSpec } from "./comparisonSpec";
import type { SavedFilterPredicate } from "./savedFilters";
import { buildQuery, type FilterPredicate, type SqlSource } from "./sql";
import { dateRangeField, type DateRangeAnchors } from "./widgetDateRange";

export type SparklineMeta = {
  granularity: SparklineGranularity;
  current: ClosedDateRange;
  previous?: ClosedDateRange;
  /** Only when not Monday; the week buckets must be listed with the same one. */
  weekStart?: WeekStart;
};

export type SparklinePlan =
  | { kind: "none" }
  | { kind: "pending"; fieldId: string }
  | { kind: "ready"; sparkline: string; sparklineComparison?: string; meta: SparklineMeta };

export function planSparkline(input: {
  widget: DataWidget;
  spec: QuerySpec;
  source: SqlSource;
  currentPeriod: FilterClause | null;
  filters: readonly FilterPredicate[];
  comparisonPlan: ComparisonSpec | null;
  anchors: DateRangeAnchors;
  savedFilters?: readonly SavedFilterPredicate[];
}): SparklinePlan {
  const { widget, spec, source, currentPeriod, filters, comparisonPlan, anchors, savedFilters = [] } = input;
  if (widget.type !== "scorecard" || !widget.style.showSparkline || spec.metrics.length === 0) {
    return { kind: "none" };
  }

  const fieldId = currentPeriod?.dimension.fieldId ?? dateRangeField(widget, source.fields)?.id;
  if (!fieldId) return { kind: "none" };

  if (currentPeriod?.kind === "in") return { kind: "none" };

  const from = currentPeriod?.kind === "range" && typeof currentPeriod.from === "string" && isIsoDate(currentPeriod.from)
    ? currentPeriod.from
    : undefined;
  const to = currentPeriod?.kind === "range" && typeof currentPeriod.to === "string" && isIsoDate(currentPeriod.to)
    ? currentPeriod.to
    : undefined;

  let current: ClosedDateRange;
  if (from && to) {
    if (from > to) return { kind: "none" };
    current = { from, to };
  } else {
    // All-time or open-ended range: resolve missing bound(s) from the date field's min/max before choosing the bucket size.
    if ((!from && anchors.earliestDate === undefined) || (!to && anchors.latestDate === undefined)) {
      return { kind: "pending", fieldId };
    }
    const resolvedFrom = from ?? anchors.earliestDate;
    const resolvedTo = to ?? anchors.latestDate;
    if (!resolvedFrom || !resolvedTo || !isIsoDate(resolvedFrom) || !isIsoDate(resolvedTo) || resolvedFrom > resolvedTo) {
      return { kind: "none" };
    }
    current = { from: resolvedFrom, to: resolvedTo };
  }

  const granularity = sparklineGranularity(current);
  const trendSpec = (base: QuerySpec): QuerySpec => ({
    dimensions: [{ fieldId, granularity }],
    metrics: base.metrics,
    filters: base.filters,
    sort: [{ column: "d0", dir: "asc" }],
  });

  const withSaved = (extra: readonly FilterPredicate[]): readonly FilterPredicate[] =>
    savedFilters.length > 0 ? [...savedFilters, ...extra] : extra;

  const sparkline = buildQuery(trendSpec(spec), source, withSaved(filters));
  if (sparkline === null) return { kind: "none" };

  const hasPrevious = comparisonPlan !== null
    && isIsoDate(comparisonPlan.previous.from)
    && isIsoDate(comparisonPlan.previous.to)
    && comparisonPlan.previous.from <= comparisonPlan.previous.to;
  const sparklineComparison = hasPrevious
    ? buildQuery(trendSpec(comparisonPlan.spec), source, withSaved(comparisonPlan.extraFilters)) ?? undefined
    : undefined;

  return {
    kind: "ready",
    sparkline,
    ...(sparklineComparison && { sparklineComparison }),
    meta: {
      granularity,
      current,
      ...(sparklineComparison && hasPrevious && { previous: comparisonPlan.previous }),
      ...(anchors.calendar?.weekStart && anchors.calendar.weekStart !== "monday" && { weekStart: anchors.calendar.weekStart }),
    },
  };
}
