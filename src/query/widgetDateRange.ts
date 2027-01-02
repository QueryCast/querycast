import type { CalendarSettings, DataWidget, DimensionRef, Field, FilterClause, FilterState, NamedDateRange, NamedPeriod, WidgetDateRange } from "../document/types";
import { presetRange, todayIso } from "./calendar";
import { filterAppliesToWidget } from "./effectiveSpec";
import { resolveNamedPeriod } from "./namedPeriods";

export function dateRangeField(widget: DataWidget, fields: Field[]): Field | undefined {
  return fields.find((field) => field.type === "date" && field.id === widget.dateRangeDimension)
    ?? fields.find((field) => field.type === "date");
}

/**
 * Only a range control on the widget's own date range dimension replaces it; a control on another date field is an
 * ordinary filter. With several candidates the lowest widget id wins.
 */
export function activeDateRangeControl(widget: DataWidget, fields: Field[], filters: FilterState) {
  const dimensionId = dateRangeField(widget, fields)?.id;
  if (dimensionId === undefined) return;
  for (const key of Object.keys(filters).sort()) {
    const filter = filters[key];
    if (!filter || key !== filter.sourceWidgetId || !filterAppliesToWidget(filter, widget)) continue;
    const clause = filter.clause;
    if (clause?.kind !== "range" || (clause.from === undefined && clause.to === undefined)) continue;
    if (clause.dimension.fieldId === dimensionId) return clause;
  }
}

/** The data's earliest / latest dates only bound an all-time sparkline: undefined means not read yet, null none. */
export type DateRangeAnchors = {
  today?: string;
  latestDate?: string | null;
  earliestDate?: string | null;
  calendar?: Partial<CalendarSettings>;
  namedPeriods?: readonly NamedPeriod[];
};

export function widgetDateClause(widget: DataWidget, fields: Field[], { today, calendar, namedPeriods }: DateRangeAnchors): FilterClause | null {
  const saved = widget.dateRange;
  const field = saved && dateRangeField(widget, fields);
  if (!saved || !field) return null;
  const dimension = { fieldId: field.id };
  if (saved.kind === "fixed") {
    const { from, to } = saved;
    return from || to ? { kind: "range", dimension, from, to } : null;
  }
  if (saved.kind === "named") {
    return namedDateClause(saved, dimension, namedPeriods);
  }

  return relativeDateClause(saved, dimension, today, calendar);
}

/** A missing period gives `null` (no filter) rather than throwing. */
export function namedDateClause(
  range: NamedDateRange,
  dimension: DimensionRef,
  namedPeriods?: readonly NamedPeriod[],
): FilterClause | null {
  const resolved = resolveNamedPeriod(namedPeriods, range.periodId);
  return resolved ? { kind: "range", dimension, from: resolved.from, to: resolved.to } : null;
}

export function relativeDateClause(
  range: Extract<WidgetDateRange, { kind: "relative" }>,
  dimension: DimensionRef,
  today?: string,
  calendar?: Partial<CalendarSettings>,
): FilterClause {
  return { kind: "range", dimension, ...presetRange(range.preset, today ?? todayIso(new Date(), calendar?.timeZone), calendar) };
}

export function hasCurrentPeriod(
  widget: DataWidget,
  fields: Field[],
  filters: FilterState,
  namedPeriods?: readonly NamedPeriod[],
): boolean {
  if (activeDateRangeControl(widget, fields, filters)) return true;
  if (!widget.dateRange || !dateRangeField(widget, fields)) return false;
  if (widget.dateRange.kind === "named" && namedPeriods !== undefined) {
    return resolveNamedPeriod(namedPeriods, widget.dateRange.periodId) !== null;
  }
  return true;
}
