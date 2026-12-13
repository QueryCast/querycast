import type { DataWidget, DrillState, FilterState, MetricChoiceState, NamedPeriod, TableSortState } from "../../document/types";
import { effectiveSpec } from "../../query/effectiveSpec";
import { queryWithoutLabels } from "../../query/liveProtocol";
import { resolveNamedPeriod } from "../../query/namedPeriods";

// A table starts over at page 1 only when this key changes, so its own cross-filter and filters on other data sources
// leave the page alone.
export function tableViewKey(
  widget: DataWidget,
  filters: FilterState,
  drill: DrillState,
  tableSort?: TableSortState,
  metricChoice?: MetricChoiceState,
  namedPeriods?: readonly NamedPeriod[],
): string {
  const { spec, extraFilters } = effectiveSpec(widget, filters, drill, tableSort, metricChoice);
  const resolvedRange =
    widget.dateRange?.kind === "named" ? resolveNamedPeriod(namedPeriods, widget.dateRange.periodId) : widget.dateRange ?? null;
  return JSON.stringify([queryWithoutLabels(spec), extraFilters, resolvedRange, widget.dateRangeDimension ?? null, widget.style.pageSize ?? null]);
}

export type TablePageView = {
  page: number;
  pageCount: number;
  label: string;
  canPrev: boolean;
  canNext: boolean;
};

export function describeTablePage({ page, pageSize, total }: { page: number; pageSize: number; total: number }): TablePageView {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(Math.max(0, page), pageCount - 1);
  const from = current * pageSize + 1;
  const to = Math.min(total, (current + 1) * pageSize);
  return {
    page: current,
    pageCount,
    label: total === 0 ? "0 rows" : `${from}–${to} of ${total}`,
    canPrev: current > 0,
    canNext: current < pageCount - 1,
  };
}
