/**
 * Every clause on the date field shifts by the same offset. A clause that cannot be shifted suppresses the comparison
 * with a reason, so a chart never shows a misleading empty period. `spec.filters` (the author's static widget filters)
 * are left alone: they are not interaction state.
 */
import type { CalendarSettings, ComparisonMode, Field, FilterClause, QuerySpec, ScalarValue } from "../document/types";
import { CHART_META, isChartType } from "../widgets/meta";
import {
  bucketStart,
  isIsoDate,
  PREVIOUS_YEAR_OFFSET,
  previousPeriod,
  previousPeriodOffset,
  previousFullYear,
  previousYear,
  shiftDate,
  type ClosedDateRange,
  type PeriodOffset,
} from "./calendar";
import { ordersRowsByMetric } from "./sql";

export const COMPARISON_MODES: { id: ComparisonMode; label: string }[] = [
  { id: "previousPeriod", label: "Previous period" },
  { id: "previousYear", label: "Previous year to date" },
  { id: "previousFullYear", label: "Previous full year" },
];

export const COMPARISON_MODE_NOTES: Partial<Record<ComparisonMode, string>> = {
  previousYear: "Compares with the same dates a year earlier.",
  previousFullYear:
    "Compares with the whole year before the one the period starts in (the fiscal year, if the report uses one), even when the period is only part of a year.",
};

export const COMPARISON_SERIES_SUFFIX: Record<ComparisonMode, string> = {
  previousPeriod: "previous period",
  previousYear: "previous year to date",
  previousFullYear: "previous full year",
};

export const supportsComparison = (type: string) => isChartType(type) && CHART_META[type].comparison;

export type ComparisonSuppressionReason =
  | "no-current-period"
  | "open-period"
  | "unshiftable-filter"
  | "breakdown-needs-one-metric"
  | "calculation-needs-dimension-order";

/** `message` is user-facing. */
export type ComparisonSuppression = { reason: ComparisonSuppressionReason; message: string };

/** A running comparison carries its offset and date field so renderers can line the two series up, and the dates each covers. */
export type ComparisonStatus =
  | { state: "off" }
  | { state: "on"; offset?: PeriodOffset; dateFieldId?: string; current?: ClosedDateRange; previous?: ClosedDateRange }
  | ({ state: "suppressed" } & ComparisonSuppression);

/** Short, and phrased for viewers; the full `SUPPRESSION_MESSAGES` text is aimed at the editor. */
export const SUPPRESSION_LABELS: Record<ComparisonSuppressionReason, string> = {
  "no-current-period": "Needs a date range",
  "open-period": "Needs an end date",
  "unshiftable-filter": "Comparison unavailable",
  "breakdown-needs-one-metric": "Comparison paused",
  "calculation-needs-dimension-order": "Comparison paused",
};

export const SUPPRESSION_MESSAGES: Record<ComparisonSuppressionReason, string> = {
  "no-current-period": "Comparison needs a current period. Set a widget date range or use a date range control.",
  "open-period": "Comparison needs a current period with both a start and an end date.",
  "unshiftable-filter": "Comparison is hidden because a filter on the date field can't be moved to the comparison period.",
  "breakdown-needs-one-metric": "Comparison is paused: a chart with a breakdown can compare only one metric.",
  "calculation-needs-dimension-order":
    "Comparison is paused: running totals and changes compare periods only when sorted by a dimension, such as the date.",
};

export function breakdownComparisonSuppression(metricCount: number): ComparisonSuppression | null {
  return metricCount === 1 ? null : { reason: "breakdown-needs-one-metric", message: SUPPRESSION_MESSAGES["breakdown-needs-one-metric"] };
}

/** Sorted by a metric, each period would run its totals and changes along its own order of the rows. */
export function calculationComparisonSuppression(spec: QuerySpec, fields: readonly Field[], breakdown: boolean): ComparisonSuppression | null {
  const alongRows = spec.metrics.some((m) => m.showAs !== undefined && m.showAs !== "percentOfTotal");
  if (!alongRows || !ordersRowsByMetric(spec, fields, breakdown)) return null;
  return { reason: "calculation-needs-dimension-order", message: SUPPRESSION_MESSAGES["calculation-needs-dimension-order"] };
}

const suppressed = (reason: ComparisonSuppressionReason): { suppressed: ComparisonSuppression } => ({
  suppressed: { reason, message: SUPPRESSION_MESSAGES[reason] },
});

export type ComparisonSpec = {
  spec: QuerySpec;
  extraFilters: FilterClause[];
  current: ClosedDateRange;
  previous: ClosedDateRange;
  /** Reuse it for anything else that must follow the period. */
  offset: PeriodOffset;
  dateFieldId: string;
};

export type PlanComparisonInput = {
  mode: ComparisonMode;
  spec: QuerySpec;
  /** Includes the current period's range clause. */
  extraFilters: FilterClause[];
  currentPeriod: FilterClause | null;
  calendar?: Partial<CalendarSettings>;
  /** A custom day span rather than a calendar or fiscal unit (e.g. named periods). */
  customPeriod?: boolean;
};

/** Previous year needs no calendar (12 months back is also the previous fiscal year); previous full year does. */
export function comparisonRange(
  mode: ComparisonMode,
  current: ClosedDateRange,
  calendar?: Partial<CalendarSettings>,
  customPeriod?: boolean,
): { range: ClosedDateRange; offset: PeriodOffset } {
  const unit = customPeriod ? "custom" : undefined;
  if (mode === "previousYear") return { range: previousYear(current), offset: PREVIOUS_YEAR_OFFSET };
  if (mode === "previousFullYear") return { range: previousFullYear(current, calendar), offset: PREVIOUS_YEAR_OFFSET };
  return { range: previousPeriod(current, unit, calendar), offset: previousPeriodOffset(current, unit, calendar) };
}

type ShiftContext = {
  fieldId: string;
  current: ClosedDateRange;
  previous: ClosedDateRange;
  offset: PeriodOffset;
  calendar?: Partial<CalendarSettings>;
};

const DATE_VALUE = /^(\d{4}-\d{2}-\d{2})(T.*)?$/;

/**
 * Drill levels and cross-filters on the date field select buckets by value. Each bucket start moves by the offset and
 * must land on a bucket start of the same granularity (a month cannot move by 25 days); a value that is not a date
 * cannot move at all. A missing-date bucket stays as it is.
 */
function shiftInClause(
  clause: Extract<FilterClause, { kind: "in" }>,
  offset: PeriodOffset,
  calendar?: Partial<CalendarSettings>,
): FilterClause | null {
  const { granularity } = clause.dimension;
  const values: ScalarValue[] = [];
  for (const value of clause.values) {
    if (value === null) {
      values.push(value);
      continue;
    }
    const match = typeof value === "string" ? DATE_VALUE.exec(value) : null;
    if (!match || !isIsoDate(match[1]!)) return null;
    const shifted = shiftDate(match[1]!, offset);
    if (granularity && bucketStart(shifted, granularity, calendar) !== shifted) return null;
    values.push(shifted + (match[2] ?? ""));
  }
  return { ...clause, values };
}

export function shiftClause(clause: FilterClause, ctx: ShiftContext): FilterClause | null {
  if (clause.dimension.fieldId !== ctx.fieldId) return clause;
  if (clause.kind === "in") return shiftInClause(clause, ctx.offset, ctx.calendar);
  if (clause.kind === "contains") return clause;
  const { from, to } = clause;
  if (from === ctx.current.from && to === ctx.current.to) return { ...clause, ...ctx.previous };
  const bound = (value: string | number | undefined): string | undefined | null => {
    if (value === undefined) return undefined;
    return typeof value === "string" && isIsoDate(value) ? shiftDate(value, ctx.offset) : null;
  };
  const shiftedFrom = bound(from);
  const shiftedTo = bound(to);
  if (shiftedFrom === null || shiftedTo === null) return null;
  return {
    ...clause,
    ...(shiftedFrom !== undefined && { from: shiftedFrom }),
    ...(shiftedTo !== undefined && { to: shiftedTo }),
  };
}

export function planComparison(input: PlanComparisonInput): ComparisonSpec | { suppressed: ComparisonSuppression } {
  const { mode, spec, extraFilters, currentPeriod, calendar } = input;
  if (!currentPeriod) return suppressed("no-current-period");
  // No dates in the source: the current period is empty, and so is whatever it is compared with.
  if (currentPeriod.kind !== "range") return { spec, extraFilters, current: { from: "", to: "" }, previous: { from: "", to: "" }, offset: { days: 0 }, dateFieldId: currentPeriod.dimension.fieldId };

  const { from, to } = currentPeriod;
  if (typeof from !== "string" || typeof to !== "string" || !isIsoDate(from) || !isIsoDate(to) || from > to) {
    return suppressed("open-period");
  }
  const current = { from, to };
  const { range: previous, offset } = comparisonRange(mode, current, calendar, input.customPeriod);
  const ctx = { fieldId: currentPeriod.dimension.fieldId, current, previous, offset, calendar };

  const shifted: FilterClause[] = [];
  for (const clause of extraFilters) {
    const next = shiftClause(clause, ctx);
    if (!next) return suppressed("unshiftable-filter");
    shifted.push(next);
  }
  return { spec, extraFilters: shifted, current, previous, offset, dateFieldId: ctx.fieldId };
}
