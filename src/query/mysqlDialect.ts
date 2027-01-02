import type { ScalarValue } from "../document/types";
import { fiscalStartMonth, nextIsoDay, own, parseIsoDateTime, type DateKind, type SqlDialect } from "./dialect";
import { DialectError } from "./dialectError";
import { mysqlDay, mysqlFormula, mysqlMonths, mysqlWeek } from "./formula/mysql";
import { LIVE_RESULT_ROWS } from "./result";
import { sqlLiteral } from "./sqlValues";

/** Backticks are doubled; unlike GoogleSQL's, a backslash inside them is an ordinary character. */
function quoteIdent(name: string): string {
  if (typeof name !== "string" || name.length === 0) throw new Error("SQL identifier must be a non-empty string");
  if (name.includes("\0")) throw new Error("SQL identifier must not contain NUL bytes");
  return `\`${name.replace(/`/g, "``")}\``;
}

/** The server pins an `sql_mode` in which a backslash escapes. A doubled quote closes no string in any mode. */
function literal(v: ScalarValue | string | number): string {
  return sqlLiteral(typeof v === "string" ? v.replace(/\\/g, "\\\\") : v);
}

/** `` `schema`.`table` ``, quoted once by `mysqlTablePath`: names may hold dots, so a dotted path can't be split again. */
const TABLE_PATH_RE = /^`(?:[^`\0]|``)+`\.`(?:[^`\0]|``)+`$/;

export function mysqlTablePath(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

function tableRef(table: string): string {
  if (!TABLE_PATH_RE.test(table)) throw new DialectError(`${table} is not a quoted MySQL table path (\`schema\`.\`table\`)`);
  return table;
}

function dateLiteral(date: string, time: string | undefined, kind: DateKind): string {
  return kind === "DATE" ? `DATE '${date}'` : `TIMESTAMP '${date} ${time ?? "00:00:00"}'`;
}

const notDistinct = (left: string, right: string) => `${left} <=> ${right}`;

const WEEK_START = { monday: 2, sunday: 1, saturday: 0 } as const;

/** As `information_schema` names them. A TIMESTAMP is read in the session's time zone, which is UTC. */
const DATE_KINDS = { date: "DATE", datetime: "DATETIME", timestamp: "TIMESTAMP" } as const;

/** MySQL 8.0.19 or later. Text groups, joins and compares by the column's own collation. */
export const mysqlDialect: SqlDialect = {
  id: "mysql",
  label: "MySQL",
  types: { double: "DOUBLE", bigint: "SIGNED", integer: "SIGNED", text: "CHAR", timestamp: "DATETIME(6)", boolean: "SIGNED" },
  canonicalInLists: true,
  resultRowLimit: LIVE_RESULT_ROWS,
  inlinesCtes: false,
  preAggregatesPivots: true,
  numericBooleans: true,
  groupsTextByCollation: true,
  quoteIdent,
  tableRef,
  literal,
  // CONCAT keeps the column's collation, which a CAST would replace with the connection's.
  castText: (expr) => `CONCAT(${expr})`,
  booleanColumn: (column) => `(${column} <> 0)`,
  subquery: (select) => `(${select}) AS __t`,
  // NULLs sort first, and an alias inside an expression would mean a column of the same name.
  orderTerm(term, order, source = term) {
    const direction = order.startsWith("DESC") ? "DESC" : "ASC";
    return order.endsWith("LAST") && direction === "ASC" ? `${source} IS NULL, ${term} ASC` : `${term} ${direction}`;
  },
  notDistinct,
  likeInsensitive: (expr, pattern) => `LOWER(CONCAT(${expr})) LIKE ${literal(pattern.toLowerCase())}`,
  regexMatch: (expr, pattern) => `REGEXP_LIKE(CONCAT(${expr}), ${literal(pattern)}, 'c')`,

  /** Every bucket is a DATE, and is written with the column once. */
  dateBucket(granularity, col, calendar, kind) {
    switch (granularity) {
      case "day":
        return kind === "DATE" ? col : mysqlDay(col);
      case "week":
        return mysqlWeek(col, own(WEEK_START, calendar?.weekStart) ?? WEEK_START.monday);
      case "month":
      case "fiscalPeriod":
        return mysqlMonths(col, 1);
      case "quarter":
        return mysqlMonths(col, 3);
      case "year":
        return mysqlMonths(col, 12);
      case "fiscalYear":
        return mysqlMonths(col, 12, fiscalStartMonth(calendar));
      case "fiscalQuarter":
        return mysqlMonths(col, 3, ((fiscalStartMonth(calendar) - 1) % 3) + 1);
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
    return `(${expr} + INTERVAL ${n} ${unit})`;
  },

  asTimestamp: (column, kind) => (kind === "DATE" ? `CAST(${column} AS DATETIME(6))` : column),
  // MySQL computes a CTE that is used more than once only once; there is no hint.
  materializedCte: (name, body) => `${name} AS (${body})`,
  // MySQL can't merge a CTE with a LIMIT into the query that reads it.
  oneRowSuffix: " LIMIT 1",
  qualify: (select, condition) => `SELECT * FROM (${select}) AS __q WHERE ${condition}`,
  // MySQL has no GROUPING SETS: one SELECT per set.
  groupingSets: (exprs, sets, select) =>
    sets
      .map((set) => {
        const gid = exprs.reduce((mask, expr, i) => (set.includes(expr) ? mask : mask | (1 << (exprs.length - 1 - i))), 0);
        return select((expr) => (set.includes(expr) ? expr : "NULL"), String(gid)) + (set.length > 0 ? ` GROUP BY ${set.join(", ")}` : "");
      })
      .join(" UNION ALL "),
  windowPartition: (exprs) => exprs.join(", "),
  nullSafeEq: (left, right, cols) => cols.map((x) => notDistinct(`${left}.${x}`, `${right}.${x}`)).join(" AND "),

  /** MySQL has no percentiles. In sorted rows, one lies `(n - 1) * quarters / 4` rows after the first, between two of them. */
  quartilesCte(name, { table, where, categoryExpr, valueExpr }) {
    const rows = `${name}_r`;
    const quartile = (quarters: 1 | 2 | 3) => {
      const at = `(__c - 1) * ${quarters}`;
      const share = `(${at}) MOD 4 / 4`;
      // ROW_NUMBER is unsigned: subtracting from it can fail.
      return `SUM(CASE __i WHEN (${at}) DIV 4 + 1 THEN __v * (1 - ${share}) WHEN (${at}) DIV 4 + 2 THEN __v * (${share}) END)`;
    };
    // The last row's number is the count, in a fraction of the time COUNT(*) OVER takes.
    return (
      `${rows} AS (SELECT ${categoryExpr} AS __d0, ${valueExpr} AS __v, ` +
      `ROW_NUMBER() OVER (PARTITION BY ${categoryExpr} ORDER BY ${valueExpr}) AS __i FROM ${table}${where}), ` +
      `${name}_c AS (SELECT __d0 AS __g, MAX(__i) AS __c FROM ${rows} GROUP BY __d0), ` +
      `${name} AS (SELECT __d0, ${quartile(1)} AS __q1, ${quartile(2)} AS __med, ${quartile(3)} AS __q3, ` +
      `MIN(__v) AS __min, MAX(__v) AS __max, COUNT(__v) AS __n FROM ${rows} JOIN ${name}_c ON ${notDistinct("__d0", "__g")} GROUP BY __d0)`
    );
  },
  aggregates: {
    joinText: (value, separator) => `GROUP_CONCAT(${value} SEPARATOR '${separator}')`,
    countIf: (condition) => `COUNT(CASE WHEN ${condition} THEN 1 END)`,
    sumIf: (value, condition) => `SUM(CASE WHEN ${condition} THEN ${value} END)`,
    avgIf: (value, condition) => `AVG(CASE WHEN ${condition} THEN ${value} END)`,
    median: () => {
      throw new DialectError("Median isn't available on MySQL sources yet: MySQL has no function for it.");
    },
    percentile: () => {
      throw new DialectError("Percentile isn't available on MySQL sources yet: MySQL has no function for it.");
    },
  },
  formula: mysqlFormula,
  dateKind: (nativeType) => own(DATE_KINDS, nativeType),
};
