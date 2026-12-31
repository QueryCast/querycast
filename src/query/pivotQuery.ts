import { orderedBy } from "./dialect";
import type { QuerySpec } from "../document/types";
import { anyValue, buildWhereClause, dialectOf, dimensionExpr, metricExpr, reaggregation, validateLimit, type FilterPredicate, type SqlSource } from "./sql";

export const DEFAULT_PIVOT_COLUMN_LIMIT = 20;
/** Metric values in the body: past this a table is slow to draw, and its result too large for the sources' byte limits. */
const MAX_PIVOT_VALUES = 500_000;

/** `cell` rows are only in a `detailOnly` result; otherwise a `row` row carries its cells in `PIVOT_CELLS_COLUMN`. */
export type PivotRowKind = "cell" | "row" | "col" | "all";

export const PIVOT_KIND_COLUMN = "__kind";
/**
 * A `row` row's cells as text: `<__cn>:<m0>,<m1>` per column with data, joined by `|`. One result row per table row keeps
 * a big pivot under the sources' row caps, which a row per cell would reach after a few hundred rows.
 */
export const PIVOT_CELLS_COLUMN = "__cells";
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
  const detailOnly = options.detailOnly === true;

  const dialect = dialectOf(source);
  const keyExprs = spec.dimensions.map((d) => dimensionExpr(d, source)).map((e) => dialect.groupingKey?.(e) ?? e);
  const rowExprs = keyExprs.slice(0, r);
  const colExprs = keyExprs.slice(r);
  const metricExprs = spec.metrics.map((m) => metricExpr(m, source));
  const isDate = (k: number) => source.fields.find((f) => f.id === spec.dimensions[k]!.fieldId)?.type === "date";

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
  const cellLevels = r > 0 && c > 0 ? (detailOnly ? [r - 1] : rowLevels) : [];
  const sets = [
    ...cellLevels.map((k) => [...rowSet(k), ...colExprs]),
    ...Array.from({ length: r }, (_, k) => rowSet(k)),
    ...(c > 0 ? [colExprs] : []),
    ...(wantsAll ? [[]] : []),
  ];
  const uniqueSets = [...new Map(sets.map((set) => [gidOf(set), [...new Set(set)]])).values()];

  const dimCols = (column: (expr: string) => string) => [
    ...rowExprs.map((e, i) => `${column(e)} AS ${rowAliases[i]}`),
    ...colExprs.map((e, i) => `${column(e)} AS ${colAliases[i]}`),
  ];
  const metricCols = metricExprs.map((e, i) => `${e} AS ${metricAliases[i]}`);
  const ctes: string[] = [];
  const reags = dialect.preAggregatesPivots && distinct.length > 1 ? spec.metrics.map((m) => reaggregation(m, source)) : null;
  const rollups = reags && reags.every((x) => x !== null) ? reags.map((x) => x!) : null;
  const baseAliases = distinct.map((_, i) => `__b${i}`);
  const aliasOf = (e: string) => baseAliases[distinct.indexOf(e)]!;
  const rowDimsFromBase = rowExprs.map((e, i) => `${aliasOf(e)} AS ${rowAliases[i]}`);
  const colDimsFromBase = colExprs.map((e, i) => `${aliasOf(e)} AS ${colAliases[i]}`);
  const rowGroupAliases = [...new Set(rowExprs.map(aliasOf))];
  const maskOf = (basis: string[], kept: string[]) => {
    const keptSet = new Set(kept);
    return basis.reduce((gid, a, i) => (keptSet.has(a) ? gid : gid | (1 << (basis.length - 1 - i))), 0);
  };
  const gMetrics = (prefix = "") =>
    (rollups ?? []).map((rg, i) => {
      switch (rg.agg) {
        case "sum":
          return `SUM(${prefix}${metricAliases[i]}) AS ${metricAliases[i]}`;
        case "min":
          return `MIN(${prefix}${metricAliases[i]}) AS ${metricAliases[i]}`;
        case "max":
          return `MAX(${prefix}${metricAliases[i]}) AS ${metricAliases[i]}`;
        case "count":
          return `COALESCE(CAST(SUM(${prefix}${metricAliases[i]}) AS ${dialect.types.bigint}), 0) AS ${metricAliases[i]}`;
        case "avg":
          return `CAST(SUM(${prefix}__s${i}) AS ${dialect.types.double}) / NULLIF(SUM(${prefix}__n${i}), 0) AS ${metricAliases[i]}`;
      }
    });
  const leafMetrics = (prefix = "") =>
    (rollups ?? []).map((rg, i) =>
      rg.agg === "avg"
        ? `CAST(${prefix}__s${i} AS ${dialect.types.double}) / NULLIF(${prefix}__n${i}, 0) AS ${metricAliases[i]}`
        : `${prefix}${metricAliases[i]} AS ${metricAliases[i]}`,
    );
  const baseMetricPass = (rollups ?? []).flatMap((rg, i) => (rg.agg === "avg" ? [`__s${i}`, `__n${i}`] : [metricAliases[i]!]));

  if (rollups) {
    // Pre-aggregate rollable metrics once at the finest grain and let each part compute only the grouping sets it needs
    // from pv_base: these engines would scan the table again for each consumer of a shared CTE, or for each set.
    const baseDims = distinct.map((e, i) => `${e} AS ${baseAliases[i]}`);
    const baseMetrics = rollups.flatMap((rg, i) =>
      rg.agg === "avg" ? [`SUM(CAST(${rg.col} AS ${dialect.types.double})) AS __s${i}`, `COUNT(${rg.col}) AS __n${i}`] : [`${metricExprs[i]} AS ${metricAliases[i]}`],
    );
    ctes.push(dialect.materializedCte("pv_base", `SELECT ${[...baseDims, ...baseMetrics].join(", ")} ${from} GROUP BY ${(dialect.groupsByExpression ? distinct : baseAliases).join(", ")}`));
  } else {
    const aggregate =
      distinct.length === 0
        ? `SELECT ${[...metricCols, "0 AS __gid"].join(", ")} ${from}`
        : dialect.groupingSets(distinct, uniqueSets, (column, gid) => `SELECT ${[...dimCols(column), ...metricCols, `${gid} AS __gid`].join(", ")} ${from}`);
    ctes.push(dialect.materializedCte("pv_g", aggregate));
  }
  const groupOf = (set: string[], cols: string[]) => `SELECT ${cols.join(", ")} FROM pv_g WHERE __gid = ${gidOf(set)}`;
  const same = (a: string, b: string, aliases: string[]) => dialect.nullSafeEq(a, b, aliases);

  /** Every column of a header CTE, where a group's own label is the same in each row under it. */
  const headerColumns = (aliases: string[], others: string[]) =>
    dialect.groupsTextByCollation && aliases.length > 1
      ? [...aliases.map((a, k) => (k < aliases.length - 1 ? `MAX(${a}) OVER (PARTITION BY ${dialect.windowPartition(aliases.slice(0, k + 1))}) AS ${a}` : a)), ...metricAliases, ...others].join(", ")
      : "*";

  const topN = validateLimit(spec.columnLimit ?? DEFAULT_PIVOT_COLUMN_LIMIT, "Column limit");
  if (c > 0) {
    const rank = [...(metricCount > 0 ? [dialect.orderTerm("__m0", "DESC NULLS LAST")] : []), ...colAliases.map((a) => dialect.orderTerm(a, "ASC NULLS LAST"))];
    const display = colAliases.map((a) => dialect.orderTerm(a, "ASC NULLS LAST")).join(", ");
    let colInput: string;
    if (rollups) {
      const colBaseAliases = [...new Set(colExprs.map(aliasOf))];
      colInput =
        colBaseAliases.length === distinct.length
          ? `SELECT ${[...colDimsFromBase, ...leafMetrics()].join(", ")} FROM pv_base`
          : `SELECT ${[...colDimsFromBase, ...gMetrics()].join(", ")} FROM pv_base GROUP BY ${colBaseAliases.join(", ")}`;
    } else {
      colInput = groupOf(colExprs, [...colAliases, ...metricAliases]);
    }
    ctes.push(
      dialect.materializedCte(
        "pv_top",
        dialect.qualify(
          `SELECT *, ROW_NUMBER() OVER (ORDER BY ${rank.join(", ")}) AS __crk, COUNT(*) OVER () AS __ncols FROM ${dialect.subquery(colInput)}`,
          `__crk <= ${topN}`,
        ),
      ),
      dialect.materializedCte("pv_cols", `SELECT ${headerColumns(colAliases, ["__crk", "__ncols"])}, ROW_NUMBER() OVER (ORDER BY ${display}) AS __cn FROM pv_top`),
    );
  }

  const packsCells = cellLevels.length > 0 && !detailOnly;
  // Include subtotals in the source cap and retain one overflow row for the client's truncation flag.
  const sourceCap = !detailOnly && dialect.resultRowLimit ? dialect.resultRowLimit + 1 : Infinity;
  const needsSourceCap = Number.isFinite(sourceCap) && (spec.limit === undefined || spec.limit * r > sourceCap);
  const maxRows = Math.min(sourceCap, (spec.limit ?? Infinity) * r);
  const cellBudget = Math.floor(MAX_PIVOT_VALUES / Math.max(1, metricCount));
  const countColumns = packsCells && maxRows * topN > cellBudget;

  if (r > 0) {
    // The order of dimension k's values within their parent group.
    const levelSort = (k: number) => {
      const terms: string[] = [];
      let ordersByItself = false;
      const seen = new Set<string>();
      for (const s of spec.sort) {
        if (seen.has(s.column) || (s.dir !== "asc" && s.dir !== "desc")) continue;
        const d = /^d(\d+)$/.exec(s.column);
        const m = /^m(\d+)$/.exec(s.column);
        const col = d && Number(d[1]) === k ? `__r${k}` : m && Number(m[1]) < metricCount ? `__m${m[1]}` : null;
        if (!col) continue;
        seen.add(s.column);
        if (col === `__r${k}`) ordersByItself = true;
        terms.push(dialect.orderTerm(col, s.dir === "asc" ? "ASC NULLS LAST" : "DESC NULLS LAST"));
      }
      if (terms.length === 0 && !isDate(k) && metricCount > 0) terms.push(dialect.orderTerm("__m0", "DESC NULLS LAST"));
      // The dimension itself breaks ties, so the shown rows never change between runs.
      if (!ordersByItself) terms.push(dialect.orderTerm(`__r${k}`, "ASC NULLS LAST"));
      return terms.join(", ");
    };
    // For wide pivots on an inlining engine, count the column groups in the row scan instead of re-running pv_cols.
    const inlineCount = countColumns && dialect.inlinesCtes;
    const width = inlineCount ? ["__width"] : [];
    const rankLvl = (k: number) => {
      for (let p = k; p < r; p++) if (rowLevels.includes(p)) return p + 1;
      return r;
    };
    let rowSource: string;
    let lvlGid: (k: number) => number;
    if (rollups && rowLevels.length === 1 && !inlineCount) {
      rowSource =
        rowGroupAliases.length === distinct.length
          ? dialect.subquery(`SELECT ${[...rowDimsFromBase, ...leafMetrics()].join(", ")} FROM pv_base`)
          : dialect.subquery(`SELECT ${[...rowDimsFromBase, ...gMetrics()].join(", ")} FROM pv_base GROUP BY ${rowGroupAliases.join(", ")}`);
      lvlGid = () => 0;
    } else if (rollups) {
      const rowScanBase = inlineCount ? baseAliases : rowGroupAliases;
      const rowGidOf = (exprs: string[]) => maskOf(rowScanBase, exprs.map(aliasOf));
      lvlGid = (k: number) => rowGidOf(rowSet(k));
      const rowScanSets = [...rowLevels.map((k) => rowSet(k)), ...(inlineCount ? [colExprs] : [])];
      const uniqueRowScanSets = [...new Map(rowScanSets.map((s) => [rowGidOf(s), [...new Set(s.map(aliasOf))]])).values()];
      const rowScan = dialect.groupingSets(rowScanBase, uniqueRowScanSets, (column, gid) =>
        `SELECT ${[...rowExprs.map((e, i) => `${column(aliasOf(e))} AS ${rowAliases[i]}`), ...gMetrics(), `${gid} AS __gid`].join(", ")} FROM pv_base`);
      rowSource = dialect.subquery(inlineCount
        ? `SELECT *, LEAST(${topN}, COUNT(CASE WHEN __gid = ${rowGidOf(colExprs)} THEN 1 END) OVER ()) AS __width FROM ${dialect.subquery(rowScan)}`
        : rowScan);
    } else {
      lvlGid = (k: number) => gidOf(rowSet(k));
      rowSource = inlineCount
        ? dialect.subquery(`SELECT *, LEAST(${topN}, COUNT(CASE WHEN __gid = ${gidOf(colExprs)} THEN 1 END) OVER ()) AS __width FROM pv_g WHERE __gid IN (${[...new Set([...rowLevels.map(lvlGid), gidOf(colExprs)])].join(", ")})`)
        : "pv_g";
    }
    // One window pass over the row aggregates instead of one CTE per level, so BigQuery (which inlines
    // non-materialised CTEs) still scans the base table once.
    let tree: string;
    if (rowLevels.length === 1) {
      const ranks = rowAliases.map((_, k) => `ROW_NUMBER() OVER (ORDER BY ${levelSort(k)}) AS __o${k}`);
      const filter = rollups && !inlineCount ? "" : ` WHERE __gid = ${lvlGid(r - 1)}`;
      tree = `SELECT ${[...rowAliases, ...metricAliases, `${r} AS __lvl`, ...ranks, ...width].join(", ")} FROM ${rowSource}${filter}`;
    } else {
      const lvl = `CASE __gid ${rowLevels.map((k) => `WHEN ${lvlGid(k)} THEN ${k + 1}`).join(" ")} END`;
      const innerRowCols = rowAliases.map((a, i) =>
        rowExprs.slice(0, i).includes(rowExprs[i]!) ? `CASE WHEN ${lvl} > ${i} THEN ${a} END AS ${a}` : a,
      );
      const inner = `SELECT ${[...innerRowCols, ...metricAliases, `${lvl} AS __lvl`, ...width].join(", ")} FROM ${rowSource} WHERE __gid IN (${rowLevels.map(lvlGid).join(", ")})`;
      const s1 =
        `SELECT *, ${rowAliases.map((_, k) => `CASE WHEN __lvl = ${rankLvl(k)} THEN ROW_NUMBER() OVER (PARTITION BY __lvl ORDER BY ${levelSort(k)}) END AS __s${k}`).join(", ")} ` +
        `FROM ${dialect.subquery(inner)}`;
      const orderCols = rowAliases.map((_, j) => {
        const at = rankLvl(j);
        return at === r
          ? `__s${j} AS __o${j}`
          : `CASE WHEN __lvl >= ${at} THEN MAX(__s${j}) OVER (PARTITION BY ${dialect.windowPartition(rowAliases.slice(0, j + 1))}) END AS __o${j}`;
      });
      tree = `SELECT ${[...rowAliases, ...metricAliases, "__lvl", ...orderCols, ...width].join(", ")} FROM ${dialect.subquery(s1)}`;
    }
    const order = rowAliases.map((_, j) => dialect.orderTerm(`__o${j}`, "ASC NULLS FIRST")).join(", ");
    const leaf = `CASE WHEN __lvl = ${r} THEN 1 END`;
    const ranked =
      `SELECT ${headerColumns(rowAliases, ["__lvl", ...rowAliases.map((_, j) => `__o${j}`), ...width])}, ROW_NUMBER() OVER (ORDER BY ${order}) AS __rn, COUNT(${leaf}) OVER () AS __nrows` +
      (spec.limit !== undefined ? `, COUNT(${leaf}) OVER (ORDER BY ${order} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS __before` : "") +
      ` FROM ${dialect.subquery(tree)}`;
    // A row is kept while fewer than `limit` of the most detailed rows come before it.
    const quals = spec.limit === undefined ? [] : [`__before < ${validateLimit(spec.limit)}`];
    if (needsSourceCap) quals.push(`__rn <= ${sourceCap}`);
    if (countColumns) quals.push(`__rn * ${inlineCount ? "__width" : "(SELECT COUNT(*) FROM pv_cols)"} <= ${cellBudget}`);
    ctes.push(dialect.materializedCte("pv_rows", quals.length === 0 ? ranked : dialect.qualify(ranked, quals.join(" AND "))));
  }

  const nulls = (n: number) => Array.from({ length: n }, () => "NULL");
  const metricsFrom = (alias: string) => metricAliases.map((m) => `${alias}.${m}`);
  const select = (kind: PivotRowKind, dims: string[], metrics: string[], tail: [string, string, string, string, string], cells = "NULL") =>
    `SELECT ${[...dims.map((d, i) => `${d} AS d${i}`), ...metrics.map((m, i) => `${m} AS m${i}`), `'${kind}' AS __kind`, `${tail[0]} AS __rn`, `${tail[1]} AS __cn`, `${tail[2]} AS __total_rows`, `${tail[3]} AS __total_cols`, `${tail[4]} AS __lvl`, ...(packsCells ? [`${cells} AS __cells`] : [])].join(", ")}`;
  const rowDims = rowAliases.map((a) => `pv_rows.${a}`);

  const parts: string[] = [];
  let packedCellsJoin: string | null = null;
  if (cellLevels.length > 0) {
    const onColumns = `JOIN pv_cols ON ${same("pv_c", "pv_cols", colAliases)}`;
    if (detailOnly) {
      const leafCells = rollups
        ? `SELECT ${[...rowDimsFromBase, ...colDimsFromBase, ...leafMetrics()].join(", ")} FROM pv_base`
        : groupOf([...rowExprs, ...colExprs], [...rowAliases, ...colAliases, ...metricAliases]);
      parts.push(
        `${select("cell", [...rowDims, ...colAliases.map((a) => `pv_cols.${a}`)], metricsFrom("pv_c"), ["pv_rows.__rn", "pv_cols.__cn", "pv_rows.__nrows", "pv_cols.__ncols", "pv_rows.__lvl"])} ` +
          `FROM (${leafCells}) AS pv_c ` +
          `JOIN pv_rows ON pv_rows.__lvl = ${r} AND ${same("pv_c", "pv_rows", rowAliases)} ${onColumns}`,
      );
    } else if (rollups) {
      if (cellLevels.length === 1) {
        packedCellsJoin =
          `SELECT ${[...rowAliases.map((a) => `pv_c.${a}`), ...metricsFrom("pv_c"), `${r} AS __lvl`, "pv_cols.__cn"].join(", ")} ` +
          `FROM (SELECT ${[...rowDimsFromBase, ...colDimsFromBase, ...leafMetrics()].join(", ")} FROM pv_base) AS pv_c ${onColumns}`;
      } else {
        // Filter pv_base to the top-N columns first, then roll up only the cell levels keyed by pv_cols.__cn.
        const cellGid = (k: number) => maskOf(rowGroupAliases, rowSet(k).map(aliasOf));
        const clvl = `CASE __gid ${cellLevels.map((k) => `WHEN ${cellGid(k)} THEN ${k + 1}`).join(" ")} END`;
        const cellRowCols = rowAliases.map((a, i) => {
          const b = aliasOf(rowExprs[i]!);
          return rowExprs.slice(0, i).includes(rowExprs[i]!) ? `CASE WHEN ${clvl} > ${i} THEN ${b} END AS ${a}` : `${b} AS ${a}`;
        });
        const cellSets = cellLevels.map((k) => [...new Set(rowSet(k).map(aliasOf)), "pv_cols.__cn"]);
        const cells = dialect.groupingSets(rowGroupAliases, cellSets, (column, gid) =>
          `SELECT ${[...rowGroupAliases.map((a) => (column(a) === a ? a : `${column(a)} AS ${a}`)), ...gMetrics("pv_b."), `${gid} AS __gid`, "pv_cols.__cn"].join(", ")} ` +
          `FROM (SELECT ${[...rowGroupAliases, ...colDimsFromBase, ...baseMetricPass].join(", ")} FROM pv_base) AS pv_b ` +
          `JOIN pv_cols ON ${same("pv_b", "pv_cols", colAliases)}`);
        packedCellsJoin = `SELECT ${[...cellRowCols, ...metricAliases, `${clvl} AS __lvl`, "__cn"].join(", ")} FROM ${dialect.subquery(cells)}`;
      }
    } else {
      // Batch levels with distinct __gid values into one scan of pv_g; only a column dimension duplicating a deeper row
      // dimension collides and needs a separate part.
      const cellGid = (k: number) => gidOf([...rowSet(k), ...colExprs]);
      const batches: number[][] = [];
      for (const k of cellLevels) {
        const gid = cellGid(k);
        const batch = batches.find((b) => !b.some((other) => cellGid(other) === gid));
        if (batch) batch.push(k);
        else batches.push([k]);
      }
      const cells = batches.map((batch) => {
        if (batch.length === 1) {
          const k = batch[0]!;
          const own = rowAliases.slice(0, k + 1);
          const pad = rowAliases.slice(k + 1).map((a) => `NULL AS ${a}`);
          return (
            `SELECT ${[...own.map((a) => `pv_c.${a}`), ...pad, ...metricsFrom("pv_c"), `${k + 1} AS __lvl`, "pv_cols.__cn"].join(", ")} ` +
            `FROM (${groupOf([...rowSet(k), ...colExprs], [...own, ...colAliases, ...metricAliases])}) AS pv_c ${onColumns}`
          );
        }
        const clvl = `CASE __gid ${batch.map((k) => `WHEN ${cellGid(k)} THEN ${k + 1}`).join(" ")} END`;
        const cellRowCols = rowAliases.map((a, i) =>
          rowExprs.slice(0, i).includes(rowExprs[i]!) || colExprs.includes(rowExprs[i]!) ? `CASE WHEN ${clvl} > ${i} THEN ${a} END AS ${a}` : a,
        );
        return (
          `SELECT ${[...rowAliases.map((a) => `pv_c.${a}`), ...metricsFrom("pv_c"), "pv_c.__lvl", "pv_cols.__cn"].join(", ")} ` +
          `FROM (SELECT ${[...cellRowCols, ...colAliases, ...metricAliases, `${clvl} AS __lvl`].join(", ")} FROM pv_g WHERE __gid IN (${batch.map(cellGid).join(", ")})) AS pv_c ${onColumns}`
        );
      });
      packedCellsJoin = cells.join(" UNION ALL ");
    }
  }
  // The `row` and `col` parts come straight from the ranking CTEs, so they are always returned: they name every shown
  // row and column even where no cell has data.
  if (r > 0 && (!detailOnly || c === 0)) {
    if (packedCellsJoin !== null) {
      const texts = metricAliases.map((m) => `COALESCE(${dialect.castText(`pv_cc.${m}`)}, '')`).join(", ',', ");
      const cell = `CASE WHEN pv_cc.__cn IS NOT NULL THEN CONCAT(${dialect.castText("pv_cc.__cn")}, ':'${texts && `, ${texts}`}) END`;
      parts.push(
        `${select("row", [...rowDims.map((d) => anyValue(dialect, d)), ...nulls(c)], metricsFrom("pv_rows").map((m) => anyValue(dialect, m)), ["pv_rows.__rn", "NULL", anyValue(dialect, "pv_rows.__nrows"), "NULL", anyValue(dialect, "pv_rows.__lvl")], dialect.aggregates.joinText(cell, "|"))} ` +
          `FROM pv_rows LEFT JOIN (${packedCellsJoin}) AS pv_cc ON pv_rows.__lvl = pv_cc.__lvl AND ${same("pv_rows", "pv_cc", rowAliases)} GROUP BY pv_rows.__rn`,
      );
    } else {
      const where = detailOnly ? ` WHERE __lvl = ${r}` : "";
      parts.push(`${select("row", [...rowDims, ...nulls(c)], metricsFrom("pv_rows"), ["pv_rows.__rn", "NULL", "pv_rows.__nrows", "NULL", "pv_rows.__lvl"])} FROM pv_rows${where}`);
    }
  }
  if (c > 0 && (!detailOnly || r === 0)) {
    parts.push(`${select("col", [...nulls(r), ...colAliases.map((a) => `pv_cols.${a}`)], metricsFrom("pv_cols"), ["NULL", "pv_cols.__cn", "NULL", "pv_cols.__ncols", "NULL"])} FROM pv_cols`);
  }
  if (wantsAll) {
    const allInput = rollups ? `SELECT ${gMetrics().join(", ")} FROM pv_base` : groupOf([], metricAliases);
    parts.push(`${select("all", nulls(r + c), metricsFrom("pv_all"), ["NULL", "NULL", "NULL", "NULL", "NULL"])} FROM (${allInput}) AS pv_all`);
  }

  // Totals and column headers come first, so a source's row cap only cuts rows off the bottom.
  return `WITH ${ctes.join(", ")} ${orderedBy(dialect, parts.join(" UNION ALL "), `${dialect.orderTerm("__rn", "NULLS FIRST")}, ${dialect.orderTerm("__cn", "NULLS FIRST")}`)}`;
}
