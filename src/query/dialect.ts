/**
 * A feature one dialect cannot express throws `DialectError` while compiling; it never falls back to another query.
 */
import type { CalendarSettings, Field, Granularity, ScalarValue } from "../document/types";
import { DialectError } from "./dialectError";
import { bigqueryFormula } from "./formula/bigquery";
import { truncate, type FormulaDialect } from "./formula/calls";
import { postgresFormula } from "./formula/postgres";
import { LIVE_RESULT_ROWS } from "./result";
import { quoteIdent as duckdbQuoteIdent, sqlLiteral as duckdbLiteral } from "./sqlValues";

/**
 * BigQuery's three date types, which cannot be compared with each other: a civil DATETIME and a UTC TIMESTAMP. Postgres
 * `timestamp` is a DATETIME and `timestamptz` a TIMESTAMP. DuckDB treats every date as TIMESTAMP.
 */
export type DateKind = "DATE" | "DATETIME" | "TIMESTAMP";

/** A comparison of a date expression against a literal. `<=` with a date-only value includes the whole day. */
export type DateComparison = ">=" | ">" | "<" | "<=";

export type IntervalUnit = "DAY" | "MONTH";

export type SortOrder = "ASC NULLS LAST" | "DESC NULLS LAST" | "ASC NULLS FIRST" | "NULLS LAST" | "NULLS FIRST";

export type SqlDialect = {
  readonly id: "duckdb" | "bigquery" | "postgres" | "clickhouse" | "mysql" | "sqlserver";
  /** For messages: "BigQuery sources can't…". */
  readonly label: string;
  readonly types: { readonly double: string; readonly bigint: string; readonly integer: string; readonly text: string; readonly timestamp: string; readonly boolean: string };
  /**
   * Sort `IN (…)` lists, so the same selection in any click order writes the same SQL (BigQuery's result cache is keyed
   * on the exact query text). DuckDB keeps the given order.
   */
  readonly canonicalInLists: boolean;
  /** True when the engine inlines CTEs instead of materialising them (BigQuery). */
  readonly inlinesCtes: boolean;
  /** Group a pivot at its finest grain first, where every extra grouping set would otherwise scan the table again. */
  readonly preAggregatesPivots: boolean;
  /** True when a comparison comes back as the number 1 or 0. */
  readonly numericBooleans?: boolean;
  /** True when texts that differ, such as in case, may share a group, whose value is then any one of them: a chart takes each label from one place. */
  readonly groupsTextByCollation?: boolean;
  /** For an engine where a condition isn't a value, so it can't be selected, grouped or compared. */
  readonly booleans?: {
    /** What `asBoolean` gives, as a condition. */
    condition(value: string): string;
    /** Holds where `condition` is false or NULL. */
    notTrue(condition: string): string;
    /** The condition no row meets. */
    readonly never: string;
  };
  /** True when GROUP BY takes neither a column's position nor its alias. */
  readonly groupsByExpression?: boolean;
  /** True when the ORDER BY of a UNION takes only its columns, not an expression over them. */
  readonly ordersUnionsByColumn?: boolean;
  /** A SELECT that ends in ORDER BY, as a CTE, where one can't. */
  orderedCte?(select: string): string;
  readonly resultRowLimit?: number;
  quoteIdent(name: string): string;
  tableRef(table: string): string;
  literal(value: ScalarValue | string | number): string;
  castText(expr: string): string;
  /** A boolean column as true or false, on an engine that stores one as a number. */
  booleanColumn?(column: string): string;
  /** `value`, which reads no column, tied to one, on an engine that groups by nothing else. */
  perRow?(value: string, column: string): string;
  /** Ends a statement that returns `count` rows after the first `offset`. Absent = LIMIT and OFFSET. */
  limit?(count: number, offset: number, ordered: boolean): string;
  /** Rounded up, and to the nearest whole number. */
  ceil?(value: string): string;
  round?(value: string): string;
  /** That a number isn't NULL, NaN or infinite. */
  finite?(value: string): string;
  /** `select` as a table in a FROM clause. */
  subquery(select: string): string;
  /** One ORDER BY term. `source` is what the output column `term` is computed from, where the term sorts by an alias. */
  orderTerm(term: string, order: SortOrder, source?: string): string;
  /** Equality that also holds between two NULLs. */
  notDistinct(left: string, right: string): string;
  /** Case-insensitive LIKE of the value as text. `pattern` uses backslash to escape `%`, `_` and `\` (see escapeLike). */
  likeInsensitive(expr: string, pattern: string): string;
  /** Regular expression match anywhere in the value as text: RE2 in DuckDB and BigQuery, POSIX in Postgres. */
  regexMatch(expr: string, pattern: string): string;
  /** A date bucket of `col` as a DATE. `kind` is the column's own date type. */
  dateBucket(granularity: Granularity, col: string, calendar: Partial<CalendarSettings> | undefined, kind: DateKind): string;
  /** `expr <op> <date literal>`. `value` is an ISO date or date-time string. */
  dateCompare(expr: string, op: DateComparison, value: string, kind: DateKind): string;
  /** `expr` moved by `n` days or months, keeping its date type. */
  addInterval(expr: string, n: number, unit: IntervalUnit, kind: DateKind): string;
  /** A date column as the formula compiler's date type (`types.timestamp`). */
  asTimestamp(column: string, kind: DateKind): string;
  /** A CTE that the engine should compute once (`name AS MATERIALIZED (…)` in DuckDB). */
  materializedCte(name: string, body: string): string;
  /** Ends a one-row CTE that every row of a scan reads, where the engine would otherwise work it out again for each row. */
  oneRowSuffix?: string;
  /** Selects a one-row CTE's columns so that each is worked out once, where the engine would otherwise repeat their expressions in every row that reads them. */
  computedOnce?(cte: string, columns: readonly string[]): string;
  /** Only the rows of `select`, a SELECT with no WHERE, GROUP BY or HAVING of its own, where `condition` holds. */
  qualify(select: string, condition: string): string;
  /**
   * `select` grouped by each of `sets`. It takes how to write a grouped expression, and a bit mask naming the row's set:
   * bit (n - 1 - i) is 1 when the set leaves out `exprs[i]`, whose column is then NULL.
   */
  groupingSets(exprs: readonly string[], sets: readonly (readonly string[])[], select: (column: (expr: string) => string, gid: string) => string): string;
  /** `PARTITION BY` list for a window (NULLs group together). BigQuery cannot partition by FLOAT64. */
  windowPartition(exprs: readonly string[]): string;
  /** NULL-safe equality across `cols` of aliases `left` and `right` in a JOIN ON clause, hash-joinable on the engine. */
  nullSafeEq(left: string, right: string, cols: readonly string[]): string;
  /**
   * One or more CTEs ending with a CTE named `name` holding columns
   * `(__d0, __q1, __med, __q3, __min, __max, __n)` grouped by `categoryExpr`.
   */
  quartilesCte(name: string, args: { table: string; where: string; categoryExpr: string; valueExpr: string }): string;
  readonly aggregates: {
    /** The values as one text, joined by `separator`. */
    joinText(value: string, separator: string): string;
    /** The value every row of the group shares. Absent = ANY_VALUE. */
    anyValue?(value: string): string;
    countIf(condition: string): string;
    sumIf(value: string, condition: string): string;
    avgIf(value: string, condition: string): string;
    median(value: string): string;
    percentile(value: string, fraction: number): string;
  };
  readonly formula: FormulaDialect;
  /** The date type of a column its database calls `nativeType`. Undefined when unknown. */
  dateKind(nativeType: string): DateKind | undefined;
  /** A column as a dimension or in a filter, where its own type wouldn't compare or show as other engines' does. Absent = as it is. */
  dimensionColumn?(column: string, nativeType: string): string;
  /** What SUM or AVG adds up, where the engine would overflow or truncate silently. Absent = the value itself. */
  addend?(value: string, agg: "sum" | "avg", nativeType: string | undefined): string;
  /** A condition as a value in a result, where the engine has no boolean result of its own. */
  asBoolean?(condition: string): string;
  /** An expression as a key of GROUPING SETS, and in their `GROUPING()`. */
  groupingKey?(expr: string): string;
  /** Joins days a whole number of months apart: the same day of the month, or both NULL. Absent = that condition with an OR. */
  sameDayJoin?(current: string, previous: string, shiftedPrevious: string): string;
  /** `select` sorted by its output columns, for an engine whose own ORDER BY wouldn't do that. Absent = `select ORDER BY …`. */
  ordered?(select: string, orderBy: string): string;
};

export const orderedBy = (dialect: SqlDialect, select: string, orderBy: string) => dialect.ordered?.(select, orderBy) ?? `${select} ORDER BY ${orderBy}`;

/** How every dialect but MySQL's and SQL Server's writes these. */
export const standard = {
  subquery: (select) => `(${select})`,
  orderTerm: (term, order) => `${term} ${order}`,
  notDistinct: (left, right) => `${left} IS NOT DISTINCT FROM ${right}`,
} satisfies Partial<SqlDialect>;

export const groupingSets = (grouping: (exprs: readonly string[]) => string): SqlDialect["groupingSets"] => (exprs, sets, select) =>
  `${select((expr) => expr, grouping(exprs))} GROUP BY GROUPING SETS (${sets.map((set) => `(${set.join(", ")})`).join(", ")})`;

const joinText = (value: string, separator: string) => `STRING_AGG(${value}, '${separator}')`;

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?))?$/;

/** Days to add so a week starting on this day starts on DuckDB's Monday instead. */
export const WEEK_SHIFT_DAYS = { monday: 0, sunday: 1, saturday: 2 } as const;

/** The table's entry for `key`, or undefined: never an inherited property like `toString` for an unchecked value. */
export function own<T extends object>(table: T, key: string | undefined): T[keyof T] | undefined {
  return key !== undefined && Object.hasOwn(table, key) ? table[key as keyof T] : undefined;
}

export function fiscalStartMonth(calendar: Partial<CalendarSettings> | undefined): number {
  const start = calendar?.fiscalYearStartMonth ?? 1;
  if (!Number.isInteger(start) || start < 1 || start > 12) throw new Error(`Invalid fiscal year start month: ${String(start)}`);
  return start;
}

export const duckdbDialect: SqlDialect = {
  ...standard,
  id: "duckdb",
  label: "DuckDB",
  types: { double: "DOUBLE", bigint: "BIGINT", integer: "INTEGER", text: "VARCHAR", timestamp: "TIMESTAMP", boolean: "BOOLEAN" },
  canonicalInLists: false,
  inlinesCtes: false,
  preAggregatesPivots: false,
  quoteIdent: duckdbQuoteIdent,
  tableRef: duckdbQuoteIdent,
  literal: duckdbLiteral,
  castText: (expr) => `CAST(${expr} AS VARCHAR)`,
  likeInsensitive: (expr, pattern) => `CAST(${expr} AS VARCHAR) ILIKE ${duckdbLiteral(pattern)} ESCAPE '\\'`,
  regexMatch: (expr, pattern) => `regexp_matches(CAST(${expr} AS VARCHAR), ${duckdbLiteral(pattern)})`,

  /**
   * Weeks starting on another day than Monday, and fiscal years and quarters, are DuckDB's Monday weeks and calendar
   * years and quarters of the date moved by the offset, moved back. With the default calendar nothing moves.
   */
  dateBucket(granularity, col, calendar) {
    const shifted = (unit: string, interval: string) => `CAST(date_trunc('${unit}', ${col} + ${interval}) - ${interval} AS DATE)`;
    if (granularity === "week") {
      const days = own(WEEK_SHIFT_DAYS, calendar?.weekStart) ?? 0;
      return days === 0 ? `CAST(date_trunc('week', ${col}) AS DATE)` : shifted("week", `INTERVAL ${days} DAY`);
    }
    if (granularity === "fiscalYear" || granularity === "fiscalQuarter") {
      const start = fiscalStartMonth(calendar);
      const unit = granularity === "fiscalYear" ? "year" : "quarter";
      const months = granularity === "fiscalYear" ? start - 1 : (start - 1) % 3;
      // Subtracting the months (not adding the rest of the year) keeps a date in the fiscal year that starts before it.
      return months === 0 ? `CAST(date_trunc('${unit}', ${col}) AS DATE)` : `CAST(date_trunc('${unit}', ${col} - INTERVAL ${months} MONTH) + INTERVAL ${months} MONTH AS DATE)`;
    }
    // A fiscal period is a calendar month; only its label differs.
    return `CAST(date_trunc('${granularity === "fiscalPeriod" ? "month" : granularity}', ${col}) AS DATE)`;
  },

  dateCompare(expr, op, value) {
    const literal = `TIMESTAMP ${duckdbLiteral(value)}`;
    if (op === "<=" && ISO_DATE_ONLY_RE.test(value)) return `${expr} < ${literal} + INTERVAL 1 DAY`;
    return `${expr} ${op} ${literal}`;
  },

  addInterval: (expr, n, unit) => `(${expr} ${n < 0 ? "-" : "+"} INTERVAL ${Math.abs(n)} ${unit})`,
  asTimestamp: (column) => column,
  materializedCte: (name, body) => `${name} AS MATERIALIZED (${body})`,
  qualify: (select, condition) => `${select} QUALIFY ${condition}`,
  groupingSets: groupingSets((exprs) => `GROUPING(${exprs.join(", ")})`),
  windowPartition: (exprs) => exprs.join(", "),
  nullSafeEq: (left, right, cols) => cols.map((x) => standard.notDistinct(`${left}.${x}`, `${right}.${x}`)).join(" AND "),
  quartilesCte(name, { table, where, categoryExpr, valueExpr }) {
    return this.materializedCte(
      name,
      `SELECT ${categoryExpr} AS __d0, quantile_cont(${valueExpr}, 0.25) AS __q1, quantile_cont(${valueExpr}, 0.5) AS __med, ` +
        `quantile_cont(${valueExpr}, 0.75) AS __q3, MIN(${valueExpr}) AS __min, MAX(${valueExpr}) AS __max, COUNT(${valueExpr}) AS __n ` +
        `FROM ${table}${where} GROUP BY ${categoryExpr}`,
    );
  },
  aggregates: {
    joinText,
    countIf: (condition) => `COUNT(*) FILTER (WHERE ${condition})`,
    sumIf: (value, condition) => `SUM(${value}) FILTER (WHERE ${condition})`,
    avgIf: (value, condition) => `AVG(${value}) FILTER (WHERE ${condition})`,
    median: (value) => `MEDIAN(${value})`,
    percentile: (value, fraction) => `quantile_cont(${value}, ${fraction})`,
  },
  formula: {
    functions: new Map(),
    numberColumn: (column) => column,
    negatable: (value) => value,
    leftOperand: (value) => value,
    truncate,
    remainder: (left, right) => `(${left} % NULLIF(${right}, 0))`,
  },
  dateKind: () => undefined,
};

function bigqueryQuoteIdent(name: string): string {
  if (typeof name !== "string" || name.length === 0) throw new Error("SQL identifier must be a non-empty string");
  if (/[\0\n\r]/.test(name)) throw new Error("SQL identifier must not contain NUL bytes or line breaks");
  return `\`${name.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``;
}

/** A GoogleSQL string literal. GoogleSQL escapes with backslashes; doubling a quote is not valid. */
function bigqueryString(text: string): string {
  if (text.includes("\0")) throw new Error("SQL string literal must not contain NUL bytes");
  const escaped = text
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
  return `'${escaped}'`;
}

function bigqueryLiteral(v: ScalarValue | string | number): string {
  return typeof v === "string" ? bigqueryString(v) : duckdbLiteral(v);
}

/** `project.dataset.table` (project ids may hold `-`, `.` and `:`) as one backticked path. */
function bigqueryTableRef(table: string): string {
  const parts = table.split(".");
  // A domain-scoped project ("example.com:project") contributes an extra dot.
  if (parts.length < 3 || parts.some((p) => p.length === 0) || /[`\\\0\s]/.test(table)) {
    throw new DialectError(`"${table}" is not a BigQuery table path (project.dataset.table)`);
  }
  return `\`${table}\``;
}

export function parseIsoDateTime(value: string): { date: string; time: string | undefined } {
  const m = ISO_DATE_TIME_RE.exec(value);
  if (!m) throw new DialectError(`"${value}" is not an ISO date or date-time`);
  const date = m[1]!;
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) {
    throw new DialectError(`"${value}" is not a valid ISO date`);
  }
  return { date, time: m[2] };
}

/** The ISO date one day after `date` (YYYY-MM-DD), computed here so the SQL holds a fixed literal. */
export function nextIsoDay(date: string): string {
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) {
    throw new DialectError(`"${date}" is not a valid date`);
  }
  return new Date(ms + 86_400_000).toISOString().slice(0, 10);
}

/** A literal of the column's own date type. TIMESTAMP literals without a zone are UTC in BigQuery. */
function bigqueryDateLiteral(date: string, time: string | undefined, kind: DateKind): string {
  if (kind === "DATE") return `DATE '${date}'`;
  return `${kind} '${time === undefined ? date : `${date} ${time}`}'`;
}

/** The DATE a value falls on. TIMESTAMP and DATETIME columns are bucketed on their UTC / civil date. */
function asDate(col: string, kind: DateKind): string {
  return kind === "DATE" ? col : `DATE(${col})`;
}

const BIGQUERY_DATE_KINDS = { DATE: "DATE", DATETIME: "DATETIME", TIMESTAMP: "TIMESTAMP" } as const;

const BIGQUERY_WEEK = { monday: "WEEK(MONDAY)", sunday: "WEEK(SUNDAY)", saturday: "WEEK(SATURDAY)" } as const;

export const bigqueryDialect: SqlDialect = {
  ...standard,
  id: "bigquery",
  label: "BigQuery",
  types: { double: "FLOAT64", bigint: "INT64", integer: "INT64", text: "STRING", timestamp: "TIMESTAMP", boolean: "BOOL" },
  canonicalInLists: true,
  resultRowLimit: LIVE_RESULT_ROWS,
  inlinesCtes: true,
  preAggregatesPivots: true,
  quoteIdent: bigqueryQuoteIdent,
  tableRef: bigqueryTableRef,
  literal: bigqueryLiteral,
  castText: (expr) => `CAST(${expr} AS STRING)`,
  // LIKE in GoogleSQL is case-sensitive and escapes with backslash; there is no ILIKE and no ESCAPE clause.
  likeInsensitive: (expr, pattern) => `LOWER(CAST(${expr} AS STRING)) LIKE ${bigqueryString(pattern.toLowerCase())}`,
  regexMatch: (expr, pattern) => `REGEXP_CONTAINS(CAST(${expr} AS STRING), ${bigqueryString(pattern)})`,

  /** Every bucket is a DATE, whatever the column's type, so filters on a bucket always compare DATEs. */
  dateBucket(granularity, col, calendar, kind) {
    const day = asDate(col, kind);
    switch (granularity) {
      case "day":
        return day;
      case "week":
        return `DATE_TRUNC(${day}, ${own(BIGQUERY_WEEK, calendar?.weekStart) ?? "WEEK(MONDAY)"})`;
      case "month":
      case "fiscalPeriod":
        return `DATE_TRUNC(${day}, MONTH)`;
      case "quarter":
        return `DATE_TRUNC(${day}, QUARTER)`;
      case "year":
        return `DATE_TRUNC(${day}, YEAR)`;
      case "fiscalYear":
      case "fiscalQuarter": {
        const start = fiscalStartMonth(calendar);
        const unit = granularity === "fiscalYear" ? "YEAR" : "QUARTER";
        const months = granularity === "fiscalYear" ? start - 1 : (start - 1) % 3;
        if (months === 0) return `DATE_TRUNC(${day}, ${unit})`;
        return `DATE_ADD(DATE_TRUNC(DATE_SUB(${day}, INTERVAL ${months} MONTH), ${unit}), INTERVAL ${months} MONTH)`;
      }
    }
  },

  dateCompare(expr, op, value, kind) {
    const { date, time } = parseIsoDateTime(value);
    // A whole-day upper bound is "before the next day", as a fixed literal (never DATE_ADD in the query).
    if (op === "<=" && time === undefined) return `${expr} < ${bigqueryDateLiteral(nextIsoDay(date), undefined, kind)}`;
    // A DATE column sits at midnight: a non-midnight time rounds `<` and `>=` up to the next day (`>` and `<=` stay on `date`).
    if (kind === "DATE" && time !== undefined && /[1-9]/.test(time) && (op === "<" || op === ">=")) {
      return `${expr} ${op} ${bigqueryDateLiteral(nextIsoDay(date), undefined, "DATE")}`;
    }
    return `${expr} ${op} ${bigqueryDateLiteral(date, kind === "DATE" ? undefined : time, kind)}`;
  },

  addInterval(expr, n, unit, kind) {
    if (kind === "DATE") return `DATE_ADD(${expr}, INTERVAL ${n} ${unit})`;
    if (kind === "DATETIME") return `DATETIME_ADD(${expr}, INTERVAL ${n} ${unit})`;
    // TIMESTAMP_ADD has no MONTH: move the civil (UTC) date-time instead.
    return unit === "DAY" ? `TIMESTAMP_ADD(${expr}, INTERVAL ${n} DAY)` : `TIMESTAMP(DATETIME_ADD(DATETIME(${expr}), INTERVAL ${n} MONTH))`;
  },

  asTimestamp: (column, kind) => (kind === "TIMESTAMP" ? column : `TIMESTAMP(${column})`),

  // BigQuery decides on its own whether to compute a CTE once; there is no MATERIALIZED hint.
  materializedCte: (name, body) => `${name} AS (${body})`,
  // QUALIFY needs a WHERE, GROUP BY or HAVING in the same SELECT.
  qualify: (select, condition) => `${select} WHERE TRUE QUALIFY ${condition}`,
  // GROUPING takes one argument in GoogleSQL: build the bit mask from one call per expression.
  groupingSets: groupingSets((exprs) =>
    exprs.length === 1
      ? `GROUPING(${exprs[0]})`
      : `(${exprs.map((e, i) => (i === exprs.length - 1 ? `GROUPING(${e})` : `GROUPING(${e}) * ${2 ** (exprs.length - 1 - i)}`)).join(" + ")})`),
  // BigQuery cannot PARTITION BY FLOAT64: serialize the tuple so any dimension type groups NULL-safely.
  windowPartition: (exprs) => `TO_JSON_STRING(STRUCT(${exprs.join(", ")}))`,
  // BigQuery executes `IS NOT DISTINCT FROM` in JOIN ON as a non-equi cross join; `TO_JSON_STRING` gives a hash
  // equi-join that handles NULL, -0/0, NaN and FLOAT64 without collisions.
  nullSafeEq: (left, right, cols) => {
    const key = (side: string) =>
      cols.length === 1
        ? `TO_JSON_STRING(${side}.${cols[0]})`
        : `TO_JSON_STRING(STRUCT(${cols.map((x, i) => `${side}.${x} AS _${i}`).join(", ")}))`;
    return `${key(left)} = ${key(right)}`;
  },
  // BigQuery computes continuous percentiles only as window functions and disallows FLOAT64 in PARTITION BY,
  // so partition and collapse on TO_JSON_STRING(category) while keeping the typed category via ANY_VALUE.
  quartilesCte(name, { table, where, categoryExpr, valueExpr }) {
    const win = `${name}_w`;
    const partKey = `TO_JSON_STRING(${categoryExpr})`;
    return (
      `${win} AS (` +
        `SELECT ${categoryExpr} AS __d0, ${partKey} AS __k, ` +
        `PERCENTILE_CONT(${valueExpr}, 0.25) OVER (PARTITION BY ${partKey}) AS __q1, ` +
        `PERCENTILE_CONT(${valueExpr}, 0.5) OVER (PARTITION BY ${partKey}) AS __med, ` +
        `PERCENTILE_CONT(${valueExpr}, 0.75) OVER (PARTITION BY ${partKey}) AS __q3, ` +
        `MIN(${valueExpr}) OVER (PARTITION BY ${partKey}) AS __min, ` +
        `MAX(${valueExpr}) OVER (PARTITION BY ${partKey}) AS __max, ` +
        `COUNT(${valueExpr}) OVER (PARTITION BY ${partKey}) AS __n ` +
        `FROM ${table}${where}` +
      `), ${name} AS (` +
        `SELECT ANY_VALUE(__d0) AS __d0, ANY_VALUE(__q1) AS __q1, ANY_VALUE(__med) AS __med, ANY_VALUE(__q3) AS __q3, ` +
        `ANY_VALUE(__min) AS __min, ANY_VALUE(__max) AS __max, ANY_VALUE(__n) AS __n ` +
        `FROM ${win} GROUP BY __k` +
      `)`
    );
  },
  aggregates: {
    joinText,
    countIf: (condition) => `COUNTIF(${condition})`,
    sumIf: (value, condition) => `SUM(IF(${condition}, ${value}, NULL))`,
    avgIf: (value, condition) => `AVG(IF(${condition}, ${value}, NULL))`,
    median: () => {
      throw new DialectError("Median isn't available on BigQuery sources yet: BigQuery computes percentiles only as window functions.");
    },
    percentile: () => {
      throw new DialectError("Percentile isn't available on BigQuery sources yet: BigQuery computes percentiles only as window functions.");
    },
  },
  formula: bigqueryFormula,
  dateKind: (nativeType) => own(BIGQUERY_DATE_KINDS, nativeType.toUpperCase()),
};

/** `"schema"."table"`, quoted once by `postgresTablePath`: names may hold dots, so a dotted path can't be split again. */
const POSTGRES_TABLE_PATH_RE = /^"(?:[^"\0]|"")+"\."(?:[^"\0]|"")+"$/;

export function postgresTablePath(schema: string, table: string): string {
  return `${duckdbQuoteIdent(schema)}.${duckdbQuoteIdent(table)}`;
}

function postgresTableRef(table: string): string {
  if (!POSTGRES_TABLE_PATH_RE.test(table)) throw new DialectError(`${table} is not a quoted Postgres table path ("schema"."table")`);
  return table;
}

/** Literals of the column's own type. A `timestamptz` literal says UTC, whatever the session's time zone. */
function postgresDateLiteral(date: string, time: string | undefined, kind: DateKind): string {
  if (kind === "DATE") return `DATE '${date}'`;
  const at = time === undefined ? `${date} 00:00:00` : `${date} ${time}`;
  return kind === "TIMESTAMP" ? `TIMESTAMPTZ '${at}+00'` : `TIMESTAMP '${at}'`;
}

/** The civil (UTC) date-time a value stands for, as `timestamp`. */
function postgresCivil(col: string, kind: DateKind): string {
  if (kind === "DATE") return `CAST(${col} AS TIMESTAMP)`;
  return kind === "TIMESTAMP" ? `(${col} AT TIME ZONE 'UTC')` : col;
}

/** Postgres's `date_trunc('week')` weeks start on Monday, like DuckDB's. */
function postgresTrunc(unit: string, civil: string): string {
  return `CAST(date_trunc('${unit}', ${civil}) AS DATE)`;
}

function postgresInterval(n: number, unit: IntervalUnit): string {
  if (!Number.isSafeInteger(n)) throw new DialectError(`Interval must be a whole number, got ${String(n)}`);
  return `INTERVAL '${n} ${unit === "DAY" ? "days" : "months"}'`;
}

/** As `format_type` writes them. */
const POSTGRES_DATE_KINDS = {
  date: "DATE",
  "timestamp without time zone": "DATETIME",
  "timestamp with time zone": "TIMESTAMP",
} as const;

/**
 * PostgreSQL 16 or later (unaliased subqueries, ANY_VALUE). Literals assume `standard_conforming_strings`, which the
 * server turns on in every query's transaction.
 */
export const postgresDialect: SqlDialect = {
  ...standard,
  id: "postgres",
  label: "PostgreSQL",
  types: { double: "DOUBLE PRECISION", bigint: "BIGINT", integer: "INTEGER", text: "TEXT", timestamp: "TIMESTAMP", boolean: "BOOLEAN" },
  canonicalInLists: true,
  resultRowLimit: LIVE_RESULT_ROWS,
  inlinesCtes: false,
  preAggregatesPivots: false,
  quoteIdent: duckdbQuoteIdent,
  tableRef: postgresTableRef,
  literal: duckdbLiteral,
  castText: (expr) => `CAST(${expr} AS TEXT)`,
  likeInsensitive: (expr, pattern) => `CAST(${expr} AS TEXT) ILIKE ${duckdbLiteral(pattern)} ESCAPE '\\'`,
  regexMatch: (expr, pattern) => `CAST(${expr} AS TEXT) ~ ${duckdbLiteral(pattern)}`,

  /** Every bucket is a DATE, as on BigQuery; weeks and fiscal periods shift the date like DuckDB's. */
  dateBucket(granularity, col, calendar, kind) {
    const civil = postgresCivil(col, kind);
    switch (granularity) {
      case "day":
        return kind === "DATE" ? col : `CAST(${civil} AS DATE)`;
      case "week": {
        const days = own(WEEK_SHIFT_DAYS, calendar?.weekStart) ?? 0;
        return days === 0 ? postgresTrunc("week", civil) : `(${postgresTrunc("week", `${civil} + INTERVAL '${days} days'`)} - ${days})`;
      }
      case "month":
      case "fiscalPeriod":
        return postgresTrunc("month", civil);
      case "quarter":
        return postgresTrunc("quarter", civil);
      case "year":
        return postgresTrunc("year", civil);
      case "fiscalYear":
      case "fiscalQuarter": {
        const start = fiscalStartMonth(calendar);
        const unit = granularity === "fiscalYear" ? "year" : "quarter";
        const months = granularity === "fiscalYear" ? start - 1 : (start - 1) % 3;
        if (months === 0) return postgresTrunc(unit, civil);
        const shift = `INTERVAL '${months} months'`;
        return `CAST(date_trunc('${unit}', ${civil} - ${shift}) + ${shift} AS DATE)`;
      }
    }
  },

  dateCompare(expr, op, value, kind) {
    const { date, time } = parseIsoDateTime(value);
    if (op === "<=" && time === undefined) return `${expr} < ${postgresDateLiteral(nextIsoDay(date), undefined, kind)}`;
    if (kind === "DATE" && time !== undefined && /[1-9]/.test(time) && (op === "<" || op === ">=")) {
      return `${expr} ${op} ${postgresDateLiteral(nextIsoDay(date), undefined, "DATE")}`;
    }
    return `${expr} ${op} ${postgresDateLiteral(date, kind === "DATE" ? undefined : time, kind)}`;
  },

  addInterval(expr, n, unit, kind) {
    const interval = postgresInterval(n, unit);
    if (kind === "DATE") return `CAST(${expr} + ${interval} AS DATE)`;
    // Moved as a UTC civil date-time, so the result never depends on the session's time zone.
    if (kind === "TIMESTAMP") return `((${expr} AT TIME ZONE 'UTC' + ${interval}) AT TIME ZONE 'UTC')`;
    return `(${expr} + ${interval})`;
  },

  asTimestamp: (column, kind) => (kind === "DATETIME" ? column : postgresCivil(column, kind)),
  materializedCte: (name, body) => `${name} AS MATERIALIZED (${body})`,
  // Postgres has no QUALIFY: the window columns are computed in a subquery and filtered outside it.
  qualify: (select, condition) => `SELECT * FROM (${select}) AS __q WHERE ${condition}`,
  groupingSets: groupingSets((exprs) => `GROUPING(${exprs.join(", ")})`),
  windowPartition: (exprs) => exprs.join(", "),
  nullSafeEq: (left, right, cols) => cols.map((x) => standard.notDistinct(`${left}.${x}`, `${right}.${x}`)).join(" AND "),
  quartilesCte(name, { table, where, categoryExpr, valueExpr }) {
    return this.materializedCte(
      name,
      `SELECT ${categoryExpr} AS __d0, percentile_cont(0.25) WITHIN GROUP (ORDER BY ${valueExpr}) AS __q1, ` +
        `percentile_cont(0.5) WITHIN GROUP (ORDER BY ${valueExpr}) AS __med, ` +
        `percentile_cont(0.75) WITHIN GROUP (ORDER BY ${valueExpr}) AS __q3, ` +
        `MIN(${valueExpr}) AS __min, MAX(${valueExpr}) AS __max, COUNT(${valueExpr}) AS __n ` +
        `FROM ${table}${where} GROUP BY ${categoryExpr}`,
    );
  },
  aggregates: {
    joinText,
    countIf: (condition) => `COUNT(*) FILTER (WHERE ${condition})`,
    sumIf: (value, condition) => `SUM(${value}) FILTER (WHERE ${condition})`,
    avgIf: (value, condition) => `AVG(${value}) FILTER (WHERE ${condition})`,
    median: (value) => `percentile_cont(0.5) WITHIN GROUP (ORDER BY ${value})`,
    percentile: (value, fraction) => `percentile_cont(${fraction}) WITHIN GROUP (ORDER BY ${value})`,
  },
  formula: postgresFormula,
  dateKind: (nativeType) => own(POSTGRES_DATE_KINDS, nativeType),
};

/** Calculated date fields are TIMESTAMPs (the formula compiler's date type), as are columns of no known type. */
export function fieldDateKind(field: Pick<Field, "nativeType" | "formula">, dialect: SqlDialect): DateKind {
  if (field.formula !== undefined || !field.nativeType) return "TIMESTAMP";
  return dialect.dateKind(field.nativeType) ?? "TIMESTAMP";
}
