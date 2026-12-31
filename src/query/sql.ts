import type {
  Aggregation,
  CalendarSettings,
  DimensionRef,
  Field,
  FilterClause,
  FilterCondition,
  Granularity,
  MetricRef,
  QuerySpec,
  SavedFilter,
  ScalarValue,
  SortSpec,
} from "../document/types";

import { CHART_META, isChartType, supportsBreakdown } from "../widgets/meta";
import type { PeriodOffset } from "./calendar";
import { duckdbDialect, fieldDateKind, orderedBy, type DateComparison, type DateKind, type SqlDialect } from "./dialect";
import { compileFormula, isCalculatedField } from "./formula";
import type { ParameterBinding } from "./parameters";
import type { SavedFilterPredicate } from "./savedFilters";
import { escapeLike } from "./sqlValues";

export { quoteIdent, sqlLiteral } from "./sqlValues";

export type FilterPredicate = FilterClause | SavedFilterPredicate;

export type SqlSource = {
  table: string;
  fields: Field[];
  calendar?: Partial<CalendarSettings>;
  parameters?: readonly ParameterBinding[];
  /** Absent = DuckDB. */
  dialect?: SqlDialect;
  /** How much SQL formulas may still add to this request's statements. Absent = any amount. */
  formulaBudget?: { left: number };
};

export function dialectOf(source: Pick<SqlSource, "dialect">): SqlDialect {
  return source.dialect ?? duckdbDialect;
}

const VALID_GRANULARITIES: ReadonlySet<Granularity> = new Set([
  "year",
  "quarter",
  "month",
  "week",
  "day",
  "fiscalYear",
  "fiscalQuarter",
  "fiscalPeriod",
]);

const VALID_AGGREGATIONS: ReadonlySet<Aggregation> = new Set([
  "sum",
  "avg",
  "min",
  "max",
  "count",
  "count_distinct",
]);

function findField(fieldId: string, source: SqlSource): Field {
  const field = source.fields.find((f) => f.id === fieldId);
  if (!field) {
    throw new Error(`Unknown field "${fieldId}" in source "${source.table}"`);
  }
  return field;
}

function fieldExpr(field: Field, source: SqlSource): { sql: string; aggregated: boolean } {
  if (!isCalculatedField(field)) {
    const dialect = dialectOf(source);
    const column = dialect.quoteIdent(field.id);
    return { sql: field.type === "boolean" && dialect.booleanColumn ? dialect.booleanColumn(column) : column, aggregated: false };
  }
  const dialect = dialectOf(source);
  const { sql, aggregated, type, constant } = compileFormula(field.formula, source.fields, {
    fieldId: field.id,
    parameters: source.parameters,
    ...(source.dialect && { dialect: source.dialect }),
  });
  if (source.formulaBudget && (source.formulaBudget.left -= sql.length) < 0) throw new Error("This uses too many calculated fields at once.");
  const value = type === "boolean" ? asBoolean(sql, source) : sql;
  const anyColumn = constant && dialect.perRow ? source.fields.find((f) => !isCalculatedField(f)) : undefined;
  return { sql: anyColumn ? dialect.perRow!(value, dialect.quoteIdent(anyColumn.id)) : value, aggregated };
}

const asBoolean = (condition: string, source: SqlSource) => dialectOf(source).asBoolean?.(condition) ?? condition;

/** A field as a filter or a group sees it. */
function dimensionColumn(sql: string, field: Field, source: SqlSource): string {
  if (isCalculatedField(field) || field.nativeType === undefined) return sql;
  return dialectOf(source).dimensionColumn?.(sql, field.nativeType) ?? sql;
}

const addend = (sql: string, agg: "sum" | "avg", field: Field, source: SqlSource) =>
  dialectOf(source).addend?.(sql, agg, isCalculatedField(field) ? undefined : field.nativeType) ?? sql;

export const anyValue = (dialect: SqlDialect, value: string): string => dialect.aggregates.anyValue?.(value) ?? `ANY_VALUE(${value})`;

const orderedCte = (dialect: SqlDialect, select: string): string => dialect.orderedCte?.(select) ?? select;

export const limitClause = (dialect: SqlDialect, count: number, offset?: number, ordered = true): string =>
  dialect.limit?.(count, offset ?? 0, ordered) ?? `LIMIT ${count}${offset === undefined ? "" : ` OFFSET ${offset}`}`;

function dimensionDateKind(dim: DimensionRef, field: Field, source: SqlSource): DateKind {
  return dim.granularity !== undefined ? "DATE" : fieldDateKind(field, dialectOf(source));
}

function tableRef(source: SqlSource): string {
  return dialectOf(source).tableRef(source.table);
}

export function dimensionExpr(dim: DimensionRef, source: SqlSource): string {
  const field = findField(dim.fieldId, source);
  const { sql: col, aggregated } = fieldExpr(field, source);
  if (aggregated) {
    throw new Error(`Aggregated field "${field.name}" can only be used as a metric`);
  }

  if (field.type === "date" && dim.granularity !== undefined) {
    if (!VALID_GRANULARITIES.has(dim.granularity)) {
      throw new Error(`Invalid date granularity: "${String(dim.granularity)}"`);
    }
    return dialectOf(source).dateBucket(dim.granularity, col, source.calendar, fieldDateKind(field, dialectOf(source)));
  }

  return dimensionColumn(col, field, source);
}

export type Reaggregation = { agg: "sum" | "avg" | "min" | "max" | "count"; col: string };

/**
 * Sum, min, max and counts rebuild from per-group partial results directly, avg from a sum and a count. Not
 * count_distinct or an aggregated calculated field (median, ratios...).
 */
export function reaggregation(m: MetricRef, source: SqlSource): Reaggregation | null {
  if (m.fieldId === "*") return { agg: "count", col: "*" };
  const field = findField(m.fieldId, source);
  const { sql: col, aggregated } = fieldExpr(field, source);
  if (aggregated || m.agg === undefined || m.agg === "count_distinct" || !VALID_AGGREGATIONS.has(m.agg)) return null;
  return { agg: m.agg, col: m.agg === "avg" ? addend(col, "avg", field, source) : col };
}

export function metricExpr(m: MetricRef, source: SqlSource): string {
  if (m.fieldId === "*") {
    if (m.agg !== "count") {
      throw new Error(`Wildcard field "*" is only valid with "count" aggregation, got "${String(m.agg)}"`);
    }
    return "COUNT(*)";
  }

  const field = findField(m.fieldId, source);
  const { sql: col, aggregated } = fieldExpr(field, source);
  // An aggregated field already carries its aggregation, so a metric slot refers to it as-is.
  if (aggregated) return col;

  if (m.agg === undefined || !VALID_AGGREGATIONS.has(m.agg)) {
    throw new Error(`Invalid aggregation: "${String(m.agg)}"`);
  }

  switch (m.agg) {
    case "sum":
      return `SUM(${addend(col, "sum", field, source)})`;
    case "avg":
      return `AVG(${addend(col, "avg", field, source)})`;
    case "min":
      return `MIN(${col})`;
    case "max":
      return `MAX(${col})`;
    case "count":
      return `COUNT(${col})`;
    case "count_distinct":
      return `COUNT(DISTINCT ${col})`;
  }
}

/** `<=` with a date-only value includes the whole day. */
function dateBoundExpr(
  expr: string,
  op: DateComparison,
  value: string | number,
  bound: "from" | "to",
  fieldId: string,
  kind: DateKind,
  source: SqlSource,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `Date range filter "${bound}" for field "${fieldId}" must be a non-empty ISO date string`,
    );
  }
  return dialectOf(source).dateCompare(expr, op, value, kind);
}

function inExpr(expr: string, values: readonly ScalarValue[], source: SqlSource): string {
  const dialect = dialectOf(source);
  if (values.length === 0) {
    return dialect.booleans?.never ?? "FALSE";
  }

  let hasNull = false;
  const seenLiterals = new Set<string>();
  const nonNullLiterals: string[] = [];

  for (const v of values) {
    if (v === null) {
      hasNull = true;
    } else {
      const lit = dialect.literal(v);
      if (!seenLiterals.has(lit)) {
        seenLiterals.add(lit);
        nonNullLiterals.push(lit);
      }
    }
  }

  if (nonNullLiterals.length === 0) {
    return `${expr} IS NULL`;
  }
  // The same selection in any click order writes the same SQL, so the database's result cache can serve it.
  if (dialect.canonicalInLists) nonNullLiterals.sort();

  const inPart = `${expr} IN (${nonNullLiterals.join(", ")})`;
  if (hasNull) {
    return `(${inPart} OR ${expr} IS NULL)`;
  }
  return inPart;
}

function startsWithPredicate(expr: string, text: string, source: SqlSource): string {
  return dialectOf(source).likeInsensitive(expr, `${escapeLike(text)}%`);
}

/** Case-insensitive, `text` taken literally. */
export function containsExpr(expr: string, text: string, source: Pick<SqlSource, "dialect">): string {
  return dialectOf(source).likeInsensitive(expr, `%${escapeLike(text)}%`);
}

function conditionExpr(cond: FilterCondition, filterName: string, source: SqlSource): string {
  const field = source.fields.find((f) => f.id === cond.fieldId);
  if (!field) {
    throw new Error(`Filter “${filterName}” uses a field that no longer exists`);
  }
  const { sql, aggregated } = fieldExpr(field, source);
  const expr = dimensionColumn(sql, field, source);
  if (aggregated) {
    throw new Error(`Filter “${filterName}” uses an aggregated field`);
  }
  const dialect = dialectOf(source);
  const kind = fieldDateKind(field, dialect);

  switch (cond.op) {
    case "equals":
      return inExpr(expr, cond.values ?? [], source);
    case "contains": {
      if (typeof cond.value !== "string") {
        throw new Error(`Filter “${filterName}” condition "contains" requires a text value`);
      }
      return containsExpr(expr, cond.value, source);
    }
    case "startsWith": {
      if (typeof cond.value !== "string") {
        throw new Error(`Filter “${filterName}” condition "startsWith" requires a text value`);
      }
      return startsWithPredicate(expr, cond.value, source);
    }
    case "regex": {
      if (typeof cond.value !== "string") {
        throw new Error(`Filter “${filterName}” condition "regex" requires a text pattern`);
      }
      return dialect.regexMatch(expr, cond.value);
    }
    case "isNull":
      return `${expr} IS NULL`;
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (cond.value === undefined) {
        throw new Error(`Filter “${filterName}” condition "${cond.op}" requires a value`);
      }
      if (field.type === "date") {
        if (cond.op === "lte") return dateBoundExpr(expr, "<=", cond.value, "to", field.id, kind, source);
        const opSql = cond.op === "gt" ? ">" : cond.op === "gte" ? ">=" : "<";
        const bound = cond.op === "lt" ? "to" : "from";
        return dateBoundExpr(expr, opSql, cond.value, bound, field.id, kind, source);
      }
      const opSql = cond.op === "gt" ? ">" : cond.op === "gte" ? ">=" : cond.op === "lt" ? "<" : "<=";
      return `${expr} ${opSql} ${dialect.literal(cond.value)}`;
    }
    case "between": {
      if (cond.value === undefined || cond.to === undefined) {
        throw new Error(`Filter “${filterName}” condition "between" requires both value and to`);
      }
      if (field.type === "date") {
        const lo = dateBoundExpr(expr, ">=", cond.value, "from", field.id, kind, source);
        const hi = dateBoundExpr(expr, "<=", cond.to, "to", field.id, kind, source);
        return `(${lo} AND ${hi})`;
      }
      return `(${expr} >= ${dialect.literal(cond.value)} AND ${expr} <= ${dialect.literal(cond.to)})`;
    }
  }

  throw new Error(`Unknown filter condition operator: "${String((cond as { op: unknown }).op)}"`);
}

function savedFilterExpr(filter: SavedFilter, source: SqlSource): string {
  if (filter.conditions.length === 0) return "TRUE";
  const joiner = filter.match === "any" ? " OR " : " AND ";
  const body = filter.conditions.map((c) => conditionExpr(c, filter.name, source)).join(joiner);
  const { booleans } = dialectOf(source);
  // In a WHERE a condition that is NULL already keeps no row.
  if (booleans) return filter.mode === "exclude" ? booleans.notTrue(body) : `(${body})`;
  const coalesced = `COALESCE((${body}), FALSE)`;
  return filter.mode === "exclude" ? `NOT ${coalesced}` : coalesced;
}

export function filterExpr(clause: FilterPredicate, source: SqlSource): string {
  if (clause.kind === "saved") {
    return savedFilterExpr(clause.filter, source);
  }

  const field = findField(clause.dimension.fieldId, source);
  const expr = dimensionExpr(clause.dimension, source);

  if (clause.kind === "in") {
    return inExpr(expr, clause.values, source);
  }

  if (clause.kind === "contains") {
    return clause.text === "" ? "TRUE" : containsExpr(expr, clause.text, source);
  }

  if (clause.kind === "range") {
    const parts: string[] = [];
    const dialect = dialectOf(source);

    if (field.type === "date") {
      const kind = dimensionDateKind(clause.dimension, field, source);
      if (clause.from !== undefined) {
        parts.push(dateBoundExpr(expr, ">=", clause.from, "from", field.id, kind, source));
      }
      if (clause.to !== undefined) {
        parts.push(dateBoundExpr(expr, "<=", clause.to, "to", field.id, kind, source));
      }
    } else {
      if (clause.from !== undefined) {
        parts.push(`${expr} >= ${dialect.literal(clause.from)}`);
      }
      if (clause.to !== undefined) {
        parts.push(`${expr} ${clause.toExclusive ? "<" : "<="} ${dialect.literal(clause.to)}`);
      }
    }

    if (parts.length === 0) {
      return "TRUE";
    }
    return parts.join(" AND ");
  }

  throw new Error(`Unknown filter clause kind: "${String((clause as { kind: unknown }).kind)}"`);
}

export function buildWhereClause(filters: readonly FilterPredicate[], source: SqlSource): string | null {
  if (filters.length === 0) {
    return null;
  }
  const predicates: string[] = [];
  for (const clause of filters) {
    const pred = filterExpr(clause, source);
    if (pred !== "TRUE") {
      predicates.push(pred);
    }
  }
  if (predicates.length === 0) {
    return null;
  }
  return `WHERE ${predicates.join(" AND ")}`;
}

export function validateLimit(limit: number, what = "LIMIT"): number {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new Error(`${what} must be a non-negative integer, got: ${String(limit)}`);
  }
  return limit;
}

const BASE_COLUMN = /^[dm]\d+$/;

/** A grouped column, as opposed to a comparison column such as `m0_prev` that exists only after the periods join. */
export const isBaseColumn = (column: string): boolean => BASE_COLUMN.test(column);

function sortKeys(spec: QuerySpec, fields: readonly Field[], validAliases: ReadonlySet<string>): SortSpec[] {
  const seenCols = new Set<string>();
  const validSorts: SortSpec[] = [];

  for (const s of spec.sort) {
    if (
      validAliases.has(s.column) &&
      (s.dir === "asc" || s.dir === "desc") &&
      !seenCols.has(s.column)
    ) {
      seenCols.add(s.column);
      validSorts.push(s);
    }
  }

  if (!validSorts.length && spec.dimensions.length) {
    const date = fields.find((f) => f.id === spec.dimensions[0]!.fieldId)?.type === "date";
    validSorts.push(date || !spec.metrics.length ? { column: "d0", dir: "asc" } : { column: "m0", dir: "desc" });
  }
  return validSorts;
}

/**
 * Every dimension the sort leaves out breaks ties, so the rows a limit, a page or a row calculation sees, and their
 * order, are the same on every engine and every run.
 */
function buildOrderByClause(
  spec: QuerySpec,
  source: SqlSource,
  validAliases: ReadonlySet<string>,
  basePrefix = "",
  /** What a column is computed from, where the same SELECT names it. */
  columnSource: (column: string, dimension: string | undefined) => string | undefined = () => undefined,
): string {
  const validSorts = sortKeys(spec, source.fields, validAliases);
  const exprs = spec.dimensions.map((dim) => dimensionExpr(dim, source));
  exprs.forEach((expr, i) => {
    // A repeated dimension breaks no ties, and merged live queries select it under its first alias only.
    if (exprs.indexOf(expr) === i && !validSorts.some((s) => s.column === `d${i}`)) validSorts.push({ column: `d${i}`, dir: "asc" });
  });
  const terms = validSorts.map(({ column, dir }) => {
    const prefix = isBaseColumn(column) ? basePrefix : "";
    const grouped = columnSource(column, column.startsWith("d") ? exprs[Number(column.slice(1))] : undefined);
    return dialectOf(source).orderTerm(`${prefix}${column}`, dir === "asc" ? "ASC NULLS LAST" : "DESC NULLS LAST", grouped);
  });
  return terms.length ? `ORDER BY ${terms.join(", ")}` : "";
}

/** Whether a metric decides the row order, so two periods can put the same rows in different orders. */
export function ordersRowsByMetric(spec: QuerySpec, fields: readonly Field[], breakdown = false): boolean {
  // A breakdown orders its categories by d0 or a metric and ignores any other sort.
  const dimensions = breakdown ? spec.dimensions.slice(0, 1) : spec.dimensions;
  const aliases = new Set([...dimensions.map((_, i) => `d${i}`), ...spec.metrics.map((_, i) => `m${i}`)]);
  return sortKeys(spec, fields, aliases).some((s) => s.column.startsWith("m"));
}

function orderAndWindowParts(spec: QuerySpec, order: string, page: QueryPage | undefined, dialect: SqlDialect): string[] {
  const parts = order ? [order] : [];
  if (page) {
    parts.push(limitClause(dialect, validateLimit(page.limit), validateLimit(page.offset), Boolean(order)));
  } else if (spec.limit !== undefined) {
    parts.push(limitClause(dialect, validateLimit(spec.limit), undefined, Boolean(order)));
  }
  return parts;
}

function shownMetric(metric: MetricRef, i: number, source: SqlSource, order: string, partition = "", total = `SUM(m${i}) OVER ()`): string {
  const value = `m${i}`;
  if (!metric.showAs) return value;
  const double = dialectOf(source).types.double;
  const number = `CAST(${value} AS ${double})`;
  const ordered = [partition, order].filter(Boolean).join(" ");
  switch (metric.showAs) {
    case "runningTotal":
      return order ? `SUM(${value}) OVER (${ordered} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)` : value;
    case "percentOfTotal":
      return `${number} / NULLIF(${total}, 0)`;
    case "difference":
    case "percentChange": {
      // A table's totals row has no previous row.
      if (!order) return `CAST(NULL AS ${double})`;
      const previous = `LAG(${number}) OVER (${ordered})`;
      const difference = `(${number} - ${previous})`;
      return metric.showAs === "difference" ? difference : `${difference} / NULLIF(ABS(${previous}), 0)`;
    }
    default:
      throw new Error(`Unknown metric calculation: ${String(metric.showAs)}`);
  }
}

const shareIndices = (spec: QuerySpec) => spec.metrics.flatMap((m, i) => (m.showAs === "percentOfTotal" ? [i] : []));

// Each share's denominator, `__t<i>`: its metric summed over every filtered group, so averages and distinct counts add up.
function groupSums(dialect: SqlDialect, shares: readonly number[], metricExprs: readonly string[], from: string, groupBy: readonly string[]): string {
  const values = shares.map((i) => `${metricExprs[i]} AS __v${i}`).join(", ");
  return `SELECT ${shares.map((i) => `SUM(__v${i}) AS __t${i}`).join(", ")} FROM ${dialect.subquery(`SELECT ${values} FROM ${from} GROUP BY ${groupBy.join(", ")}`)}`;
}

/**
 * A totals row's share is its groups' sum over itself, as the rows' shares add up: 100%, or blank when the groups sum
 * to zero. Gives each share's column and the join that brings in the sums.
 */
function totalsShares(spec: QuerySpec, source: SqlSource, from: string, totalsOf: readonly DimensionRef[]) {
  const shares = spec.dimensions.length === 0 && totalsOf.length > 0 ? shareIndices(spec) : [];
  if (shares.length === 0) return { column: (): string | undefined => undefined, join: "" };
  const double = dialectOf(source).types.double;
  const metricExprs = spec.metrics.map((m) => metricExpr(m, source));
  const groupBy = [...new Set(totalsOf.map((d) => dimensionExpr(d, source)))];
  return {
    column: (i: number) => (shares.includes(i) ? `CAST(__t${i} AS ${double}) / NULLIF(__t${i}, 0)` : undefined),
    join: ` CROSS JOIN (${groupSums(dialectOf(source), shares, metricExprs, from, groupBy)}) AS __groups`,
  };
}

/** `totalsOf` makes this a table's totals row: the table's dimensions, which its shares' groups need. */
export function buildQuery(
  spec: QuerySpec,
  source: SqlSource,
  extraFilters: readonly FilterPredicate[] = [],
  page?: QueryPage,
  totalsOf: readonly DimensionRef[] = [],
): string | null {
  if (spec.dimensions.length === 0 && spec.metrics.length === 0) {
    return null;
  }

  const selectItems: string[] = [];
  const groupByExprs: string[] = [];
  const seenGroupBy = new Set<string>();
  const validAliases = new Set<string>();

  for (let i = 0; i < spec.dimensions.length; i++) {
    const dim = spec.dimensions[i]!;
    const expr = dimensionExpr(dim, source);
    const alias = `d${i}`;
    selectItems.push(`${expr} AS ${alias}`);
    validAliases.add(alias);
    if (!seenGroupBy.has(expr)) {
      seenGroupBy.add(expr);
      groupByExprs.push(expr);
    }
  }

  for (let i = 0; i < spec.metrics.length; i++) {
    const metric = spec.metrics[i]!;
    const expr = metricExpr(metric, source);
    const alias = `m${i}`;
    selectItems.push(`${expr} AS ${alias}`);
    validAliases.add(alias);
  }
  if (page) selectItems.push(`${rowCountExpr(spec)} AS ${ROW_COUNT_COLUMN}`);

  const parts: string[] = [
    `SELECT ${selectItems.join(", ")}`,
    `FROM ${tableRef(source)}`,
  ];

  const allFilters: readonly FilterPredicate[] =
    extraFilters.length > 0 ? [...spec.filters, ...extraFilters] : spec.filters;
  const whereClause = buildWhereClause(allFilters, source);
  if (whereClause) {
    parts.push(whereClause);
  }

  if (groupByExprs.length > 0) {
    parts.push(`GROUP BY ${groupByExprs.join(", ")}`);
  }

  const calculate = spec.metrics.some((m) => m.showAs);
  const order = calculate
    ? buildOrderByClause(spec, source, validAliases, "__base.")
    : buildOrderByClause(spec, source, validAliases, "", (column, dimension) => dimension ?? metricExpr(spec.metrics[Number(column.slice(1))]!, source));
  let sql = parts.join(" ");
  if (calculate) {
    const totals = totalsShares(spec, source, `${tableRef(source)}${whereClause ? ` ${whereClause}` : ""}`, totalsOf);
    const columns = [
      ...spec.dimensions.map((_, i) => `d${i}`),
      ...spec.metrics.map((m, i) => `${totals.column(i) ?? shownMetric(m, i, source, order)} AS m${i}`),
    ];
    if (page) columns.push(ROW_COUNT_COLUMN);
    sql = `SELECT ${columns.join(", ")} FROM (${sql}) AS __base${totals.join}`;
  }
  // Only then: merged live queries need the plain shape. A calculated chart names its columns by subquery already.
  if (!calculate && dialectOf(source).ordered && source.fields.some((f) => validAliases.has(f.id))) sql = `SELECT * FROM (${sql})`;
  return [sql, ...orderAndWindowParts(spec, order, page, dialectOf(source))].join(" ");
}

export type QueryPage = { limit: number; offset: number };

/**
 * A paged query also returns, on every row, how many rows all pages hold (what `buildRowCountQuery` counts), so a
 * pager needs no second scan. The caller removes this column; only an empty page leaves it to the count query.
 */
export const ROW_COUNT_COLUMN = "__rows";

function rowCountExpr(spec: QuerySpec): string {
  return spec.limit === undefined ? "COUNT(*) OVER ()" : `LEAST(COUNT(*) OVER (), ${validateLimit(spec.limit)})`;
}

export function buildRowCountQuery(spec: QuerySpec, source: SqlSource, extraFilters: readonly FilterPredicate[] = []): string | null {
  const inner = buildQuery({ ...spec, metrics: spec.dimensions.length > 0 ? [] : spec.metrics, sort: [], limit: undefined }, source, extraFilters);
  if (inner === null) return null;
  const count = spec.limit === undefined ? "COUNT(*)" : `LEAST(COUNT(*), ${validateLimit(spec.limit)})`;
  return `SELECT ${count} AS n FROM ${dialectOf(source).subquery(inner)}`;
}

export type DateAlignment = {
  fieldId: string;
  offset: PeriodOffset;
};

function previousBucket(expr: string, dim: DimensionRef, offset: PeriodOffset, source: SqlSource): string {
  const dialect = dialectOf(source);
  const kind = dimensionDateKind(dim, findField(dim.fieldId, source), source);
  const shifted = "days" in offset
    ? dialect.addInterval(expr, -validateLimit(-offset.days), "DAY", kind)
    : dialect.addInterval(expr, -validateLimit(-offset.months), "MONTH", kind);
  return dim.granularity ? dialect.dateBucket(dim.granularity, shifted, source.calendar, kind) : shifted;
}

/** Limit the finished comparison to the current axis, after each period's window calculations. */
export function onComparisonAxis(previous: string, axis: string, dim: DimensionRef, alignment: DateAlignment, source: SqlSource): string {
  const dialect = dialectOf(source);
  const rows = orderedCte(dialect, previous);
  if (dim.fieldId !== alignment.fieldId) {
    return `SELECT p.* FROM (${rows}) AS p JOIN (${axis}) AS c ON ${dialect.nullSafeEq("p", "c", ["d0"])}`;
  }
  // Charts match dates without a granularity by day.
  const kind = dimensionDateKind(dim, findField(dim.fieldId, source), source);
  const bucket = (expr: string) => (dim.granularity ? expr : dialect.dateBucket("day", expr, source.calendar, kind));
  const bucketed: DimensionRef = { ...dim, granularity: dim.granularity ?? "day" };
  // Charts fill gaps between dates, including comparison points with no current row.
  const start = previousBucket(bucket("MIN(d0)"), bucketed, alignment.offset, source);
  const end = previousBucket(bucket("MAX(d0)"), bucketed, alignment.offset, source);
  const bounds = `SELECT ${start} AS lo, ${end} AS hi FROM (${axis}) AS c`;
  return `SELECT p.* FROM (${rows}) AS p CROSS JOIN (${bounds}) AS dates WHERE ${bucket("p.d0")} BETWEEN dates.lo AND dates.hi`;
}

function tableJoinCondition(
  dim: DimensionRef,
  alias: string,
  alignment: DateAlignment | undefined,
  source: SqlSource,
): string {
  const dialect = dialectOf(source);
  const same = dialect.notDistinct(`__cur.${alias}`, `__prev.${alias}`);
  if (!alignment || dim.fieldId !== alignment.fieldId) return same;
  const { offset } = alignment;
  // Moving a bucket start can land inside a bucket, e.g. Monday a year ago was a weekend.
  if (dim.granularity && dim.granularity !== "day") {
    return dialect.notDistinct(previousBucket(`__cur.${alias}`, dim, offset, source), `__prev.${alias}`);
  }
  const kind = dimensionDateKind(dim, findField(dim.fieldId, source), source);
  if ("days" in offset) {
    const shifted = dialect.addInterval(`__prev.${alias}`, validateLimit(-offset.days), "DAY", kind);
    return dialect.notDistinct(`__cur.${alias}`, shifted);
  }
  const shifted = dialect.addInterval(`__prev.${alias}`, validateLimit(-offset.months), "MONTH", kind);
  const own = dialect.sameDayJoin?.(`__cur.${alias}`, `__prev.${alias}`, shifted);
  if (own !== undefined) return own;
  return `((__cur.${alias} IS NULL AND __prev.${alias} IS NULL) OR (__cur.${alias} = ${shifted} AND EXTRACT(DAY FROM __cur.${alias}) = EXTRACT(DAY FROM __prev.${alias})))`;
}

/** Joined in SQL so sorting by comparison columns, row limits and pages operate on the full result. */
export function buildTableComparisonQuery(
  spec: QuerySpec,
  source: SqlSource,
  curExtraFilters: readonly FilterPredicate[],
  prevExtraFilters: readonly FilterPredicate[],
  dateAlignment?: DateAlignment,
  page?: QueryPage,
  totalsOf: readonly DimensionRef[] = [],
): string | null {
  if (spec.dimensions.length === 0 && spec.metrics.length === 0) {
    return null;
  }
  if (spec.metrics.length === 0) {
    return buildQuery(spec, source, curExtraFilters, page);
  }

  const dialect = dialectOf(source);
  const cteSelect: string[] = [];
  const groupByExprs: string[] = [];
  const seenGroupBy = new Set<string>();
  const outerSelect: string[] = [];
  const validAliases = new Set<string>();
  const joinConditions: string[] = [];
  /** What a comparison column is computed from, where ORDER BY can't name one in an expression. */
  const comparisonSource = new Map<string, string>();

  for (let i = 0; i < spec.dimensions.length; i++) {
    const dim = spec.dimensions[i]!;
    const expr = dimensionExpr(dim, source);
    const alias = `d${i}`;
    cteSelect.push(`${expr} AS ${alias}`);
    outerSelect.push(`__cur.${alias} AS ${alias}`);
    validAliases.add(alias);
    joinConditions.push(tableJoinCondition(dim, alias, dateAlignment, source));
    if (!seenGroupBy.has(expr)) {
      seenGroupBy.add(expr);
      groupByExprs.push(expr);
    }
  }

  for (let i = 0; i < spec.metrics.length; i++) {
    const metric = spec.metrics[i]!;
    const expr = metricExpr(metric, source);
    const alias = `m${i}`;
    const prevAlias = `${alias}_prev`;
    const deltaAlias = `${alias}_delta`;
    const pctAlias = `${alias}_pct`;
    const shown = metric.showAs ? `__shown${i}` : alias;
    const curVal = `CAST(__cur.${shown} AS ${dialect.types.double})`;
    const prevVal = `CAST(__prev.${shown} AS ${dialect.types.double})`;

    cteSelect.push(`${expr} AS ${alias}`);
    const delta = `(${curVal} - ${prevVal})`;
    const pct = `CASE WHEN __cur.${shown} IS NULL OR __prev.${shown} IS NULL OR __prev.${shown} = 0 THEN NULL ELSE (${curVal} - ${prevVal}) / ABS(${prevVal}) END`;
    outerSelect.push(`__cur.${shown} AS ${alias}`, `__prev.${shown} AS ${prevAlias}`, `${delta} AS ${deltaAlias}`, `${pct} AS ${pctAlias}`);
    if (dialect.groupsByExpression) comparisonSource.set(prevAlias, `__prev.${shown}`).set(deltaAlias, delta).set(pctAlias, pct);
    validAliases.add(alias);
    validAliases.add(prevAlias);
    validAliases.add(deltaAlias);
    validAliases.add(pctAlias);
  }

  const table = tableRef(source);
  const groupBy = groupByExprs.length > 0 ? ` GROUP BY ${groupByExprs.join(", ")}` : "";
  // Comparison columns only exist after the join. Each period first computes its own windows over all its groups.
  const baseAliases = new Set([...validAliases].filter(isBaseColumn));
  const windowOrder = buildOrderByClause(spec, source, baseAliases);
  const calculate = spec.metrics.some((m) => m.showAs);
  const buildCte = (extra: readonly FilterPredicate[], countRows = false) => {
    const where = buildWhereClause(extra.length > 0 ? [...spec.filters, ...extra] : spec.filters, source);
    const from = `${table}${where ? ` ${where}` : ""}`;
    // The current period's rows are the table's rows (the previous period only joins onto them).
    const select = countRows ? [...cteSelect, `COUNT(*) OVER () AS ${ROW_COUNT_COLUMN}`] : cteSelect;
    const grouped = `SELECT ${select.join(", ")} FROM ${from}${groupBy}`;
    if (!calculate) return grouped;
    const totals = totalsShares(spec, source, from, totalsOf);
    const calculations = spec.metrics.flatMap((m, i) =>
      m.showAs ? [`${totals.column(i) ?? shownMetric(m, i, source, windowOrder)} AS __shown${i}`] : [],
    );
    return `SELECT __base.*, ${calculations.join(", ")} FROM (${grouped}) AS __base${totals.join}`;
  };
  if (page) {
    const count = `__cur.${ROW_COUNT_COLUMN}`;
    outerSelect.push(`${spec.limit === undefined ? count : `LEAST(${count}, ${validateLimit(spec.limit)})`} AS ${ROW_COUNT_COLUMN}`);
  }

  const parts: string[] = [
    `WITH __cur AS (${buildCte(curExtraFilters, page !== undefined)}), __prev AS (${buildCte(prevExtraFilters)})`,
    `SELECT ${outerSelect.join(", ")}`,
    joinConditions.length === 0
      ? "FROM __cur CROSS JOIN __prev"
      : `FROM __cur LEFT JOIN __prev ON ${joinConditions.join(" AND ")}`,
  ];

  const order = buildOrderByClause(spec, source, validAliases, calculate ? "__cur." : "", (column) => (isBaseColumn(column) ? `__cur.${column}` : comparisonSource.get(column)));
  parts.push(...orderAndWindowParts(spec, order, page, dialect));

  return parts.join(" ");
}

export const PIE_OTHER_COLUMN = "other";

/**
 * The `maxSlices` largest positive slices plus at most one "Other" row (`d0` NULL, `other` TRUE) summing the rest, so a
 * column with thousands of values returns `maxSlices + 1` rows.
 */
export function buildPieQuery(
  spec: QuerySpec,
  source: SqlSource,
  extraFilters: readonly FilterPredicate[],
  maxSlices: number,
): string | null {
  if (spec.dimensions.length !== 1 || spec.metrics.length !== 1) return buildQuery({ ...spec, limit: undefined }, source, extraFilters);
  const grouped = buildQuery({ ...spec, sort: [], limit: undefined }, source, extraFilters);
  if (grouped === null) return null;
  const n = validateLimit(maxSlices);
  const dialect = dialectOf(source);
  const slice = `CASE WHEN __rk <= ${n} THEN __d0 END`;
  const selected = dialect.groupsByExpression ? (column: string) => (column === "d0" ? slice : "SUM(__m0)") : undefined;
  const order = buildOrderByClause(spec, source, new Set(["d0", "m0"]), "", selected);
  const orderTerms = order.replace(/^ORDER BY /, ", ");
  const other = asBoolean(`__rk > ${n}`, source);
  return [
    `WITH pie_g AS (${orderedCte(dialect, grouped)}),`,
    `pie_r AS (SELECT d0 AS __d0, m0 AS __m0, ROW_NUMBER() OVER (ORDER BY m0 DESC, ${dialect.orderTerm("d0", "ASC NULLS LAST")}) AS __rk FROM pie_g WHERE m0 > 0)`,
    `SELECT ${slice} AS d0, SUM(__m0) AS m0, ${other} AS ${PIE_OTHER_COLUMN}`,
    `FROM pie_r GROUP BY ${dialect.groupsByExpression ? `${slice}, ${other}` : "1, 3"}`,
    `ORDER BY ${PIE_OTHER_COLUMN} ASC${orderTerms}`,
  ].join(" ");
}

export const DEFAULT_BREAKDOWN_LIMIT = 10;

export function hasBreakdown(widgetType: string, spec: QuerySpec): boolean {
  return (
    supportsBreakdown(widgetType) &&
    spec.dimensions.length >= 2 &&
    (spec.metrics.length > 0 || (isChartType(widgetType) && CHART_META[widgetType].maxMetrics === 0))
  );
}

/**
 * A category's order is its aggregate over all its rows, so "top 10 months" keeps all their breakdown values.
 * `rankingFilters` ranks breakdown values over another period, so a comparison shows the current period's values.
 * When every metric re-aggregates (`reaggregation`), the table is scanned once per period; otherwise once per part.
 */
export function buildBreakdownQuery(
  spec: QuerySpec,
  source: SqlSource,
  extraFilters: readonly FilterPredicate[] = [],
  rankingFilters?: readonly FilterPredicate[],
  alignment?: DateAlignment,
): string | null {
  const [dim0, dim1] = spec.dimensions;
  if (!dim0 || !dim1 || spec.metrics.length === 0) return buildQuery(spec, source, extraFilters);

  const dialect = dialectOf(source);
  const e0 = dimensionExpr(dim0, source);
  const e1 = dimensionExpr(dim1, source);
  const metricExprs = spec.metrics.map((m) => metricExpr(m, source));
  const table = tableRef(source);
  const where = buildWhereClause(extraFilters.length > 0 ? [...spec.filters, ...extraFilters] : spec.filters, source) ?? "";
  // Ranking over another period needs that period's own categories and rows.
  const rankWhere =
    rankingFilters === undefined ? where : (buildWhereClause([...spec.filters, ...rankingFilters], source) ?? "");
  const topN = validateLimit(spec.breakdownLimit ?? DEFAULT_BREAKDOWN_LIMIT);

  const sortTerms: string[] = [];
  const seen = new Set<string>();
  for (const s of spec.sort) {
    if (seen.has(s.column) || (s.dir !== "asc" && s.dir !== "desc")) continue;
    const m = /^m(\d+)$/.exec(s.column);
    const col = s.column === "d0" ? "__d0" : m && Number(m[1]) < spec.metrics.length ? `__c${m[1]}` : null;
    if (!col) continue;
    seen.add(s.column);
    sortTerms.push(dialect.orderTerm(col, s.dir === "asc" ? "ASC NULLS LAST" : "DESC NULLS LAST"));
  }
  if (sortTerms.length === 0) {
    sortTerms.push(findField(dim0.fieldId, source).type === "date" ? dialect.orderTerm("__d0", "ASC NULLS LAST") : dialect.orderTerm("__c0", "DESC NULLS LAST"));
  }
  sortTerms.push(dialect.orderTerm("__d0", "ASC NULLS LAST"));
  const keepCats = spec.limit !== undefined ? `__crk <= ${validateLimit(spec.limit)}` : undefined;
  const calculate = spec.metrics.some((m) => m.showAs);
  // A share is of the sum of every filtered (category, breakdown value) group, as on a table, before any limit.
  const shares = shareIndices(spec);
  const ranked = (name: string, selectCats: string) => {
    const select = `SELECT __d0, ROW_NUMBER() OVER (ORDER BY ${sortTerms.join(", ")}) AS __crk FROM ${dialect.subquery(selectCats)}`;
    const keep = rankingFilters && name === "bd_cats" ? undefined : keepCats;
    return keep === undefined ? select : dialect.qualify(select, keep);
  };
  const others = Boolean(spec.breakdownOthers);
  const topOrder = `${dialect.orderTerm("__v", "DESC NULLS LAST")}, ${dialect.orderTerm("__d1", "ASC NULLS LAST")}`;
  const rankCats = rankingFilters === undefined ? "bd_cats" : "bd_rank_cats";

  const selectSeries = (ctes: string, values: string[], from: string, shareTotals: string) => {
    const finish = (query: string) => {
      const rows = alignment && keepCats && rankingFilters
        ? onComparisonAxis(query, "SELECT __d0 AS d0 FROM bd_rank_cats", dim0, alignment, source)
        : query;
      return `WITH ${ctes} ${rows}`;
    };
    const select = `SELECT bd_cats.__d0 AS d0, bd_top.__d1 AS d1, ${values.join(", ")}` +
      (others ? `, ${asBoolean("bd_top.__brk IS NULL", source)} AS other` : "");
    const group = `${from} GROUP BY bd_cats.__d0, bd_cats.__crk, bd_top.__d1, bd_top.__brk`;
    if (!calculate) return finish(`${select} ${group} ORDER BY bd_cats.__crk, ${dialect.orderTerm("bd_top.__brk", "NULLS LAST")}`);

    // Each series runs along its categories; the series rank tells a real NULL breakdown value from Others (no rank).
    const totals = shares.map((i) => `, ${anyValue(dialect, `${shareTotals}.__t${i}`)} AS __t${i}`).join("");
    const grouped = `${select}, bd_cats.__crk, bd_top.__brk${totals} ${group}`;
    const metrics = spec.metrics.map((m, i) => `${shownMetric(m, i, source, "ORDER BY __crk", "PARTITION BY __brk", `__t${i}`)} AS m${i}`);
    return finish(`SELECT d0, d1, ${metrics.join(", ")}${others ? ", other" : ""} FROM (${grouped}) AS __base ORDER BY __crk, ${dialect.orderTerm("__brk", "NULLS LAST")}`);
  };

  const reaggregations = spec.metrics.map((m) => reaggregation(m, source));
  if (reaggregations.every((r) => r !== null)) {
    // bd_g: one row per (category, breakdown value) with each metric's value and, for avg, its sum and count.
    const groupCols = [`${e0} AS __d0`, `${e1} AS __d1`, ...metricExprs.map((expr, i) => `${expr} AS __m${i}`)];
    reaggregations.forEach((r, i) => {
      if (r.agg === "avg") groupCols.push(`SUM(${r.col}) AS __s${i}`, `COUNT(${r.col}) AS __n${i}`);
    });
    groupCols.push(...shares.map((i) => `SUM(${metricExprs[i]}) OVER () AS __t${i}`));
    const grouped = (name: string, whereSql: string) =>
      dialect.materializedCte(name, `SELECT ${groupCols.join(", ")} FROM ${table} ${whereSql} GROUP BY ${e0}, ${e1}`);
    const combine = (i: number, g: string) => {
      switch (reaggregations[i]!.agg) {
        case "sum":
          return `SUM(${g}.__m${i})`;
        case "min":
          return `MIN(${g}.__m${i})`;
        case "max":
          return `MAX(${g}.__m${i})`;
        case "count":
          return `CAST(SUM(${g}.__m${i}) AS ${dialect.types.bigint})`;
        case "avg":
          return `SUM(${g}.__s${i}) / NULLIF(SUM(${g}.__n${i}), 0)`;
      }
    };
    const cats = (name: string, g: string) =>
      dialect.materializedCte(name, ranked(name, `SELECT __d0, ${spec.metrics.map((_, i) => `${combine(i, g)} AS __c${i}`).join(", ")} FROM ${g} GROUP BY __d0`));
    const rankG = rankingFilters === undefined ? "bd_g" : "bd_rg";
    const ctes =
      rankingFilters === undefined
        ? [grouped("bd_g", where), cats("bd_cats", "bd_g")]
        : [grouped("bd_g", where), grouped("bd_rg", rankWhere), cats("bd_cats", "bd_g"), cats("bd_rank_cats", "bd_rg")];
    ctes.push(
      dialect.materializedCte(
        "bd_top",
        dialect.qualify(
          `SELECT __d1, ROW_NUMBER() OVER (ORDER BY ${topOrder}) AS __brk ` +
            `FROM ${dialect.subquery(
              `SELECT ${rankG}.__d1 AS __d1, ${combine(0, rankG)} AS __v FROM ${rankG} ` +
                `JOIN ${rankCats} ON ${dialect.notDistinct(`${rankG}.__d0`, `${rankCats}.__d0`)} GROUP BY ${rankG}.__d1`,
            )}`,
          `__brk <= ${topN}`,
        ),
      ),
    );
    // A shown breakdown value is a single bd_g row, so it keeps the value aggregated from its raw rows; Others combines.
    const values = metricExprs.map((_, i) =>
      others
        ? `CASE WHEN bd_top.__brk IS NULL THEN ${combine(i, "bd_g")} ELSE ${anyValue(dialect, `bd_g.__m${i}`)} END AS m${i}`
        : `${anyValue(dialect, `bd_g.__m${i}`)} AS m${i}`,
    );
    return selectSeries(
      ctes.join(", "),
      values,
      `FROM bd_g JOIN bd_cats ON ${dialect.notDistinct("bd_g.__d0", "bd_cats.__d0")} ` +
      `${others ? "LEFT JOIN" : "JOIN"} bd_top ON ${dialect.notDistinct("bd_g.__d1", "bd_top.__d1")}`,
      "bd_g",
    );
  }

  const categoryCols = metricExprs.map((expr, i) => `${expr} AS __c${i}`).join(", ");
  const catsCte = (name: string, whereSql: string) =>
    dialect.materializedCte(name, ranked(name, `SELECT ${e0} AS __d0, ${categoryCols} FROM ${table} ${whereSql} GROUP BY ${e0}`));
  const joinCats = `JOIN bd_cats ON ${dialect.notDistinct(e0, "bd_cats.__d0")}`;
  const joinRankCats = `JOIN ${rankCats} ON ${dialect.notDistinct(e0, `${rankCats}.__d0`)}`;
  const cats = catsCte("bd_cats", where) + (rankingFilters === undefined ? "" : `, ${catsCte("bd_rank_cats", rankWhere)}`);
  const top = dialect.materializedCte(
    "bd_top",
    dialect.qualify(
      `SELECT __d1, ROW_NUMBER() OVER (ORDER BY ${topOrder}) AS __brk ` +
        `FROM ${dialect.subquery(`SELECT ${e1} AS __d1, ${metricExprs[0]} AS __v FROM ${table} ${joinRankCats} ${rankWhere} GROUP BY ${e1}`)}`,
      `__brk <= ${topN}`,
    ),
  );

  const metricCols = metricExprs.map((expr, i) => `${expr} AS m${i}`);
  const joinTop = `${others ? "LEFT JOIN" : "JOIN"} bd_top ON ${dialect.notDistinct(e1, "bd_top.__d1")}`;
  if (shares.length === 0) return selectSeries(`${cats}, ${top}`, metricCols, `FROM ${table} ${joinCats} ${joinTop} ${where}`, "");
  const share = `bd_share AS (${groupSums(dialect, shares, metricExprs, `${table} ${where}`, [e0, e1])})`;
  return selectSeries(`${cats}, ${top}, ${share}`, metricCols, `FROM ${table} ${joinCats} ${joinTop} CROSS JOIN bd_share ${where}`, "bd_share");
}

export function buildDistinctValuesQuery(
  dim: DimensionRef,
  source: SqlSource,
  filters: readonly FilterPredicate[] = [],
  limit = 500,
): string {
  const expr = dimensionExpr(dim, source);
  const validLimit = validateLimit(limit);

  const parts: string[] = [
    `SELECT ${expr} AS value, COUNT(*) AS count`,
    `FROM ${tableRef(source)}`,
  ];

  const whereClause = buildWhereClause(filters, source);
  if (whereClause) {
    parts.push(whereClause);
  }

  parts.push(`GROUP BY ${expr}`);
  return `${orderedBy(dialectOf(source), parts.join(" "), `count DESC, ${dialectOf(source).orderTerm("value", "ASC NULLS LAST", expr)}`)} ${limitClause(dialectOf(source), validLimit)}`;
}

export function buildRangeQuery(
  dim: DimensionRef,
  source: SqlSource,
  filters: readonly FilterPredicate[] = [],
): string {
  const expr = dimensionExpr(dim, source);

  const parts: string[] = [
    `SELECT MIN(${expr}) AS min, MAX(${expr}) AS max`,
    `FROM ${tableRef(source)}`,
  ];

  const whereClause = buildWhereClause(filters, source);
  if (whereClause) {
    parts.push(whereClause);
  }

  return parts.join(" ");
}
