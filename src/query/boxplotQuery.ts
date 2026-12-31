import type { QuerySpec } from "../document/types";
import { orderedBy } from "./dialect";
import { anyValue, buildWhereClause, dialectOf, dimensionExpr, validateLimit, type FilterPredicate, type SqlSource } from "./sql";

export const BOXPLOT_KIND_COLUMN = "__kind";
export const BOXPLOT_POS_COLUMN = "__pos";
export const MAX_BOXPLOT_OUTLIERS_PER_CATEGORY = 50;

export type BoxplotQueryOptions = {
  /** Compute 1.5 x IQR Tukey whiskers and capped outlier points. Default true. */
  outliers?: boolean;
};

/**
 * Per-category continuous quartiles (`q1`, `median`, `q3`), whiskers (`low`, `high`), `min`/`max`/`n`, and optional
 * capped outlier points beyond 1.5 x IQR, returned in one query distinguished by `__kind` (`'box'` | `'outlier'`).
 */
export function buildBoxplotQuery(
  spec: QuerySpec,
  source: SqlSource,
  extraFilters: readonly FilterPredicate[] = [],
  options: BoxplotQueryOptions = {},
): string | null {
  const [dim0, dim1] = spec.dimensions;
  if (!dim0 || !dim1) return null;

  const catField = source.fields.find((f) => f.id === dim0.fieldId);
  const valField = source.fields.find((f) => f.id === dim1.fieldId);
  if (!catField) throw new Error(`Unknown field "${dim0.fieldId}" in source "${source.table}"`);
  if (!valField) throw new Error(`Unknown field "${dim1.fieldId}" in source "${source.table}"`);
  if (valField.type !== "number") throw new Error(`Box plot value field "${valField.name}" must be numeric`);

  const dialect = dialectOf(source);
  const dbl = dialect.types.double;
  const bi = dialect.types.bigint;
  const catExpr = dimensionExpr(dim0, source);
  const rawV = dimensionExpr(dim1, source);
  const valExpr = `CAST(${rawV} AS ${dbl})`;
  const table = dialect.tableRef(source.table);
  const baseWhere = buildWhereClause([...spec.filters, ...extraFilters], source);
  // x - x = 0 is false for NULL, NaN and ±Infinity in every dialect, none of which has a place on the axis.
  const finite = dialect.finite?.(valExpr) ?? `${valExpr} - ${valExpr} = 0`;
  const nonNullWhere = baseWhere ? ` ${baseWhere} AND ${finite}` : ` WHERE ${finite}`;

  const d0Sort = spec.sort.find((s) => s.column === "d0" && (s.dir === "asc" || s.dir === "desc"));
  const orderBy = d0Sort
    ? dialect.orderTerm("__d0", d0Sort.dir === "asc" ? "ASC NULLS LAST" : "DESC NULLS LAST")
    : catField.type === "date"
      ? dialect.orderTerm("__d0", "ASC NULLS LAST")
      : `${dialect.orderTerm("__med", "DESC NULLS LAST")}, ${dialect.orderTerm("__d0", "ASC NULLS LAST")}`;

  const rankedSelect = `SELECT __d0, __q1, __med, __q3, __min, __max, __n, ROW_NUMBER() OVER (ORDER BY ${orderBy}) AS __pos FROM bp_q`;
  const topBody = spec.limit !== undefined ? dialect.qualify(rankedSelect, `__pos <= ${validateLimit(spec.limit)}`) : rankedSelect;

  const ctes: string[] = [
    dialect.quartilesCte("bp_q", { table, where: nonNullWhere, categoryExpr: catExpr, valueExpr: valExpr }),
    dialect.materializedCte("bp_top", topBody),
  ];

  if (options.outliers === false) {
    return (
      `WITH ${ctes.join(", ")} ` +
      `SELECT 'box' AS ${BOXPLOT_KIND_COLUMN}, __d0 AS d0, __min AS low, __q1 AS q1, __med AS median, __q3 AS q3, ` +
      `__max AS high, __min AS min, __max AS max, __n AS n, CAST(NULL AS ${dbl}) AS outlier, __pos AS ${BOXPLOT_POS_COLUMN} ` +
      `FROM bp_top ORDER BY ${BOXPLOT_POS_COLUMN} ASC`
    );
  }

  const any = (value: string) => anyValue(dialect, value);
  const lowerFence = "bp_top.__q1 - 1.5 * (bp_top.__q3 - bp_top.__q1)";
  const upperFence = "bp_top.__q3 + 1.5 * (bp_top.__q3 - bp_top.__q1)";

  ctes.push(
    `bp_whiskers AS (` +
      `SELECT ${any("bp_top.__d0")} AS __d0, ` +
      `LEAST(COALESCE(MIN(CASE WHEN ${valExpr} >= ${lowerFence} THEN ${valExpr} END), ${any("bp_top.__min")}), ${any("bp_top.__q1")}) AS __low, ` +
      `${any("bp_top.__q1")} AS __q1, ${any("bp_top.__med")} AS __med, ${any("bp_top.__q3")} AS __q3, ` +
      `GREATEST(COALESCE(MAX(CASE WHEN ${valExpr} <= ${upperFence} THEN ${valExpr} END), ${any("bp_top.__max")}), ${any("bp_top.__q3")}) AS __high, ` +
      `${any("bp_top.__min")} AS __min, ${any("bp_top.__max")} AS __max, ${any("bp_top.__n")} AS __n, bp_top.__pos AS __pos ` +
      `FROM ${table} JOIN bp_top ON ${dialect.notDistinct(catExpr, "bp_top.__d0")}${nonNullWhere} ` +
      `GROUP BY bp_top.__pos` +
    `)`,
    `bp_out AS (${dialect.qualify(
      `SELECT __d0, __v, __pos, ROW_NUMBER() OVER (PARTITION BY __pos ORDER BY ABS(__v - __med) DESC, __v ASC) AS __ork ` +
        `FROM (SELECT DISTINCT bp_top.__d0 AS __d0, ${valExpr} AS __v, bp_top.__med AS __med, bp_top.__pos AS __pos ` +
        `FROM ${table} JOIN bp_top ON ${dialect.notDistinct(catExpr, "bp_top.__d0")}${nonNullWhere} ` +
        `AND (${valExpr} < ${lowerFence} OR ${valExpr} > ${upperFence})) AS __bp_o`,
      `__ork <= ${MAX_BOXPLOT_OUTLIERS_PER_CATEGORY}`,
    )})`,
  );

  const boxesAndOutliers =
    `SELECT 'box' AS ${BOXPLOT_KIND_COLUMN}, __d0 AS d0, __low AS low, __q1 AS q1, __med AS median, __q3 AS q3, ` +
    `__high AS high, __min AS min, __max AS max, __n AS n, CAST(NULL AS ${dbl}) AS outlier, __pos AS ${BOXPLOT_POS_COLUMN} ` +
    `FROM bp_whiskers ` +
    `UNION ALL ` +
    `SELECT 'outlier' AS ${BOXPLOT_KIND_COLUMN}, __d0 AS d0, CAST(NULL AS ${dbl}) AS low, CAST(NULL AS ${dbl}) AS q1, ` +
    `CAST(NULL AS ${dbl}) AS median, CAST(NULL AS ${dbl}) AS q3, CAST(NULL AS ${dbl}) AS high, ` +
    `CAST(NULL AS ${dbl}) AS min, CAST(NULL AS ${dbl}) AS max, CAST(NULL AS ${bi}) AS n, __v AS outlier, __pos AS ${BOXPLOT_POS_COLUMN} ` +
    `FROM bp_out`;
  return `WITH ${ctes.join(", ")} ${orderedBy(dialect, boxesAndOutliers, `${BOXPLOT_POS_COLUMN} ASC, ${BOXPLOT_KIND_COLUMN} ASC, ${dialect.ordersUnionsByColumn ? "outlier ASC" : dialect.orderTerm("outlier", "ASC NULLS LAST")}`)}`;
}
