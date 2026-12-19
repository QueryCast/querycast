import type { QuerySpec } from "../document/types";
import { buildWhereClause, dialectOf, dimensionExpr, metricExpr, validateLimit, type FilterPredicate, type SqlSource } from "./sql";

export const DEFAULT_PIVOT_COLUMN_LIMIT = 20;

export type PivotRowKind = "cell" | "row" | "col" | "all";

export const PIVOT_KIND_COLUMN = "__kind";
/** Display position of the row (1-based) for `cell` and `row` rows. */
export const PIVOT_ROW_RANK_COLUMN = "__rn";
/** Display position of the column (1-based) for `cell` and `col` rows. */
export const PIVOT_COLUMN_RANK_COLUMN = "__cn";
/** How many most detailed rows / column values exist before the limits, on `cell` and `row` / `cell` and `col` rows. */
export const PIVOT_TOTAL_ROWS_COLUMN = "__total_rows";
export const PIVOT_TOTAL_COLUMNS_COLUMN = "__total_cols";
/**
 * How many row dimensions a `cell` or `row` row is grouped by: the row dimension count for the most detailed rows, fewer
 * for a group's subtotal, whose deeper dimensions are NULL.
 */
export const PIVOT_ROW_LEVEL_COLUMN = "__lvl";

export type PivotQueryOptions = {
  /** The Total column at the right (style.pivotRowTotals). Default true. */
  rowTotals?: boolean;
  /** The Total row at the bottom (style.pivotColumnTotals). Default true. */
  columnTotals?: boolean;
  /** Each group's cells under the column dimensions (style.pivotSubtotals). Default true. */
  subtotals?: boolean;
  /** Return only the body's most detailed rows, leaving out subtotals and totals (for CSV export). */
  detailOnly?: boolean;
};

export function pivotColumnCount(spec: Pick<QuerySpec, "dimensions" | "pivotColumns">): number {
  const n = spec.pivotColumns ?? 0;
  return Number.isInteger(n) && n > 0 ? Math.min(n, spec.dimensions.length) : 0;
}

/**
 * One scan with GROUP BY GROUPING SETS, so every row is a true aggregate (averages and distinct counts equal a scorecard's)
 * however much the limits cut. `GROUPING()` (`__gid`) tells a real NULL value from a dimension a set leaves out. Rows form
 * a tree: each level orders its values by their group's own aggregate, a group's subtotal row comes first, and the row
 * limit counts only the most detailed rows.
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
  const subtotals = options.subtotals !== false;
  const detailOnly = options.detailOnly === true;

  const rowExprs = spec.dimensions.slice(0, r).map((d) => dimensionExpr(d, source));
  const colExprs = spec.dimensions.slice(r).map((d) => dimensionExpr(d, source));
  const metricExprs = spec.metrics.map((m) => metricExpr(m, source));
  const isDate = (k: number) => source.fields.find((f) => f.id === spec.dimensions[k]!.fieldId)?.type === "date";

  const dialect = dialectOf(source);
  const table = dialect.tableRef(source.table);
  const where = buildWhereClause([...spec.filters, ...extraFilters], source);
  const from = `FROM ${table}${where ? ` ${where}` : ""}`;

  const rowAliases = rowExprs.map((_, i) => `__r${i}`);
  const colAliases = colExprs.map((_, i) => `__c${i}`);
  const metricAliases = metricExprs.map((_, i) => `__m${i}`);

  // A row standing for every row exists when column totals are on (or there are no row dimensions); likewise a column
  // standing for every column. The grand total is where they meet.
  const wantsAll = metricCount > 0 && (detailOnly ? r === 0 && c === 0 : (r === 0 || columnTotals) && (c === 0 || rowTotals));

  const distinct = [...new Set([...rowExprs, ...colExprs])];
  // GROUPING(e1, ..., en): bit (n - 1 - i) is 1 when the set does not group by e_i.
  const gidOf = (exprs: string[]) => distinct.reduce((gid, e, i) => (exprs.includes(e) ? gid : gid | (1 << (distinct.length - 1 - i))), 0);
  const rowSet = (k: number) => rowExprs.slice(0, k + 1);
  // Group levels: row dimension prefixes shorter than all of them, skipping one that groups like the next (a repeated field).
  const groupLevels = Array.from({ length: Math.max(0, r - 1) }, (_, k) => k).filter((k) => gidOf(rowSet(k)) !== gidOf(rowSet(k + 1)));
  const rowLevels = r > 0 ? [r - 1, ...groupLevels] : [];
  const cellLevels = r > 0 && c > 0 ? [r - 1, ...(!detailOnly && subtotals ? groupLevels : [])] : [];
  const sets = [
    ...cellLevels.map((k) => [...rowSet(k), ...colExprs]),
    ...Array.from({ length: r }, (_, k) => rowSet(k)),
    ...(c > 0 ? [colExprs] : []),
    ...(wantsAll ? [[]] : []),
  ];
  const uniqueSets = [...new Map(sets.map((set) => [gidOf(set), [...new Set(set)]])).values()];

  const dimCols = [...rowExprs.map((e, i) => `${e} AS ${rowAliases[i]}`), ...colExprs.map((e, i) => `${e} AS ${colAliases[i]}`)];
  const metricCols = metricExprs.map((e, i) => `${e} AS ${metricAliases[i]}`);
  const aggregate =
    distinct.length === 0
      ? `SELECT ${[...metricCols, "0 AS __gid"].join(", ")} ${from}`
      : `SELECT ${[...dimCols, ...metricCols, `${dialect.grouping(distinct)} AS __gid`].join(", ")} ${from} ` +
        `GROUP BY GROUPING SETS (${uniqueSets.map((s) => `(${s.join(", ")})`).join(", ")})`;
  const ctes: string[] = [dialect.materializedCte("pv_g", aggregate)];
  const groupOf = (set: string[], cols: string[]) => `SELECT ${cols.join(", ")} FROM pv_g WHERE __gid = ${gidOf(set)}`;
  const same = (a: string, b: string, aliases: string[]) => aliases.map((x) => `${a}.${x} IS NOT DISTINCT FROM ${b}.${x}`).join(" AND ");

  if (r > 0) {
    // The order of dimension k's values within their parent group.
    const levelSort = (k: number) => {
      const terms: string[] = [];
      const seen = new Set<string>();
      for (const s of spec.sort) {
        if (seen.has(s.column) || (s.dir !== "asc" && s.dir !== "desc")) continue;
        const d = /^d(\d+)$/.exec(s.column);
        const m = /^m(\d+)$/.exec(s.column);
        const col = d && Number(d[1]) === k ? `__r${k}` : m && Number(m[1]) < metricCount ? `__m${m[1]}` : null;
        if (!col) continue;
        seen.add(s.column);
        terms.push(`${col} ${s.dir.toUpperCase()} NULLS LAST`);
      }
      if (terms.length === 0) terms.push(isDate(k) || metricCount === 0 ? `__r${k} ASC NULLS LAST` : "__m0 DESC NULLS LAST");
      // The dimension itself breaks ties, so the shown rows never change between runs.
      if (!terms.some((t) => t.startsWith(`__r${k} `))) terms.push(`__r${k} ASC NULLS LAST`);
      return terms.join(", ");
    };
    const lvlGid = (k: number) => gidOf(rowSet(k));
    const rankLvl = (k: number) => {
      for (let p = k; p < r; p++) if (rowLevels.includes(p)) return p + 1;
      return r;
    };
    // One window pass over pv_g instead of one CTE per level, so BigQuery (which inlines non-materialised CTEs)
    // still scans the base table once.
    let tree: string;
    if (rowLevels.length === 1) {
      const ranks = rowAliases.map((_, k) => `ROW_NUMBER() OVER (ORDER BY ${levelSort(k)}) AS __o${k}`);
      tree = `SELECT ${[...rowAliases, ...metricAliases, `${r} AS __lvl`, ...ranks].join(", ")} FROM pv_g WHERE __gid = ${lvlGid(r - 1)}`;
    } else {
      const lvl = `CASE __gid ${rowLevels.map((k) => `WHEN ${lvlGid(k)} THEN ${k + 1}`).join(" ")} END`;
      const innerRowCols = rowAliases.map((a, i) =>
        rowExprs.slice(0, i).includes(rowExprs[i]!) ? `CASE WHEN ${lvl} > ${i} THEN ${a} END AS ${a}` : a,
      );
      const inner = `SELECT ${[...innerRowCols, ...metricAliases, `${lvl} AS __lvl`].join(", ")} FROM pv_g WHERE __gid IN (${rowLevels.map(lvlGid).join(", ")})`;
      const s1 =
        `SELECT *, ${rowAliases.map((_, k) => `CASE WHEN __lvl = ${rankLvl(k)} THEN ROW_NUMBER() OVER (PARTITION BY __lvl ORDER BY ${levelSort(k)}) END AS __s${k}`).join(", ")} ` +
        `FROM (${inner})`;
      const orderCols = rowAliases.map((_, j) => {
        const at = rankLvl(j);
        return at === r
          ? `__s${j} AS __o${j}`
          : `CASE WHEN __lvl >= ${at} THEN MAX(__s${j}) OVER (PARTITION BY ${dialect.windowPartition(rowAliases.slice(0, j + 1))}) END AS __o${j}`;
      });
      tree = `SELECT ${[...rowAliases, ...metricAliases, "__lvl", ...orderCols].join(", ")} FROM (${s1})`;
    }
    const order = rowAliases.map((_, j) => `__o${j} ASC NULLS FIRST`).join(", ");
    const leaf = `CASE WHEN __lvl = ${r} THEN 1 END`;
    const ranked =
      `SELECT *, ROW_NUMBER() OVER (ORDER BY ${order}) AS __rn, COUNT(${leaf}) OVER () AS __nrows` +
      (spec.limit !== undefined ? `, COUNT(${leaf}) OVER (ORDER BY ${order} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS __before` : "") +
      ` FROM (${tree})`;
    // A row is kept while fewer than `limit` of the most detailed rows come before it.
    const keep = spec.limit !== undefined ? `__before < ${validateLimit(spec.limit)}` : undefined;
    ctes.push(dialect.materializedCte("pv_rows", keep === undefined ? ranked : dialect.qualify(ranked, keep)));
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
            `FROM (${groupOf(colExprs, [...colAliases, ...metricAliases])})`,
          `__crk <= ${topN}`,
        ),
      ),
      dialect.materializedCte("pv_cols", `SELECT *, ROW_NUMBER() OVER (ORDER BY ${display}) AS __cn FROM pv_top`),
    );
  }

  const nulls = (n: number) => Array.from({ length: n }, () => "NULL");
  const metricsFrom = (alias: string) => metricAliases.map((m) => `${alias}.${m}`);
  const select = (kind: PivotRowKind, dims: string[], metrics: string[], tail: [string, string, string, string, string]) =>
    `SELECT ${[...dims.map((d, i) => `${d} AS d${i}`), ...metrics.map((m, i) => `${m} AS m${i}`), `'${kind}' AS __kind`, `${tail[0]} AS __rn`, `${tail[1]} AS __cn`, `${tail[2]} AS __total_rows`, `${tail[3]} AS __total_cols`, `${tail[4]} AS __lvl`].join(", ")}`;
  const rowDims = rowAliases.map((a) => `pv_rows.${a}`);

  const parts: string[] = [];
  if (cellLevels.length > 0) {
    const cellGid = (k: number) => gidOf([...rowSet(k), ...colExprs]);
    // Batch levels with distinct __gid values into one scan of pv_g; only a column dimension duplicating a deeper row
    // dimension collides and needs a separate part.
    const batches: number[][] = [];
    for (const k of cellLevels) {
      const gid = cellGid(k);
      const batch = batches.find((b) => !b.some((other) => cellGid(other) === gid));
      if (batch) batch.push(k);
      else batches.push([k]);
    }
    for (const batch of batches) {
      if (batch.length === 1) {
        const k = batch[0]!;
        const own = rowAliases.slice(0, k + 1);
        parts.push(
          `${select("cell", [...rowDims, ...colAliases.map((a) => `pv_cols.${a}`)], metricsFrom("pv_c"), ["pv_rows.__rn", "pv_cols.__cn", "pv_rows.__nrows", "pv_cols.__ncols", "pv_rows.__lvl"])} ` +
            `FROM (${groupOf([...rowSet(k), ...colExprs], [...own, ...colAliases, ...metricAliases])}) AS pv_c ` +
            `JOIN pv_rows ON pv_rows.__lvl = ${k + 1} AND ${same("pv_c", "pv_rows", own)} JOIN pv_cols ON ${same("pv_c", "pv_cols", colAliases)}`,
        );
      } else {
        const clvl = `CASE __gid ${batch.map((k) => `WHEN ${cellGid(k)} THEN ${k + 1}`).join(" ")} END`;
        const cellRowCols = rowAliases.map((a, i) =>
          rowExprs.slice(0, i).includes(rowExprs[i]!) || colExprs.includes(rowExprs[i]!) ? `CASE WHEN ${clvl} > ${i} THEN ${a} END AS ${a}` : a,
        );
        parts.push(
          `${select("cell", [...rowDims, ...colAliases.map((a) => `pv_cols.${a}`)], metricsFrom("pv_c"), ["pv_rows.__rn", "pv_cols.__cn", "pv_rows.__nrows", "pv_cols.__ncols", "pv_rows.__lvl"])} ` +
            `FROM (SELECT ${[...cellRowCols, ...colAliases, ...metricAliases, `${clvl} AS __lvl`].join(", ")} FROM pv_g WHERE __gid IN (${batch.map(cellGid).join(", ")})) AS pv_c ` +
            `JOIN pv_rows ON pv_rows.__lvl = pv_c.__lvl AND ${same("pv_c", "pv_rows", rowAliases)} JOIN pv_cols ON ${same("pv_c", "pv_cols", colAliases)}`,
        );
      }
    }
  }
  // The `row` and `col` parts come straight from the ranking CTEs, so they are always returned: they name every shown
  // row and column even where no cell has data.
  if (r > 0 && (!detailOnly || c === 0)) {
    const where = detailOnly ? ` WHERE __lvl = ${r}` : "";
    parts.push(`${select("row", [...rowDims, ...nulls(c)], metricsFrom("pv_rows"), ["pv_rows.__rn", "NULL", "pv_rows.__nrows", "NULL", "pv_rows.__lvl"])} FROM pv_rows${where}`);
  }
  if (c > 0 && (!detailOnly || r === 0)) {
    parts.push(`${select("col", [...nulls(r), ...colAliases.map((a) => `pv_cols.${a}`)], metricsFrom("pv_cols"), ["NULL", "pv_cols.__cn", "NULL", "pv_cols.__ncols", "NULL"])} FROM pv_cols`);
  }
  if (wantsAll) {
    parts.push(`${select("all", nulls(r + c), metricsFrom("pv_all"), ["NULL", "NULL", "NULL", "NULL", "NULL"])} FROM (${groupOf([], metricAliases)}) AS pv_all`);
  }

  return `WITH ${ctes.join(", ")} ${parts.join(" UNION ALL ")} ORDER BY __rn NULLS LAST, __cn NULLS LAST`;
}
