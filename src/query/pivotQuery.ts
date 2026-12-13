import type { QuerySpec } from "../document/types";
import { buildWhereClause, dialectOf, dimensionExpr, metricExpr, validateLimit, type FilterPredicate, type SqlSource } from "./sql";

export const DEFAULT_PIVOT_COLUMN_LIMIT = 20;

export type PivotRowKind = "cell" | "row" | "col" | "all";

export const PIVOT_KIND_COLUMN = "__kind";
/** Display position of the row (1-based) for `cell` and `row` rows. */
export const PIVOT_ROW_RANK_COLUMN = "__rn";
/** Display position of the column (1-based) for `cell` and `col` rows. */
export const PIVOT_COLUMN_RANK_COLUMN = "__cn";
/** How many row groups / column values exist before the limits, on `cell` and `row` / `cell` and `col` rows. */
export const PIVOT_TOTAL_ROWS_COLUMN = "__total_rows";
export const PIVOT_TOTAL_COLUMNS_COLUMN = "__total_cols";

export type PivotQueryOptions = {
  /** The Total column at the right (style.pivotRowTotals). Default true. */
  rowTotals?: boolean;
  /** The Total row at the bottom (style.pivotColumnTotals). Default true. */
  columnTotals?: boolean;
};

export function pivotColumnCount(spec: Pick<QuerySpec, "dimensions" | "pivotColumns">): number {
  const n = spec.pivotColumns ?? 0;
  return Number.isInteger(n) && n > 0 ? Math.min(n, spec.dimensions.length) : 0;
}

/**
 * One scan with GROUP BY GROUPING SETS over the filtered rows, so every `__kind` of row is a true aggregate: averages and
 * distinct counts equal a scorecard's, however many rows or columns the limits cut off. `GROUPING()` (`__gid`) tells a
 * NULL dimension value, which is a real value matched with `IS NOT DISTINCT FROM`, from a dimension a set leaves out.
 */
export function buildPivotQuery(
  spec: QuerySpec,
  source: SqlSource,
  extraFilters: readonly FilterPredicate[] = [],
  options: PivotQueryOptions = {},
): string | null {
  if (spec.dimensions.length === 0 && spec.metrics.length === 0) return null;
  const metricCount = spec.metrics.length;
  const c = pivotColumnCount(spec);
  const r = spec.dimensions.length - c;
  const rowTotals = options.rowTotals !== false;
  const columnTotals = options.columnTotals !== false;

  const rowExprs = spec.dimensions.slice(0, r).map((d) => dimensionExpr(d, source));
  const colExprs = spec.dimensions.slice(r).map((d) => dimensionExpr(d, source));
  const metricExprs = spec.metrics.map((m) => metricExpr(m, source));
  const rowDateFirst = r > 0 && source.fields.find((f) => f.id === spec.dimensions[0]!.fieldId)?.type === "date";

  const dialect = dialectOf(source);
  const table = dialect.tableRef(source.table);
  const where = buildWhereClause([...spec.filters, ...extraFilters], source);
  const from = `FROM ${table}${where ? ` ${where}` : ""}`;

  const rowAliases = rowExprs.map((_, i) => `__r${i}`);
  const colAliases = colExprs.map((_, i) => `__c${i}`);
  const metricAliases = metricExprs.map((_, i) => `__m${i}`);

  // A row standing for every row exists when column totals are on (or there are no row dimensions); likewise a column
  // standing for every column. The grand total is where they meet.
  const wantsAll = metricCount > 0 && (r === 0 || columnTotals) && (c === 0 || rowTotals);

  const distinct = [...new Set([...rowExprs, ...colExprs])];
  const setOf = (exprs: string[]) => new Set(exprs);
  const needed: { kind: PivotRowKind; set: Set<string> }[] = [
    ...(r > 0 && c > 0 ? [{ kind: "cell" as const, set: setOf([...rowExprs, ...colExprs]) }] : []),
    ...(r > 0 ? [{ kind: "row" as const, set: setOf(rowExprs) }] : []),
    ...(c > 0 ? [{ kind: "col" as const, set: setOf(colExprs) }] : []),
    ...(wantsAll ? [{ kind: "all" as const, set: setOf([]) }] : []),
  ];
  // GROUPING(e1, ..., en): bit (n - 1 - i) is 1 when the set does not group by e_i.
  const gidOf = (set: Set<string>) => distinct.reduce((gid, e, i) => (set.has(e) ? gid : gid | (1 << (distinct.length - 1 - i))), 0);
  const gid = Object.fromEntries(needed.map(({ kind, set }) => [kind, gidOf(set)])) as Partial<Record<PivotRowKind, number>>;
  const sets = [...new Map(needed.map(({ set }) => [gidOf(set), [...set]])).values()];

  const dimCols = [...rowExprs.map((e, i) => `${e} AS ${rowAliases[i]}`), ...colExprs.map((e, i) => `${e} AS ${colAliases[i]}`)];
  const metricCols = metricExprs.map((e, i) => `${e} AS ${metricAliases[i]}`);
  const aggregate =
    distinct.length === 0
      ? `SELECT ${[...metricCols, "0 AS __gid"].join(", ")} ${from}`
      : `SELECT ${[...dimCols, ...metricCols, `${dialect.grouping(distinct)} AS __gid`].join(", ")} ${from} ` +
        `GROUP BY GROUPING SETS (${sets.map((s) => `(${s.join(", ")})`).join(", ")})`;
  const ctes: string[] = [dialect.materializedCte("pv_g", aggregate)];
  const groupOf = (kind: PivotRowKind, cols: string[]) => `SELECT ${cols.join(", ")} FROM pv_g WHERE __gid = ${gid[kind]}`;

  if (r > 0) {
    const sortTerms: string[] = [];
    const seen = new Set<string>();
    for (const s of spec.sort) {
      if (seen.has(s.column) || (s.dir !== "asc" && s.dir !== "desc")) continue;
      const d = /^d(\d+)$/.exec(s.column);
      const m = /^m(\d+)$/.exec(s.column);
      const col = d && Number(d[1]) < r ? `__r${d[1]}` : m && Number(m[1]) < metricCount ? `__m${m[1]}` : null;
      if (!col) continue;
      seen.add(s.column);
      sortTerms.push(`${col} ${s.dir.toUpperCase()} NULLS LAST`);
    }
    if (sortTerms.length === 0) {
      sortTerms.push(rowDateFirst || metricCount === 0 ? "__r0 ASC NULLS LAST" : "__m0 DESC NULLS LAST");
    }
    // Every row dimension breaks ties, so the shown rows never change between runs.
    sortTerms.push(...rowAliases.filter((a) => !sortTerms.some((t) => t.startsWith(`${a} `))).map((a) => `${a} ASC NULLS LAST`));
    const keepRows = spec.limit !== undefined ? `__rn <= ${validateLimit(spec.limit)}` : undefined;
    const rows =
      `SELECT *, ROW_NUMBER() OVER (ORDER BY ${sortTerms.join(", ")}) AS __rn, COUNT(*) OVER () AS __nrows ` +
      `FROM (${groupOf("row", [...rowAliases, ...metricAliases])})`;
    ctes.push(dialect.materializedCte("pv_rows", keepRows === undefined ? rows : dialect.qualify(rows, keepRows)));
  }

  if (c > 0) {
    const topN = validateLimit(spec.columnLimit ?? DEFAULT_PIVOT_COLUMN_LIMIT, "Column limit");
    const rank = [...(metricCount > 0 ? ["__m0 DESC NULLS LAST"] : []), ...colAliases.map((a) => `${a} ASC NULLS LAST`)];
    const display = colAliases.map((a) => `${a} ASC NULLS LAST`).join(", ");
    ctes.push(
      dialect.materializedCte(
        "pv_top",
        dialect.qualify(
          `SELECT *, ROW_NUMBER() OVER (ORDER BY ${rank.join(", ")}) AS __crk, COUNT(*) OVER () AS __ncols ` +
            `FROM (${groupOf("col", [...colAliases, ...metricAliases])})`,
          `__crk <= ${topN}`,
        ),
      ),
      dialect.materializedCte("pv_cols", `SELECT *, ROW_NUMBER() OVER (ORDER BY ${display}) AS __cn FROM pv_top`),
    );
  }

  const nulls = (n: number) => Array.from({ length: n }, () => "NULL");
  const metricsFrom = (alias: string) => metricAliases.map((m) => `${alias}.${m}`);
  const select = (kind: PivotRowKind, dims: string[], metrics: string[], tail: [string, string, string, string]) =>
    `SELECT ${[...dims.map((d, i) => `${d} AS d${i}`), ...metrics.map((m, i) => `${m} AS m${i}`), `'${kind}' AS __kind`, `${tail[0]} AS __rn`, `${tail[1]} AS __cn`, `${tail[2]} AS __total_rows`, `${tail[3]} AS __total_cols`].join(", ")}`;

  const parts: string[] = [];
  if (r > 0 && c > 0) {
    const onRows = rowAliases.map((a) => `pv_c.${a} IS NOT DISTINCT FROM pv_rows.${a}`).join(" AND ");
    const onCols = colAliases.map((a) => `pv_c.${a} IS NOT DISTINCT FROM pv_cols.${a}`).join(" AND ");
    parts.push(
      `${select("cell", [...rowAliases.map((a) => `pv_rows.${a}`), ...colAliases.map((a) => `pv_cols.${a}`)], metricsFrom("pv_c"), ["pv_rows.__rn", "pv_cols.__cn", "pv_rows.__nrows", "pv_cols.__ncols"])} ` +
        `FROM (${groupOf("cell", [...rowAliases, ...colAliases, ...metricAliases])}) AS pv_c JOIN pv_rows ON ${onRows} JOIN pv_cols ON ${onCols}`,
    );
  }
  // The `row` and `col` parts come straight from the ranking CTEs, so they are always returned: they name every shown
  // row and column even where no cell has data.
  if (r > 0) {
    parts.push(`${select("row", [...rowAliases.map((a) => `pv_rows.${a}`), ...nulls(c)], metricsFrom("pv_rows"), ["pv_rows.__rn", "NULL", "pv_rows.__nrows", "NULL"])} FROM pv_rows`);
  }
  if (c > 0) {
    parts.push(`${select("col", [...nulls(r), ...colAliases.map((a) => `pv_cols.${a}`)], metricsFrom("pv_cols"), ["NULL", "pv_cols.__cn", "NULL", "pv_cols.__ncols"])} FROM pv_cols`);
  }
  if (wantsAll) {
    parts.push(`${select("all", nulls(r + c), metricsFrom("pv_all"), ["NULL", "NULL", "NULL", "NULL"])} FROM (${groupOf("all", metricAliases)}) AS pv_all`);
  }

  return `WITH ${ctes.join(", ")} ${parts.join(" UNION ALL ")} ORDER BY __rn NULLS LAST, __cn NULLS LAST`;
}
