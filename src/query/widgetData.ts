import type { CalendarSettings, DataWidget, FilterState, NamedPeriod, QuerySpec } from "../document/types";
import { todayIso, toIsoDate } from "./calendar";
import type { ComparisonStatus } from "./comparisonSpec";
import { isControlType } from "./interaction";
import { buildControlOptionsQuery } from "./options";
import type { SavedFilterPredicate } from "./savedFilters";
import { buildRangeQuery, type SqlSource } from "./sql";
import { buildChartQueryBundle, type ChartQueryBundle, type SparklineMeta } from "./widgetQueryBundle";
import type { DateRangeAnchors } from "./widgetDateRange";

export type WidgetQueryInteraction = Parameters<typeof buildChartQueryBundle>[2];

type ChartDetails = {
  spec: QuerySpec;
  comparisonStatus: ComparisonStatus;
};
type ReadyPlan = ChartDetails & { kind: "ready"; queries: ChartQueryBundle<string>; sparklineMeta?: SparklineMeta };
type NoQuery = { kind: "none"; spec: QuerySpec };
type BuildError = { kind: "error"; message: string };
type AnchorPlan = ChartDetails & {
  kind: "anchor";
  anchorFieldId: string;
  anchorQuery: string;
  /** The widget's queries that don't need the anchor (a scorecard's value), to run alongside it. */
  queries: ChartQueryBundle<string> | null;
  resolve(row: readonly unknown[] | undefined): ReadyPlan | NoQuery | BuildError;
};
type WidgetPlan = ReadyPlan | AnchorPlan | NoQuery | BuildError | { kind: "options"; sql: string };

export function planControlQuery(
  widget: DataWidget,
  source: SqlSource,
  filters: FilterState,
  savedFilters: readonly SavedFilterPredicate[] = [],
): string | null {
  switch (widget.type) {
    case "slider":
    case "daterange": {
      const dimension = widget.query.dimensions[0];
      return dimension ? buildRangeQuery({ fieldId: dimension.fieldId }, source, savedFilters) : null;
    }
    case "dropdown":
    case "multiselect":
    case "fixedlist":
      return buildControlOptionsQuery(widget, source, filters, "", savedFilters);
    case "parameter":
    default:
      return null;
  }
}

/** A download holds every row the widget can show, so a paged table is planned as one page. */
export function widgetForDownload(widget: DataWidget): DataWidget {
  if (widget.style.pageSize === undefined) return widget;
  const { pageSize: _pageSize, ...style } = widget.style;
  return { ...widget, style };
}

function tryPlan<T>(plan: () => T): T | BuildError {
  try {
    return plan();
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

function chartResult({ spec, queries, comparisonStatus, sparklineMeta }: ReturnType<typeof buildChartQueryBundle>): ReadyPlan | NoQuery {
  return queries ? { kind: "ready", queries, spec, comparisonStatus, sparklineMeta } : { kind: "none", spec };
}

export function planWidget({ widget, source, calendar, interaction, today, now, savedFilters = [], namedPeriods, download = false }: {
  widget: DataWidget;
  source: SqlSource;
  calendar: CalendarSettings;
  interaction: WidgetQueryInteraction;
  today?: string;
  now?: () => Date;
  savedFilters?: readonly SavedFilterPredicate[];
  namedPeriods?: readonly NamedPeriod[];
  download?: boolean;
}): WidgetPlan {
  return tryPlan((): WidgetPlan => {
    if (isControlType(widget.type)) {
      const sql = planControlQuery(widget, source, interaction.filters, savedFilters);
      return sql ? { kind: "options", sql } : { kind: "none", spec: widget.query };
    }

    const anchors: DateRangeAnchors = {
      calendar,
      today: today ?? todayIso(now?.(), calendar.timeZone),
      ...(namedPeriods !== undefined && { namedPeriods }),
    };
    const build = (dates: DateRangeAnchors) => buildChartQueryBundle(widget, source, interaction, dates, savedFilters, download);
    const initial = build(anchors);
    if (!initial.anchorQuery || !initial.anchorFieldId) return chartResult(initial);

    return {
      kind: "anchor",
      anchorFieldId: initial.anchorFieldId,
      anchorQuery: initial.anchorQuery,
      queries: initial.queries,
      spec: initial.spec,
      comparisonStatus: initial.comparisonStatus,
      resolve: (row) => tryPlan(() => chartResult(build({
        ...anchors,
        earliestDate: toIsoDate(row?.[0]),
        latestDate: toIsoDate(row?.[1]),
      }))),
    };
  });
}
