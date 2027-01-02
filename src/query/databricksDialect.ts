/**
 * Databricks SQL. Its API has no session to set a time zone in, and an administrator can change the default, so nothing
 * here may depend on it. TIMESTAMP is an instant and TIMESTAMP_NTZ a civil date-time: casting one to the other, comparing
 * them, `date_trunc` and `timestampdiff` all go through the session's zone.
 */
import { isLiveTableName, type LiveTableRef, type ScalarValue } from "../document/types";
import { fiscalStartMonth, groupingSets, nextIsoDay, own, parseIsoDateTime, standard, WEEK_SHIFT_DAYS, type DateKind, type SqlDialect } from "./dialect";
import { DialectError } from "./dialectError";
import { databricksFormula } from "./formula/databricks";
import { LIVE_RESULT_ROWS } from "./result";
import { sqlLiteral as duckdbLiteral } from "./sqlValues";

/** The SQL scanner in `server/live/coalesce.ts` reads a backslash in backticks as an escape, and `${` is a variable. */
export const isDatabricksIdentifier = (name: unknown): name is string => isLiveTableName(name) && !/[\\\n\r]|\$\{/.test(name);

function quoteIdent(name: string): string {
  if (!isDatabricksIdentifier(name)) throw new DialectError(`"${name}" can't be used as a Databricks name`);
  return `\`${name.replace(/`/g, "``")}\``;
}

export function databricksTablePath({ catalog, schema, table }: LiveTableRef): string {
  return [catalog, schema, table].filter((part) => part !== undefined).map(quoteIdent).join(".");
}

const TABLE_PATH_RE = /^`(?:[^`\\]|``)+`(?:\.`(?:[^`\\]|``)+`){2}$/;

function tableRef(table: string): string {
  if (!TABLE_PATH_RE.test(table)) throw new DialectError(`${table} is not a quoted Databricks table path (\`catalog\`.\`schema\`.\`table\`)`);
  return table;
}

/** `${name}` is replaced with a variable's value even inside a string, unless the `{` is escaped too. */
function stringLiteral(text: string): string {
  if (text.includes("\0")) throw new Error("SQL string literal must not contain NUL bytes");
  const escaped = text
    .replace(/[\\']/g, "\\$&")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\$(\{?)/g, (_, brace: string) => (brace ? "\\$\\{" : "\\$"));
  return `'${escaped}'`;
}

const literal = (value: ScalarValue | string | number) => (typeof value === "string" ? stringLiteral(value) : duckdbLiteral(value));

/** The civil UTC date-time of an instant. */
const civil = (instant: string) => `CAST(timestampadd(MICROSECOND, unix_micros(${instant}), TIMESTAMP_NTZ '1970-01-01 00:00:00') AS TIMESTAMP_NTZ)`;

const asDate = (col: string, kind: DateKind) => (kind === "DATE" ? col : `CAST(${kind === "TIMESTAMP" ? civil(col) : col} AS DATE)`);

function dateLiteral(date: string, time: string | undefined, kind: DateKind): string {
  if (kind === "DATE") return `DATE '${date}'`;
  const at = `${date} ${time ?? "00:00:00"}`;
  return kind === "TIMESTAMP" ? `TIMESTAMP '${at}Z'` : `TIMESTAMP_NTZ '${at}'`;
}

const DATE_KINDS = { DATE: "DATE", TIMESTAMP: "TIMESTAMP", TIMESTAMP_NTZ: "DATETIME" } as const;

export const databricksDialect: SqlDialect = {
  ...standard,
  id: "databricks",
  label: "Databricks",
  types: { double: "DOUBLE", bigint: "BIGINT", integer: "INT", text: "STRING", timestamp: "TIMESTAMP_NTZ", boolean: "BOOLEAN" },
  canonicalInLists: true,
  resultRowLimit: LIVE_RESULT_ROWS,
  inlinesCtes: true,
  preAggregatesPivots: false,
  quoteIdent,
  tableRef,
  literal,
  castText: (expr) => `CAST(${expr} AS STRING)`,
  // Backslash is ILIKE's default escape.
  likeInsensitive: (expr, pattern) => `CAST(${expr} AS STRING) ILIKE ${stringLiteral(pattern)}`,
  regexMatch: (expr, pattern) => `CAST(${expr} AS STRING) RLIKE ${stringLiteral(pattern)}`,

  /** Every bucket is a DATE, as on the other live sources. */
  dateBucket(granularity, col, calendar, kind) {
    const day = asDate(col, kind);
    switch (granularity) {
      case "day":
        return day;
      case "week": {
        const days = own(WEEK_SHIFT_DAYS, calendar?.weekStart) ?? 0;
        return days === 0 ? `trunc(${day}, 'WEEK')` : `date_sub(trunc(date_add(${day}, ${days}), 'WEEK'), ${days})`;
      }
      case "month":
      case "fiscalPeriod":
        return `trunc(${day}, 'MONTH')`;
      case "quarter":
        return `trunc(${day}, 'QUARTER')`;
      case "year":
        return `trunc(${day}, 'YEAR')`;
      case "fiscalYear":
      case "fiscalQuarter": {
        const start = fiscalStartMonth(calendar);
        const unit = granularity === "fiscalYear" ? "YEAR" : "QUARTER";
        const months = granularity === "fiscalYear" ? start - 1 : (start - 1) % 3;
        return months === 0 ? `trunc(${day}, '${unit}')` : `add_months(trunc(add_months(${day}, -${months}), '${unit}'), ${months})`;
      }
    }
  },

  dateCompare(expr, op, value, kind) {
    const { date, time } = parseIsoDateTime(value);
    if (op === "<=" && time === undefined) return `${expr} < ${dateLiteral(nextIsoDay(date), undefined, kind)}`;
    if (kind === "DATE" && time !== undefined && /[1-9]/.test(time) && (op === "<" || op === ">=")) {
      return `${expr} ${op} ${dateLiteral(nextIsoDay(date), undefined, "DATE")}`;
    }
    return `${expr} ${op} ${dateLiteral(date, time, kind)}`;
  },

  addInterval(expr, n, unit, kind) {
    if (!Number.isSafeInteger(n)) throw new DialectError(`Interval must be a whole number, got ${String(n)}`);
    if (kind === "DATE") return unit === "DAY" ? `date_add(${expr}, ${n})` : `add_months(${expr}, ${n})`;
    if (kind === "DATETIME") return `CAST(timestampadd(${unit}, ${n}, ${expr}) AS TIMESTAMP_NTZ)`;
    if (unit === "DAY") return `timestampadd(HOUR, ${n * 24}, ${expr})`;
    // Months move the civil UTC date-time, read back through text, which can say it is in UTC.
    return `CAST(concat(CAST(timestampadd(MONTH, ${n}, ${civil(expr)}) AS STRING), 'Z') AS TIMESTAMP)`;
  },

  asTimestamp: (column, kind) => (kind === "TIMESTAMP" ? civil(column) : kind === "DATE" ? `CAST(${column} AS TIMESTAMP_NTZ)` : column),
  materializedCte: (name, body) => `${name} AS (${body})`,
  qualify: (select, condition) => `${select} QUALIFY ${condition}`,
  // `grouping` takes one argument, and `grouping_id` only the whole GROUP BY list.
  groupingSets: groupingSets((exprs) => `(${exprs.map((e, i) => `grouping(${e}) * ${2 ** (exprs.length - 1 - i)}`).join(" + ")})`),
  windowPartition: (exprs) => exprs.join(", "),
  nullSafeEq: (left, right, cols) => cols.map((x) => standard.notDistinct(`${left}.${x}`, `${right}.${x}`)).join(" AND "),
  quartilesCte(name, { table, where, categoryExpr, valueExpr }) {
    const quartile = (fraction: number) => `percentile_cont(${fraction}) WITHIN GROUP (ORDER BY ${valueExpr})`;
    return this.materializedCte(
      name,
      `SELECT ${categoryExpr} AS __d0, ${quartile(0.25)} AS __q1, ${quartile(0.5)} AS __med, ${quartile(0.75)} AS __q3, ` +
        `MIN(${valueExpr}) AS __min, MAX(${valueExpr}) AS __max, COUNT(${valueExpr}) AS __n FROM ${table}${where} GROUP BY ${categoryExpr}`,
    );
  },
  aggregates: {
    countIf: (condition) => `COUNT(*) FILTER (WHERE ${condition})`,
    sumIf: (value, condition) => `SUM(${value}) FILTER (WHERE ${condition})`,
    avgIf: (value, condition) => `AVG(${value}) FILTER (WHERE ${condition})`,
    median: (value) => `percentile_cont(0.5) WITHIN GROUP (ORDER BY ${value})`,
    percentile: (value, fraction) => `percentile_cont(${fraction}) WITHIN GROUP (ORDER BY ${value})`,
    joinText: (value, separator) => `string_agg(${value}, ${stringLiteral(separator)})`,
  },
  formula: databricksFormula,
  formulaDateKind: "DATETIME",
  // `EXTRACT` reads an instant in the session's zone. Only equalities, so that it joins by hash.
  sameDayJoin: (current, previous, shifted, kind) =>
    `(${standard.notDistinct(current, shifted)} AND ${standard.notDistinct(`EXTRACT(DAY FROM ${asDate(current, kind)})`, `EXTRACT(DAY FROM ${asDate(previous, kind)})`)})`,
  // A filter's 0.1 isn't a FLOAT's.
  dimensionColumn: (column, nativeType) => (nativeType.toUpperCase() === "FLOAT" ? databricksFormula.numberColumn(column, nativeType) : column),
  // As in formulas: a DECIMAL's average loses decimals.
  addend: (value, agg) => (agg === "avg" ? `CAST(${value} AS DOUBLE)` : value),
  dateKind: (nativeType) => own(DATE_KINDS, nativeType.toUpperCase()),
};
