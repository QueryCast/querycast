/**
 * ClickHouse 26.3 or later. The SQL relies on the settings `server/clickhouse/client.ts` sends with every query: NULLs
 * from joins and empty aggregates, casts that keep them, and column names that win over aliases.
 */
import { DialectError } from "./dialectError";
import { fiscalStartMonth, groupingSets, nextIsoDay, own, parseIsoDateTime, standard, WEEK_SHIFT_DAYS, type DateKind, type SqlDialect } from "./dialect";
import { clickhouseFormula, clickhouseNumberColumn } from "./formula/clickhouse";
import { clickhouseBaseType, clickhouseString } from "./clickhouseTypes";
import { LIVE_RESULT_ROWS } from "./result";
import { sqlLiteral } from "./sqlValues";

/** Backslashes escape inside quoted names too. */
function clickhouseQuoteIdent(name: string): string {
  if (typeof name !== "string" || name.length === 0) throw new Error("SQL identifier must be a non-empty string");
  if (name.includes("\0")) throw new Error("SQL identifier must not contain NUL bytes");
  return `\`${name.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``;
}

/** `` `database`.`table` ``, quoted once by `clickhouseTablePath`: names may hold dots, so a path can't be split again. */
const TABLE_PATH_RE = /^`(?:[^`\\\0]|\\[`\\])+`\.`(?:[^`\\\0]|\\[`\\])+`$/;

export const clickhouseTablePath = (database: string, table: string) => `${clickhouseQuoteIdent(database)}.${clickhouseQuoteIdent(table)}`;

/** Buckets are Date32: a Date starts in 1970, so the week of its first days would be cut short. */
const date32 = (col: string, kind: DateKind) => (kind === "DATE" ? `toDate32(${col})` : `toDate32(${col}, 'UTC')`);

function dateLiteral(date: string, time: string | undefined, kind: DateKind): string {
  if (kind === "DATE") return `toDate32('${date}')`;
  const seconds = time === undefined ? "00:00:00" : time.length === 5 ? `${time}:00` : time;
  return `toDateTime64('${date} ${seconds}', 6, 'UTC')`;
}

/** ClickHouse turns a later date into this one, so "before the day after" would leave it out. Often stored as "no end". */
const LAST_DAY = "2299-12-31";

const quantile = (value: string, fraction: number) => `quantileExactInclusive(${fraction})(CAST(${value} AS Float64))`;

export const clickhouseDialect: SqlDialect = {
  ...standard,
  id: "clickhouse",
  label: "ClickHouse",
  types: { double: "Float64", bigint: "Int64", integer: "Int32", text: "String", timestamp: "DateTime64(6, 'UTC')", boolean: "Bool" },
  canonicalInLists: true,
  resultRowLimit: LIVE_RESULT_ROWS,
  inlinesCtes: true,
  preAggregatesPivots: true,
  quoteIdent: clickhouseQuoteIdent,
  tableRef(table) {
    if (!TABLE_PATH_RE.test(table)) throw new DialectError(`${table} is not a quoted ClickHouse table path`);
    return table;
  },
  literal: (value) => (typeof value === "string" ? clickhouseString(value) : sqlLiteral(value)),
  castText: (expr) => `CAST(${expr} AS String)`,
  likeInsensitive: (expr, pattern) => `CAST(${expr} AS String) ILIKE ${clickhouseString(pattern)}`,
  // ClickHouse lets "." match a line break unless told otherwise.
  regexMatch: (expr, pattern) => `match(CAST(${expr} AS String), ${clickhouseString(`(?-s)${pattern}`)})`,

  /** Weeks and fiscal periods shift the date like DuckDB's. */
  dateBucket(granularity, col, calendar, kind) {
    const day = date32(col, kind);
    switch (granularity) {
      case "day":
        return kind === "DATE" ? col : day;
      case "week": {
        const days = own(WEEK_SHIFT_DAYS, calendar?.weekStart) ?? 0;
        return days === 0 ? `toMonday(${day})` : `subtractDays(toMonday(addDays(${day}, ${days})), ${days})`;
      }
      case "month":
      case "fiscalPeriod":
        return `toStartOfMonth(${day})`;
      case "quarter":
        return `toStartOfQuarter(${day})`;
      case "year":
        return `toStartOfYear(${day})`;
      case "fiscalYear":
      case "fiscalQuarter": {
        const start = fiscalStartMonth(calendar);
        const trunc = granularity === "fiscalYear" ? "toStartOfYear" : "toStartOfQuarter";
        const months = granularity === "fiscalYear" ? start - 1 : (start - 1) % 3;
        return months === 0 ? `${trunc}(${day})` : `addMonths(${trunc}(subtractMonths(${day}, ${months})), ${months})`;
      }
    }
  },

  dateCompare(expr, op, value, kind) {
    const { date, time } = parseIsoDateTime(value);
    if (op === "<=" && time === undefined) {
      if (kind === "DATE") return `${expr} <= ${dateLiteral(date, undefined, kind)}`;
      return date < LAST_DAY ? `${expr} < ${dateLiteral(nextIsoDay(date), undefined, kind)}` : `${expr} <= ${dateLiteral(date, "23:59:59.999999", kind)}`;
    }
    if (kind === "DATE" && time !== undefined && /[1-9]/.test(time) && (op === "<" || op === ">=")) {
      return `${expr} ${op} ${dateLiteral(nextIsoDay(date), undefined, "DATE")}`;
    }
    return `${expr} ${op} ${dateLiteral(date, kind === "DATE" ? undefined : time, kind)}`;
  },

  addInterval(expr, n, unit, kind) {
    if (!Number.isSafeInteger(n)) throw new DialectError(`Interval must be a whole number, got ${String(n)}`);
    return `${unit === "DAY" ? "addDays" : "addMonths"}(${kind === "DATE" ? `toDate32(${expr})` : expr}, ${n})`;
  },

  asTimestamp: (column) => `CAST(${column} AS DateTime64(6, 'UTC'))`,
  materializedCte: (name, body) => `${name} AS (${body})`,
  qualify: (select, condition) => `${select} QUALIFY ${condition}`,
  groupingSets: groupingSets((exprs) => `GROUPING(${exprs.join(", ")})`),
  windowPartition: (exprs) => exprs.join(", "),
  nullSafeEq: (left, right, cols) => cols.map((x) => standard.notDistinct(`${left}.${x}`, `${right}.${x}`)).join(" AND "),
  quartilesCte(name, { table, where, categoryExpr, valueExpr }) {
    return this.materializedCte(
      name,
      `SELECT ${categoryExpr} AS __d0, ${quantile(valueExpr, 0.25)} AS __q1, ${quantile(valueExpr, 0.5)} AS __med, ` +
        // A count is unsigned, and ClickHouse has no common type for that and the BIGINT NULLs it is united with.
        `${quantile(valueExpr, 0.75)} AS __q3, MIN(${valueExpr}) AS __min, MAX(${valueExpr}) AS __max, CAST(COUNT(${valueExpr}) AS Int64) AS __n ` +
        `FROM ${table}${where} GROUP BY ${categoryExpr}`,
    );
  },
  aggregates: {
    countIf: (condition) => `countIf(${condition})`,
    sumIf: (value, condition) => `sumIf(${value}, ${condition})`,
    avgIf: (value, condition) => `avgIf(${value}, ${condition})`,
    median: (value) => quantile(value, 0.5),
    percentile: quantile,
    joinText: (value, separator) => `groupConcat(${clickhouseString(separator)})(${value})`,
  },
  formula: clickhouseFormula,
  dateKind(nativeType) {
    const type = clickhouseBaseType(nativeType);
    if (type === "Date" || type === "Date32") return "DATE";
    // Both are instants: a time zone in the type only says how ClickHouse writes them.
    return type.startsWith("DateTime") ? "TIMESTAMP" : undefined;
  },

  dimensionColumn(column, nativeType) {
    const type = clickhouseBaseType(nativeType);
    if (type === "Float32") return clickhouseNumberColumn(column, nativeType);
    // Its padding would show as NUL characters.
    if (type.startsWith("FixedString")) return `CAST(${column} AS String)`;
    // Text compared with it, and the parts of the date, are read in the column's own time zone.
    return type.startsWith("DateTime") && type.includes("'") ? `toTimeZone(${column}, 'UTC')` : column;
  },
  // ClickHouse adds 64-bit integers up as 64-bit integers, wrapping round without an error.
  addend: (value, agg, nativeType) =>
    agg === "avg" ? `CAST(${value} AS Float64)` : nativeType !== undefined && /^U?Int64$/.test(clickhouseBaseType(nativeType)) ? `toInt128(${value})` : value,
  asBoolean: (condition) => `CAST(${condition} AS Bool)`,
  // Only a Nullable key is NULL in the sets that leave it out, and GROUPING refuses any other before ClickHouse 26.8.
  groupingKey: (expr) => `toNullable(${expr})`,
  // ClickHouse joins only on conditions that are all equalities, or an OR of those.
  sameDayJoin: (current, previous, shifted) =>
    `(${current} IS NOT DISTINCT FROM ${shifted} AND toDayOfMonth(${current}) IS NOT DISTINCT FROM toDayOfMonth(${previous}))`,
  // ORDER BY after UNION ALL sorts only its last part, and takes the table's column over an output column of that name.
  ordered: (select, orderBy) => `SELECT * FROM (${select}) ORDER BY ${orderBy}`,
};
