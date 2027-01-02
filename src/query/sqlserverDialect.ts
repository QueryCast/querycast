import type { ScalarValue } from "../document/types";
import { fiscalStartMonth, groupingSets, nextIsoDay, own, parseIsoDateTime, standard, type DateKind, type SqlDialect } from "./dialect";
import { DialectError } from "./dialectError";
import { sqlserverAsBoolean, sqlserverBooleans, sqlserverFormula, sqlserverPeriod } from "./formula/sqlserver";
import { LIVE_RESULT_ROWS } from "./result";
import { sqlLiteral } from "./sqlValues";

function quoteIdent(name: string): string {
  if (typeof name !== "string" || name.length === 0) throw new Error("SQL identifier must be a non-empty string");
  if (name.includes("\0")) throw new Error("SQL identifier must not contain NUL bytes");
  return `[${name.replace(/\]/g, "]]")}]`;
}

/**
 * Text that is all ASCII is written without `N`: compared with a `varchar` column, an `nvarchar` text turns off its index
 * under many collations. A backslash that ends a line continues the text on the next, dropping both, so it is cut there.
 */
function text(value: string): string {
  const quoted = sqlLiteral(value);
  const literal = /^\p{ASCII}*$/u.test(value) ? quoted : `N${quoted}`;
  if (!/\\\r?\n/.test(literal)) return literal;
  const [first, ...rest] = literal.split(/(?<=\\)(?=\r?\n)/);
  const prefix = literal.startsWith("N") ? "N'" : "'";
  return `(${[first, ...rest.map((part) => prefix + part)].map((part, i) => (i < rest.length ? `${part}'` : part)).join(" + ")})`;
}

function literal(v: ScalarValue | string | number): string {
  if (typeof v === "string") return text(v);
  if (typeof v === "boolean") return v ? "1" : "0";
  return sqlLiteral(v);
}

/** `[schema].[table]`, quoted once by `sqlserverTablePath`: names may hold dots, so a dotted path can't be split again. */
const TABLE_PATH_RE = /^\[(?:[^\]\0]|\]\])+\]\.\[(?:[^\]\0]|\]\])+\]$/;

export function sqlserverTablePath(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

function tableRef(table: string): string {
  if (!TABLE_PATH_RE.test(table)) throw new DialectError(`${table} is not a quoted SQL Server table path ([schema].[table])`);
  return table;
}

const COLUMN_TYPES = { DATE: "DATE", DATETIME: "DATETIME2", TIMESTAMP: "DATETIMEOFFSET" } as const;

/** Written the one way SQL Server reads the same under every language setting. */
function dateLiteral(date: string, time: string | undefined, kind: DateKind): string {
  if (kind === "DATE") return `CAST('${date}' AS DATE)`;
  const at = time === undefined ? "00:00:00" : time.length === 5 ? `${time}:00` : time;
  return `CAST('${date}T${at}${kind === "TIMESTAMP" ? "+00:00" : ""}' AS ${COLUMN_TYPES[kind]})`;
}

/** The civil (UTC) date-time a value stands for. */
const civil = (col: string, kind: DateKind) => (kind === "TIMESTAMP" ? `SWITCHOFFSET(${col}, '+00:00')` : col);

/** The first Sunday and Saturday SQL Server has. */
const WEEK_ANCHOR = { sunday: "0001-01-07", saturday: "0001-01-06" } as const;

/** As `sys.types` names them. */
const DATE_KINDS = { date: "DATE", datetime: "DATETIME", datetime2: "DATETIME", smalldatetime: "DATETIME", datetimeoffset: "TIMESTAMP" } as const;

const windowOnly = (name: string) => () => {
  throw new DialectError(`${name} isn't available on SQL Server sources yet: SQL Server computes percentiles only as window functions.`);
};

/** SQL Server 2022 or later, and Azure SQL. Text groups, joins and compares by the column's own collation. */
export const sqlserverDialect: SqlDialect = {
  ...standard,
  id: "sqlserver",
  label: "SQL Server",
  types: { double: "FLOAT", bigint: "BIGINT", integer: "INT", text: "NVARCHAR(MAX)", timestamp: "DATETIME2", boolean: "INT" },
  canonicalInLists: true,
  resultRowLimit: LIVE_RESULT_ROWS,
  inlinesCtes: true,
  preAggregatesPivots: true,
  numericBooleans: true,
  booleans: sqlserverBooleans,
  groupsByExpression: true,
  ordersUnionsByColumn: true,
  groupsTextByCollation: true,
  orderedCte: (select) => `${select} OFFSET 0 ROWS`,
  quoteIdent,
  tableRef,
  literal,
  // Style 126 writes a FLOAT with 16 digits, where a cast stops at six, and dates as ISO.
  castText: (expr) => `CONVERT(NVARCHAR(MAX), ${expr}, 126)`,
  // MIN and MAX don't take a bit.
  booleanColumn: (column) => `CAST(${column} AS INT)`,
  asBoolean: sqlserverAsBoolean,
  // Whole numbers overflow, and average to whole numbers.
  addend: (value) => `CAST(${value} AS FLOAT)`,
  perRow: (value, column) => `(CASE WHEN ${column} IS NULL THEN ${value} ELSE ${value} END)`,
  limit(count, offset, ordered) {
    const order = ordered ? "" : "ORDER BY (SELECT NULL) ";
    // FETCH takes at least one row.
    return count === 0 ? `${order}OFFSET 9223372036854775807 ROWS` : `${order}OFFSET ${offset} ROWS FETCH NEXT ${count} ROWS ONLY`;
  },
  sameDayJoin: (current, previous, shifted) =>
    `((${current} IS NULL AND ${previous} IS NULL) OR (${current} = ${shifted} AND DAY(${current}) = DAY(${previous})))`,
  ceil: (value) => `CEILING(${value})`,
  // A FLOAT is never NaN or infinite, and SQL Server plans for a single row when a value is compared with itself.
  finite: (value) => `${value} IS NOT NULL`,
  round: (value) => `ROUND(${value}, 0)`,
  subquery: (select) => `(${select}) AS __t`,
  // NULLs sort first, and an alias inside an expression would mean a column of the same name.
  orderTerm(term, order, source = term) {
    const direction = order.startsWith("DESC") ? "DESC" : "ASC";
    return order.endsWith("LAST") && direction === "ASC" ? `IIF(${source} IS NULL, 1, 0), ${term} ASC` : `${term} ${direction}`;
  },
  likeInsensitive: (expr, pattern) => `LOWER(CAST(${expr} AS NVARCHAR(MAX))) LIKE ${literal(pattern.toLowerCase().replaceAll("[", "[[]"))} ESCAPE '\\'`,
  // REGEXP_LIKE needs the newest compatibility level too.
  regexMatch: (expr, pattern) => `REGEXP_INSTR(CAST(${expr} AS NVARCHAR(MAX)), ${literal(pattern)}, 1, 1, 0, 'c') > 0`,

  /** Every bucket is a DATE. */
  dateBucket(granularity, col, calendar, kind) {
    const at = civil(col, kind);
    const day = kind === "DATE" ? at : `CAST(${at} AS DATE)`;
    switch (granularity) {
      case "day":
        return day;
      case "week": {
        const anchor = own(WEEK_ANCHOR, calendar?.weekStart);
        return anchor ? sqlserverPeriod("day", 7, anchor, day) : `DATETRUNC(iso_week, ${day})`;
      }
      case "month":
      case "fiscalPeriod":
        return `DATETRUNC(month, ${day})`;
      case "quarter":
        return `DATETRUNC(quarter, ${day})`;
      case "year":
        return `DATETRUNC(year, ${day})`;
      case "fiscalYear":
      case "fiscalQuarter": {
        const start = fiscalStartMonth(calendar);
        const size = granularity === "fiscalYear" ? 12 : 3;
        const first = ((start - 1) % size) + 1;
        return sqlserverPeriod("month", size, `0001-${String(first).padStart(2, "0")}-01`, day);
      }
    }
  },

  dateCompare(expr, op, value, kind) {
    const { date, time } = parseIsoDateTime(value);
    if (op === "<=" && time === undefined) return `${expr} < ${dateLiteral(nextIsoDay(date), undefined, kind)}`;
    if (kind === "DATE" && time !== undefined && /[1-9]/.test(time) && (op === "<" || op === ">=")) {
      return `${expr} ${op} ${dateLiteral(nextIsoDay(date), undefined, "DATE")}`;
    }
    return `${expr} ${op} ${dateLiteral(date, kind === "DATE" ? undefined : time, kind)}`;
  },

  addInterval(expr, n, unit) {
    if (!Number.isSafeInteger(n)) throw new DialectError(`Interval must be a whole number, got ${String(n)}`);
    return `DATEADD(${unit}, ${n}, ${expr})`;
  },

  asTimestamp: (column, kind) => `CAST(${civil(column, kind)} AS DATETIME2)`,
  materializedCte: (name, body) => `${name} AS (${body})`,
  // SQL Server merges CTEs into the query that reads them, but not through an aggregate.
  computedOnce: (cte, columns) => `SELECT ${columns.map((column) => `MAX(${column}) AS ${column}`).join(", ")} FROM ${cte}`,
  qualify: (select, condition) => `SELECT * FROM (${select}) AS __q WHERE ${condition}`,
  groupingSets: groupingSets((exprs) => `GROUPING_ID(${exprs.join(", ")})`),
  windowPartition: (exprs) => exprs.join(", "),
  nullSafeEq: (left, right, cols) => cols.map((x) => standard.notDistinct(`${left}.${x}`, `${right}.${x}`)).join(" AND "),

  /** A percentile over a group is only a window function here, and a slow one. In sorted rows, one lies `(n - 1) * quarters / 4` rows after the first, between two of them. */
  quartilesCte(name, { table, where, categoryExpr, valueExpr }) {
    const quartile = (quarters: 1 | 2 | 3) => {
      const at = `(__c - 1) * ${quarters}`;
      const share = `(${at}) % 4 / 4e0`;
      return `SUM(CASE __i WHEN (${at}) / 4 + 1 THEN __v * (1 - ${share}) WHEN (${at}) / 4 + 2 THEN __v * (${share}) END)`;
    };
    return (
      `${name}_r AS (SELECT ${categoryExpr} AS __d0, ${valueExpr} AS __v, ` +
      `ROW_NUMBER() OVER (PARTITION BY ${categoryExpr} ORDER BY ${valueExpr}) AS __i, ` +
      `COUNT_BIG(*) OVER (PARTITION BY ${categoryExpr}) AS __c FROM ${table}${where}), ` +
      `${name} AS (SELECT __d0, ${quartile(1)} AS __q1, ${quartile(2)} AS __med, ${quartile(3)} AS __q3, ` +
      `MIN(__v) AS __min, MAX(__v) AS __max, COUNT(__v) AS __n FROM ${name}_r GROUP BY __d0)`
    );
  },
  aggregates: {
    joinText: (value, separator) => `STRING_AGG(${value}, '${separator}')`,
    anyValue: (value) => `MAX(${value})`,
    countIf: (condition) => `COUNT(CASE WHEN ${condition} THEN 1 END)`,
    sumIf: (value, condition) => `SUM(CASE WHEN ${condition} THEN ${value} END)`,
    avgIf: (value, condition) => `AVG(CASE WHEN ${condition} THEN ${value} END)`,
    median: windowOnly("Median"),
    percentile: windowOnly("Percentile"),
  },
  formula: sqlserverFormula,
  dateKind: (nativeType) => own(DATE_KINDS, nativeType),
};
