import type { DimensionRef, MetricRef, QuerySpec } from "../document/types";
import { compileFormula, isCalculatedField } from "./formula";
import type { SqlDialect } from "./dialect";
import { buildQuery, buildWhereClause, dialectOf, dimensionExpr, metricExpr, validateLimit, type FilterPredicate, type SqlSource } from "./sql";

export const DEFAULT_HEATMAP_AXIS_LIMIT = 20;

export const HEATMAP_X_POS = "x_pos";
export const HEATMAP_Y_POS = "y_pos";
export const HEATMAP_X_COUNT = "x_count";
export const HEATMAP_Y_COUNT = "y_count";

function axisLimit(limit: number | undefined): number {
  return validateLimit(limit ?? DEFAULT_HEATMAP_AXIS_LIMIT);
}

function whereClause(filters: readonly FilterPredicate[], source: SqlSource): string {
  const where = buildWhereClause(filters, source);
  return where ? ` ${where}` : "";
}

type Combine = (g: string) => string;
function combiner(m: MetricRef, source: SqlSource): { combine: Combine; partials: string[] } | null {
  const dialect = dialectOf(source);
  if (m.fieldId === "*") return { combine: (g) => `CAST(SUM(${g}.__m0) AS ${dialect.types.bigint})`, partials: [] };
  const field = source.fields.find((f) => f.id === m.fieldId);
  if (!field) return null;
  let col = dialect.quoteIdent(field.id);
  if (isCalculatedField(field)) {
    const compiled = compileFormula(field.formula, source.fields, {
      fieldId: field.id,
      parameters: source.parameters,
      ...(source.dialect && { dialect: source.dialect }),
    });
    if (compiled.aggregated) return null;
    col = compiled.sql;
  }
  switch (m.agg) {
    case "sum":
      return { combine: (g) => `SUM(${g}.__m0)`, partials: [] };
    case "min":
      return { combine: (g) => `MIN(${g}.__m0)`, partials: [] };
    case "max":
      return { combine: (g) => `MAX(${g}.__m0)`, partials: [] };
    case "count":
      return { combine: (g) => `CAST(SUM(${g}.__m0) AS ${dialect.types.bigint})`, partials: [] };
    case "avg":
      col = dialect.addend?.(col, "avg", undefined) ?? col;
      return { combine: (g) => `SUM(${g}.__s) / NULLIF(SUM(${g}.__n), 0)`, partials: [`SUM(${col}) AS __s`, `COUNT(${col}) AS __n`] };
    default:
      return null;
  }
}

function displayOrder(dialect: SqlDialect, spec: QuerySpec, dimAlias: "d0" | "d1", isDate: boolean): string {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const s of spec.sort) {
    if ((s.column !== dimAlias && s.column !== "m0") || seen.has(s.column) || (s.dir !== "asc" && s.dir !== "desc")) continue;
    seen.add(s.column);
    terms.push(dialect.orderTerm(s.column === "m0" ? "__a" : "__v", s.dir === "asc" ? "ASC NULLS LAST" : "DESC NULLS LAST"));
  }
  if (terms.length === 0) terms.push(isDate ? dialect.orderTerm("__v", "ASC NULLS LAST") : dialect.orderTerm("__a", "DESC NULLS LAST"));
  if (!terms.some((t) => t.startsWith("__v "))) terms.push(dialect.orderTerm("__v", "ASC NULLS LAST"));
  return terms.join(", ");
}

/**
 * Every axis, a date axis included, keeps its top N values by the metric; ties break by value in the direction the sort
 * gives this axis's dimension, so a secondary sort on the value decides which tied values make the cut.
 */
function axisCte(dialect: SqlDialect, name: string, values: string, limit: number, order: string, tie: "ASC" | "DESC"): string {
  const keep = `${dialect.orderTerm("__a", "DESC NULLS LAST")}, ${dialect.orderTerm("__v", tie === "ASC" ? "ASC NULLS LAST" : "DESC NULLS LAST")}`;
  const ranked = `SELECT __v, __a, COUNT(*) OVER () AS __c, ROW_NUMBER() OVER (ORDER BY ${keep}) AS __r FROM ${dialect.subquery(values)}`;
  return dialect.materializedCte(name, `SELECT __v, __c, ROW_NUMBER() OVER (ORDER BY ${order}) AS __p FROM ${dialect.subquery(ranked)} WHERE __r <= ${limit}`);
}

function tieBreak(spec: QuerySpec, dimAlias: "d0" | "d1"): "ASC" | "DESC" {
  return spec.sort.find((s) => s.column === dimAlias)?.dir === "desc" ? "DESC" : "ASC";
}

function isDateDimension(dim: DimensionRef, source: SqlSource): boolean {
  return source.fields.find((f) => f.id === dim.fieldId)?.type === "date";
}

/**
 * Each axis ranks its values by the metric's aggregate over every filtered row, not by a flat LIMIT on cells. The table is
 * scanned once: a metric that re-aggregates is rebuilt from (X, Y) groups; any other uses GROUPING SETS so axis totals are
 * true aggregates, never combinations of cells. A NULL dimension value is a real value (IS NOT DISTINCT FROM).
 */
export function buildHeatmapQuery(spec: QuerySpec, source: SqlSource, extraFilters: readonly FilterPredicate[] = []): string | null {
  const [dim0, dim1] = spec.dimensions;
  const metric = spec.metrics[0];
  if (!dim0 || !dim1 || !metric) return buildQuery({ ...spec, limit: undefined }, source, extraFilters);

  let e0 = dimensionExpr(dim0, source);
  let e1 = dimensionExpr(dim1, source);
  const value = metricExpr(metric, source);
  const dialect = dialectOf(source);
  const table = dialect.tableRef(source.table);
  const where = whereClause([...spec.filters, ...extraFilters], source);
  const xDate = isDateDimension(dim0, source);
  const yDate = isDateDimension(dim1, source);
  const xOrder = displayOrder(dialect, spec, "d0", xDate);
  const yOrder = displayOrder(dialect, spec, "d1", yDate);
  const xLimit = axisLimit(spec.limit);
  const yLimit = axisLimit(spec.columnLimit);
  const axis = (name: "hm_x" | "hm_y", values: string) =>
    name === "hm_x" ? axisCte(dialect, name, values, xLimit, xOrder, tieBreak(spec, "d0")) : axisCte(dialect, name, values, yLimit, yOrder, tieBreak(spec, "d1"));

  const reagg = combiner(metric, source);
  let ctes: string[];
  let cellFilter = "";
  if (reagg) {
    const cols = [`${e0} AS __d0`, `${e1} AS __d1`, `${value} AS __m0`, ...reagg.partials];
    ctes = [
      dialect.materializedCte("hm_g", `SELECT ${cols.join(", ")} FROM ${table}${where} GROUP BY ${e0}, ${e1}`),
      axis("hm_x", `SELECT __d0 AS __v, ${reagg.combine("hm_g")} AS __a FROM hm_g GROUP BY __d0`),
      axis("hm_y", `SELECT __d1 AS __v, ${reagg.combine("hm_g")} AS __a FROM hm_g GROUP BY __d1`),
    ];
  } else if (e0 === e1) {
    // The same expression on both axes: one grouping gives the cells (a diagonal) and both axes' aggregates.
    ctes = [
      dialect.materializedCte("hm_g", `SELECT ${e0} AS __d0, ${e0} AS __d1, ${value} AS __m0 FROM ${table}${where} GROUP BY ${e0}`),
      axis("hm_x", "SELECT __d0 AS __v, __m0 AS __a FROM hm_g"),
      axis("hm_y", "SELECT __d1 AS __v, __m0 AS __a FROM hm_g"),
    ];
  } else {
    [e0, e1] = [e0, e1].map((e) => dialect.groupingKey?.(e) ?? e) as [string, string];
    // GROUPING(e0, e1): 0 for an (X, Y) cell, 1 for an X total (Y not grouped), 2 for a Y total.
    ctes = [
      dialect.materializedCte(
        "hm_g",
        dialect.groupingSets([e0, e1], [[e0, e1], [e0], [e1]], (column, gid) =>
          `SELECT ${column(e0)} AS __d0, ${column(e1)} AS __d1, ${value} AS __m0, ${gid} AS __gid FROM ${table}${where}`),
      ),
      axis("hm_x", "SELECT __d0 AS __v, __m0 AS __a FROM hm_g WHERE __gid = 1"),
      axis("hm_y", "SELECT __d1 AS __v, __m0 AS __a FROM hm_g WHERE __gid = 2"),
    ];
    cellFilter = " WHERE hm_g.__gid = 0";
  }

  return (
    `WITH ${ctes.join(", ")} ` +
    `SELECT ${dialect.groupsTextByCollation ? "hm_x.__v AS d0, hm_y.__v AS d1" : "hm_g.__d0 AS d0, hm_g.__d1 AS d1"}, hm_g.__m0 AS m0, hm_x.__p AS ${HEATMAP_X_POS}, hm_y.__p AS ${HEATMAP_Y_POS}, ` +
    `hm_x.__c AS ${HEATMAP_X_COUNT}, hm_y.__c AS ${HEATMAP_Y_COUNT} ` +
    `FROM hm_g JOIN hm_x ON ${dialect.notDistinct("hm_g.__d0", "hm_x.__v")} JOIN hm_y ON ${dialect.notDistinct("hm_g.__d1", "hm_y.__v")}` +
    `${cellFilter} ORDER BY ${HEATMAP_X_POS}, ${HEATMAP_Y_POS}`
  );
}
