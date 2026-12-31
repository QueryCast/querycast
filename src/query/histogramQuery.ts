import type { QuerySpec } from "../document/types";
import {
  anyValue,
  buildWhereClause,
  DEFAULT_BREAKDOWN_LIMIT,
  dialectOf,
  dimensionExpr,
  validateLimit,
  type FilterPredicate,
  type SqlSource,
} from "./sql";

export const MIN_HISTOGRAM_BIN_COUNT = 2;
export const MAX_HISTOGRAM_BIN_COUNT = 100;
export const MAX_HISTOGRAM_BINS = 200;
export const MAX_HISTOGRAM_COMPUTED_BINS = 10_000;

/** The dimension slot that holds a distribution chart's raw numeric values, which no aggregate hides. */
export function rawValueSlot(type: string): number | undefined {
  return type === "histogram" ? 0 : type === "boxplot" ? 1 : undefined;
}

export const HISTOGRAM_BIN_COLUMN = "bin";
export const HISTOGRAM_START_COLUMN = "bin_start";
export const HISTOGRAM_END_COLUMN = "bin_end";
export const HISTOGRAM_STEP_COLUMN = "bin_step";
export const HISTOGRAM_ORIGIN_COLUMN = "bin_origin";
export const HISTOGRAM_COUNT_COLUMN = "bin_count";
export const HISTOGRAM_NULLS_COLUMN = "null_count";
export const HISTOGRAM_MIN_COLUMN = "bin_min";
export const HISTOGRAM_MAX_COLUMN = "bin_max";
export const HISTOGRAM_WHOLE_COLUMN = "bin_whole";

export type HistogramQueryOptions = {
  binCount?: number;
  binWidth?: number;
};

/**
 * Computes equal-width histogram bins in SQL across all dialects. Automatic mode chooses a 1-2-5 nice step from the
 * filtered data span using a clamped Sturges target (5 to 20 bins), keeping integer steps on whole-number data.
 * Explicit binWidth takes precedence over binCount; widths implying over 10,000 bins return a metadata-only row.
 */
export function buildHistogramQuery(
  spec: QuerySpec,
  source: SqlSource,
  extraFilters: readonly FilterPredicate[] = [],
  options: HistogramQueryOptions = {},
): string | null {
  const [dim0, dim1] = spec.dimensions;
  if (!dim0) return null;

  const valueField = source.fields.find((f) => f.id === dim0.fieldId);
  if (!valueField) throw new Error(`Unknown field "${dim0.fieldId}" in source "${source.table}"`);
  if (valueField.type !== "number") throw new Error(`Histogram value field "${valueField.name}" must be numeric`);

  if (options.binWidth !== undefined && (!Number.isFinite(options.binWidth) || options.binWidth <= 0)) {
    throw new Error(`Histogram bin width must be a positive number, got: ${String(options.binWidth)}`);
  }
  if (
    options.binCount !== undefined &&
    (!Number.isInteger(options.binCount) || options.binCount < MIN_HISTOGRAM_BIN_COUNT || options.binCount > MAX_HISTOGRAM_BIN_COUNT)
  ) {
    throw new Error(
      `Histogram bin count must be an integer from ${MIN_HISTOGRAM_BIN_COUNT} to ${MAX_HISTOGRAM_BIN_COUNT}, got: ${String(options.binCount)}`,
    );
  }

  const dialect = dialectOf(source);
  const dbl = dialect.types.double;
  const bi = dialect.types.bigint;
  const rawV = dimensionExpr(dim0, source);
  const v = `CAST(${rawV} AS ${dbl})`;
  const table = dialect.tableRef(source.table);
  const baseWhere = buildWhereClause([...spec.filters, ...extraFilters], source);
  const baseWhereSql = baseWhere ? ` ${baseWhere}` : "";
  // x - x = 0 is false for NULL, NaN and ±Infinity in every dialect; those values count as blanks.
  const finite = dialect.finite?.(v) ?? `${v} - ${v} = 0`;
  const finiteWhere = baseWhere ? ` ${baseWhere} AND ${finite}` : ` WHERE ${finite}`;
  const capDbl = `CAST(${MAX_HISTOGRAM_COMPUTED_BINS + 1}.0 AS ${dbl})`;
  const maxDbl = `CAST(${MAX_HISTOGRAM_COMPUTED_BINS}.0 AS ${dbl})`;
  const capBi = `CAST(${MAX_HISTOGRAM_COMPUTED_BINS + 1} AS ${bi})`;
  const clampBins = (expr: string) => `GREATEST(CAST(1 AS ${bi}), CAST(LEAST(${expr}, ${capDbl}) AS ${bi}))`;

  const ceil = (value: string) => dialect.ceil?.(value) ?? `CEIL(${value})`;
  const round = (value: string) => dialect.round?.(value) ?? `ROUND(${value})`;
  const once = dialect.oneRowSuffix ?? "";
  const params = dialect.computedOnce ? "hist_row" : "hist_params";
  const ctes: string[] = [
    `hist_stats AS (SELECT MIN(__x) AS __min, MAX(__x) AS __max, COUNT(__x) AS __n, COUNT(*) - COUNT(__x) AS __nulls, ` +
      `CASE WHEN COUNT(__x) > 0 AND MAX(ABS(__x - ${round("__x")})) = 0 THEN 1 ELSE 0 END AS __whole ` +
      `FROM (SELECT CASE WHEN ${finite} THEN ${v} END AS __x FROM ${table}${baseWhereSql}) AS __hs)`,
  ];

  if (options.binWidth !== undefined) {
    const stepLit = `CAST(${dialect.literal(options.binWidth)} AS ${dbl})`;
    const originExpr = `FLOOR(__min / ${stepLit}) * ${stepLit}`;
    const tooMany = `(__max - __min) / ${stepLit} > ${maxDbl}`;
    ctes.push(
      `${params} AS (SELECT __min, __max, __n, __nulls, __whole, ` +
        `CASE WHEN __n > 0 AND __max > __min THEN ${stepLit} ELSE CAST(0.0 AS ${dbl}) END AS __step, ` +
        `CASE WHEN __n = 0 THEN CAST(0.0 AS ${dbl}) WHEN __max <= __min OR ${tooMany} THEN __min ELSE ${originExpr} END AS __origin, ` +
        `CASE WHEN __n = 0 THEN CAST(0 AS ${bi}) WHEN __max <= __min THEN CAST(1 AS ${bi}) WHEN ${tooMany} THEN ${capBi} ` +
        (options.binWidth === 1 ? `WHEN __whole = 1 THEN ${clampBins(`FLOOR(__max - ${originExpr}) + 1.0`)} ` : "") +
        `ELSE ${clampBins(ceil(`LEAST((__max - ${originExpr}) / ${stepLit} - 1e-12, ${capDbl})`))} END AS __bins ` +
        `FROM hist_stats${once})`,
    );
  } else if (options.binCount !== undefined) {
    const k = options.binCount;
    ctes.push(
      `hist_step AS (SELECT __min, __max, __n, __nulls, __whole, ` +
        `CASE WHEN __n = 0 OR __max <= __min THEN CAST(0.0 AS ${dbl}) ` +
        `WHEN __whole = 1 THEN GREATEST(CAST(1.0 AS ${dbl}), ${ceil(`(__max - __min) / CAST(${k} AS ${dbl})`)}) ` +
        `ELSE (__max - __min) / CAST(${k} AS ${dbl}) END AS __step FROM hist_stats)`,
      `${params} AS (SELECT __min, __max, __n, __nulls, __whole, __step, ` +
        `CASE WHEN __n = 0 THEN CAST(0.0 AS ${dbl}) ELSE __min END AS __origin, ` +
        `CASE WHEN __n = 0 THEN CAST(0 AS ${bi}) WHEN __max <= __min THEN CAST(1 AS ${bi}) ` +
        `WHEN __whole = 1 AND __step = 1.0 THEN ${clampBins(`FLOOR(__max - __min) + 1.0`)} ` +
        `WHEN __whole = 1 THEN ${clampBins(ceil(`LEAST((__max - __min) / NULLIF(__step, 0) - 1e-12, ${capDbl})`))} ` +
        `ELSE CAST(${k} AS ${bi}) END AS __bins ` +
        `FROM hist_step${once})`,
    );
  } else {
    const target = `LEAST(CAST(20.0 AS ${dbl}), GREATEST(CAST(5.0 AS ${dbl}), ${ceil(`LOG10(CAST(GREATEST(__n, 1) AS ${dbl})) / LOG10(CAST(2.0 AS ${dbl})) + 1.0`)}))`;
    const mag = `POWER(CAST(10.0 AS ${dbl}), FLOOR(LOG10(__raw)))`;
    const nice = `(CASE WHEN __raw / ${mag} <= 1.5 THEN 1.0 WHEN __raw / ${mag} <= 3.0 THEN 2.0 WHEN __raw / ${mag} <= 7.0 THEN 5.0 ELSE 10.0 END) * ${mag}`;
    const originExpr = `FLOOR(__min / NULLIF(__step, 0)) * __step`;
    ctes.push(
      `hist_raw AS (SELECT __min, __max, __n, __nulls, __whole, ` +
        `CASE WHEN __n > 0 AND __max > __min THEN (__max - __min) / ${target} ELSE CAST(1.0 AS ${dbl}) END AS __raw ` +
        `FROM hist_stats)`,
      `hist_step AS (SELECT __min, __max, __n, __nulls, __whole, ` +
        `CASE WHEN __n = 0 OR __max <= __min THEN CAST(0.0 AS ${dbl}) ` +
        `WHEN __whole = 1 THEN GREATEST(CAST(1.0 AS ${dbl}), ${nice}) ELSE ${nice} END AS __step FROM hist_raw)`,
      `${params} AS (SELECT __min, __max, __n, __nulls, __whole, __step, ` +
        `CASE WHEN __n = 0 THEN CAST(0.0 AS ${dbl}) WHEN __max > __min THEN ${originExpr} ELSE __min END AS __origin, ` +
        `CASE WHEN __n = 0 THEN CAST(0 AS ${bi}) WHEN __max <= __min THEN CAST(1 AS ${bi}) ` +
        `WHEN __whole = 1 AND __step = 1.0 THEN ${clampBins(`FLOOR((__max - ${originExpr}) / NULLIF(__step, 0)) + 1.0`)} ` +
        `ELSE ${clampBins(ceil(`LEAST((__max - ${originExpr}) / NULLIF(__step, 0) - 1e-12, ${capDbl})`))} END AS __bins ` +
        `FROM hist_step${once})`,
    );
  }

  if (dialect.computedOnce) {
    ctes.push(`hist_params AS (${dialect.computedOnce(params, ["__min", "__max", "__n", "__nulls", "__whole", "__step", "__origin", "__bins"])})`);
  }

  // Snap 1-ULP division rounding to the exact [origin + bin * step, origin + (bin + 1) * step) boundary so cross-filter
  // predicates match the exact rows each bar counts.
  const rawBinExpr =
    `CASE WHEN hist_params.__max > hist_params.__min ` +
    `THEN LEAST(hist_params.__bins - 1, GREATEST(CAST(0 AS ${bi}), CAST(FLOOR((${v} - hist_params.__origin) / NULLIF(hist_params.__step, 0)) AS ${bi}))) ` +
    `ELSE CAST(0 AS ${bi}) END`;
  const snappedBinExpr =
    `CASE WHEN __bins <= 1 OR __step <= 0 THEN CAST(0 AS ${bi}) ` +
    `WHEN __rb < __bins - 1 AND __v >= __origin + (__rb + 1) * __step THEN __rb + 1 ` +
    `WHEN __rb > 0 AND __v < __origin + __rb * __step THEN __rb - 1 ` +
    `ELSE __rb END`;
  const rowGate =
    `${finiteWhere} AND hist_params.__n > 0 AND hist_params.__bins <= ${MAX_HISTOGRAM_COMPUTED_BINS} ` +
    `AND (hist_params.__bins <= ${MAX_HISTOGRAM_BINS} OR ${v} < hist_params.__origin + CAST(${MAX_HISTOGRAM_BINS} AS ${dbl}) * hist_params.__step)`;

  if (!dim1) {
    ctes.push(
      `hist_g AS (SELECT ${snappedBinExpr} AS __bin, __bins, COUNT(*) AS __m0 ` +
        `FROM (SELECT ${v} AS __v, hist_params.__origin, hist_params.__step, hist_params.__bins, ${rawBinExpr} AS __rb ` +
        `FROM ${table} CROSS JOIN hist_params${rowGate}) AS __hb GROUP BY ${dialect.groupsByExpression ? `${snappedBinExpr}, __bins` : "1, 2"})`,
    );
    return (
      `WITH ${ctes.join(", ")} ` +
      `SELECT hist_g.__bin AS ${HISTOGRAM_BIN_COLUMN}, ` +
      `hist_params.__origin + hist_g.__bin * hist_params.__step AS ${HISTOGRAM_START_COLUMN}, ` +
      `hist_params.__origin + (hist_g.__bin + 1) * hist_params.__step AS ${HISTOGRAM_END_COLUMN}, ` +
      `hist_g.__m0 AS m0, ` +
      `hist_params.__step AS ${HISTOGRAM_STEP_COLUMN}, ` +
      `hist_params.__origin AS ${HISTOGRAM_ORIGIN_COLUMN}, ` +
      `hist_params.__bins AS ${HISTOGRAM_COUNT_COLUMN}, ` +
      `hist_params.__nulls AS ${HISTOGRAM_NULLS_COLUMN}, ` +
      `hist_params.__min AS ${HISTOGRAM_MIN_COLUMN}, ` +
      `hist_params.__max AS ${HISTOGRAM_MAX_COLUMN}, ` +
      `hist_params.__whole AS ${HISTOGRAM_WHOLE_COLUMN} ` +
      `FROM hist_params LEFT JOIN hist_g ON hist_g.__bins = hist_params.__bins ` +
      `WHERE hist_g.__bin IS NULL OR hist_g.__bin < ${MAX_HISTOGRAM_BINS} ` +
      `ORDER BY hist_g.__bin ASC`
    );
  }

  const e1 = dimensionExpr(dim1, source);
  const topN = validateLimit(spec.breakdownLimit ?? DEFAULT_BREAKDOWN_LIMIT);
  const others = Boolean(spec.breakdownOthers);
  ctes.push(
    dialect.materializedCte(
      "hist_g",
      `SELECT ${snappedBinExpr} AS __bin, __d1, __bins, COUNT(*) AS __m0 ` +
        `FROM (SELECT ${v} AS __v, ${e1} AS __d1, hist_params.__origin, hist_params.__step, hist_params.__bins, ${rawBinExpr} AS __rb ` +
        `FROM ${table} CROSS JOIN hist_params${rowGate}) AS __hb GROUP BY ${dialect.groupsByExpression ? `${snappedBinExpr}, __d1, __bins` : "1, 2, 3"}`,
    ),
    dialect.materializedCte(
      "hist_top",
      dialect.qualify(
        `SELECT __d1, ROW_NUMBER() OVER (ORDER BY ${dialect.orderTerm("__v", "DESC NULLS LAST")}, ${dialect.orderTerm("__d1", "ASC NULLS LAST")}) AS __brk ` +
          `FROM ${dialect.subquery(`SELECT __d1, CAST(SUM(__m0) AS ${bi}) AS __v FROM hist_g GROUP BY __d1`)}`,
        `__brk <= ${topN}`,
      ),
    ),
    `hist_out AS (SELECT hist_g.__bin AS __bin, hist_g.__bins AS __bins, hist_top.__brk AS __brk, ${anyValue(dialect, "hist_top.__d1")} AS __d1, ` +
      `CAST(SUM(hist_g.__m0) AS ${bi}) AS __m0` +
      (others ? `, ${dialect.asBoolean?.("hist_top.__brk IS NULL") ?? "hist_top.__brk IS NULL"} AS __other` : "") +
      ` FROM hist_g ${others ? "LEFT JOIN" : "JOIN"} hist_top ON ${dialect.notDistinct("hist_g.__d1", "hist_top.__d1")} ` +
      `WHERE hist_g.__bin < ${MAX_HISTOGRAM_BINS} ` +
      `GROUP BY hist_g.__bin, hist_g.__bins, hist_top.__brk)`,
  );

  return (
    `WITH ${ctes.join(", ")} ` +
    `SELECT hist_out.__bin AS ${HISTOGRAM_BIN_COLUMN}, ` +
    `hist_params.__origin + hist_out.__bin * hist_params.__step AS ${HISTOGRAM_START_COLUMN}, ` +
    `hist_params.__origin + (hist_out.__bin + 1) * hist_params.__step AS ${HISTOGRAM_END_COLUMN}, ` +
    `hist_out.__d1 AS d1, ` +
    `hist_out.__m0 AS m0` +
    (others ? ", hist_out.__other AS other" : "") +
    `, hist_params.__step AS ${HISTOGRAM_STEP_COLUMN}, ` +
    `hist_params.__origin AS ${HISTOGRAM_ORIGIN_COLUMN}, ` +
    `hist_params.__bins AS ${HISTOGRAM_COUNT_COLUMN}, ` +
    `hist_params.__nulls AS ${HISTOGRAM_NULLS_COLUMN}, ` +
    `hist_params.__min AS ${HISTOGRAM_MIN_COLUMN}, ` +
    `hist_params.__max AS ${HISTOGRAM_MAX_COLUMN}, ` +
    `hist_params.__whole AS ${HISTOGRAM_WHOLE_COLUMN} ` +
    `FROM hist_params LEFT JOIN hist_out ON hist_out.__bins = hist_params.__bins ` +
    `ORDER BY hist_out.__bin ASC, ${dialect.orderTerm("hist_out.__brk", "ASC NULLS LAST")}`
  );
}
