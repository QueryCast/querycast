import type { DataWidget, Page, Report, SavedFilter } from "../document/types";

export const MAX_FILTER_CONDITIONS = 20;

export type SavedFilterPredicate = {
  kind: "saved";
  filter: SavedFilter;
};

export type AppliedFiltersReport = Pick<Report, "filters" | "filterIds"> & {
  pages: readonly Pick<Page, "id" | "filterIds">[];
};

const NO_SAVED_FILTERS: SavedFilter[] = [];
const NO_PREDICATES: SavedFilterPredicate[] = [];

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function savedFilterPredicate(filter: SavedFilter): SavedFilterPredicate {
  return { kind: "saved", filter };
}

export function savedFilterPredicates(filters: readonly SavedFilter[]): SavedFilterPredicate[] {
  return filters.length === 0 ? NO_PREDICATES : filters.map(savedFilterPredicate);
}

/** In a stable order (report, page, widget; by id within each) so the same filters always give identical SQL. */
export function appliedFilters(
  report: AppliedFiltersReport,
  pageId: string | null | undefined,
  widget: Pick<DataWidget, "dataSourceId" | "filterIds">,
): SavedFilter[] {
  const definitions = report.filters;
  if (!definitions || definitions.length === 0) return NO_SAVED_FILTERS;

  const byId = new Map(definitions.map((f) => [f.id, f]));
  const page = pageId ? report.pages.find((p) => p.id === pageId) : undefined;
  const levels = [report.filterIds, page?.filterIds, widget.filterIds];

  const seen = new Set<string>();
  const applied: SavedFilter[] = [];

  for (const ids of levels) {
    if (!ids || ids.length === 0) continue;
    const sorted = ids.length > 1 ? [...ids].sort(compareIds) : ids;
    for (const id of sorted) {
      if (seen.has(id)) continue;
      const filter = byId.get(id);
      if (!filter || filter.dataSourceId !== widget.dataSourceId) continue;
      seen.add(id);
      applied.push(filter);
    }
  }

  return applied.length === 0 ? NO_SAVED_FILTERS : applied;
}
