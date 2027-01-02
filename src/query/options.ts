import type { DataWidget, DimensionRef, FilterState } from "../document/types";
import { filtersFromOtherWidgets } from "./effectiveSpec";
import { orderedBy } from "./dialect";
import type { SavedFilterPredicate } from "./savedFilters";
import { buildDistinctValuesQuery, containsExpr, dialectOf, dimensionExpr, filterExpr, limitClause, type FilterPredicate, type SqlSource } from "./sql";

/** Fields with more distinct values fall back to searching as the user types. */
export const OPTION_LIMIT = 500;

export { escapeLike } from "./sqlValues";

/** Same columns and ordering as `buildDistinctValuesQuery`, so results are interchangeable. */
export function buildOptionsSearchQuery(
  dim: DimensionRef,
  source: SqlSource,
  search: string,
  limit = OPTION_LIMIT,
  filters: readonly FilterPredicate[] = [],
): string {
  if (!Number.isInteger(limit) || limit < 0) throw new Error(`LIMIT must be a non-negative integer, got: ${String(limit)}`);
  const expr = dimensionExpr(dim, source);
  const extraPreds = filters.map((clause) => filterExpr(clause, source)).filter((p) => p !== "TRUE");
  const predicates = [containsExpr(expr, search.trim(), source), ...extraPreds];
  const select = [
    `SELECT ${expr} AS value, COUNT(*) AS count`,
    `FROM ${dialectOf(source).tableRef(source.table)}`,
    `WHERE ${predicates.join(" AND ")}`,
    `GROUP BY ${expr}`,
  ].join(" ");
  return `${orderedBy(dialectOf(source), select, `count DESC, ${dialectOf(source).orderTerm("value", "ASC NULLS LAST", expr)}`)} ${limitClause(dialectOf(source), limit)}`;
}

export function buildControlOptionsQuery(
  widget: DataWidget,
  source: SqlSource,
  filters: FilterState,
  search = "",
  savedFilters: readonly SavedFilterPredicate[] = [],
): string | null {
  if (widget.type === "parameter") return null;
  const dimension = widget.query.dimensions[0];
  if (!dimension) return null;
  const dynamic = widget.cascadeOptions === false ? [] : filtersFromOtherWidgets(widget, filters);
  const predicates: readonly FilterPredicate[] = [...savedFilters, ...widget.query.filters, ...dynamic];
  return search
    ? buildOptionsSearchQuery(dimension, source, search, OPTION_LIMIT, predicates)
    : buildDistinctValuesQuery(dimension, source, predicates, OPTION_LIMIT);
}

export function controlSavedFilterError(
  source: SqlSource,
  savedFilters: readonly SavedFilterPredicate[],
): string | null {
  for (const predicate of savedFilters) {
    try {
      filterExpr(predicate, source);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }
  return null;
}
