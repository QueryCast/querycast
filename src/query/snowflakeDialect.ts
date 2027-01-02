import type { LiveTableRef } from "../document/types";
import { fiscalStartMonth, groupingSets, nextIsoDay, own, parseIsoDateTime, standard, type DateKind, type SqlDialect } from "./dialect";
import { DialectError } from "./dialectError";
import { snowflakeFormula, snowflakePattern } from "./formula/snowflake";
import { LIVE_RESULT_ROWS } from "./result";
import { snowflakeCivil, snowflakeString, snowflakeWeek } from "./snowflakeSql";
import { quoteIdent, sqlLiteral } from "./sqlValues";

const TABLE_PATH_RE = /^"(?:[^"\0]|"")+"\."(?:[^"\0]|"")+"\."(?:[^"\0]|"")+"$/;

/** Quoted, so names keep the case Snowflake stores them in. `catalog` is the database. */
export function snowflakeTablePath({ catalog, schema, table }: LiveTableRef): string {
  return [catalog ?? "", schema, table].map(quoteIdent).join(".");
}

function tableRef(table: string): string {
  if (!TABLE_PATH_RE.test(table)) throw new DialectError(`${table} is not a quoted Snowflake table path ("database"."schema"."table")`);
  return table;
}

/** With their format, as the account's input settings would otherwise read them. */
function dateLiteral(date: string, time: string | undefined, kind: DateKind): string {
  if (kind === "DATE") return `TO_DATE('${date}', 'YYYY-MM-DD')`;
  const [clock = "00:00:00", fraction = ""] = (time ?? "00:00:00").split(".");
  const at = `${date} ${clock.length === 5 ? `${clock}:00` : clock}.${fraction.padEnd(6, "0")}`;
  return `TO_TIMESTAMP_${kind === "TIMESTAMP" ? "LTZ" : "NTZ"}('${at}', 'YYYY-MM-DD HH24:MI:SS.FF6')`;
}

const DATE_KINDS = { DATE: "DATE", TIMESTAMP_NTZ: "DATETIME", TIMESTAMP_LTZ: "TIMESTAMP", TIMESTAMP_TZ: "TIMESTAMP" } as const;

const percentile = (value: string, fraction: number) => `PERCENTILE_CONT(${fraction}) WITHIN GROUP (ORDER BY CAST(${value} AS DOUBLE))`;

/** Statements run with the UTC time zone (`server/snowflake/client.ts`). Nothing else here may depend on account settings. */
export const snowflakeDialect: SqlDialect = {
  ...standard,
  id: "snowflake",
  label: "Snowflake",
  types: { double: "DOUBLE", bigint: "BIGINT", integer: "INTEGER", text: "VARCHAR", timestamp: "TIMESTAMP_NTZ", boolean: "BOOLEAN" },
  canonicalInLists: true,
  resultRowLimit: LIVE_RESULT_ROWS,
  inlinesCtes: false,
  preAggregatesPivots: false,
  quoteIdent,
  tableRef,
  literal: (value) => (typeof value === "string" ? snowflakeString(value) : sqlLiteral(value)),
  castText: (expr) => `CAST(${expr} AS VARCHAR)`,
  likeInsensitive: (expr, pattern) => `CAST(${expr} AS VARCHAR) ILIKE ${snowflakeString(pattern)} ESCAPE '\\\\'`,
  regexMatch(expr, written) {
    const { pattern, parameters } = snowflakePattern(written);
    return `REGEXP_INSTR(CAST(${expr} AS VARCHAR), ${snowflakeString(pattern)}, 1, 1, 0, '${parameters}') > 0`;
  },

  dateBucket(granularity, col, calendar, kind) {
    const day = kind === "DATE" ? col : `CAST(${snowflakeCivil(col, kind)} AS DATE)`;
    switch (granularity) {
      case "day":
        return day;
      case "week":
        return snowflakeWeek(day, calendar?.weekStart);
      case "fiscalPeriod":
        return `DATE_TRUNC('month', ${day})`;
      case "month":
      case "quarter":
      case "year":
        return `DATE_TRUNC('${granularity}', ${day})`;
      case "fiscalYear":
      case "fiscalQuarter": {
        const start = fiscalStartMonth(calendar);
        const unit = granularity === "fiscalYear" ? "year" : "quarter";
        const months = granularity === "fiscalYear" ? start - 1 : (start - 1) % 3;
        if (months === 0) return `DATE_TRUNC('${unit}', ${day})`;
        return `DATEADD(month, ${months}, DATE_TRUNC('${unit}', DATEADD(month, -${months}, ${day})))`;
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
  dateLiteral(value, kind) {
    const { date, time } = parseIsoDateTime(value);
    return dateLiteral(date, time, kind);
  },

  // A month is moved as a UTC civil date-time: a TIMESTAMP_TZ would move in its own offset.
  addInterval: (expr, n, unit, kind) => `DATEADD(${unit === "DAY" ? "day" : "month"}, ${n}, ${kind === "TIMESTAMP" ? snowflakeCivil(expr, kind) : expr})`,
  asTimestamp: snowflakeCivil,
  materializedCte: (name, body) => `${name} AS (${body})`,
  qualify: (select, condition) => `${select} QUALIFY ${condition}`,
  groupingSets: groupingSets((exprs) => `GROUPING(${exprs.join(", ")})`),
  windowPartition: (exprs) => exprs.join(", "),
  nullSafeEq: (left, right, cols) => cols.map((x) => standard.notDistinct(`${left}.${x}`, `${right}.${x}`)).join(" AND "),
  log10: (expr) => `LOG(10, ${expr})`,
  quartilesCte(name, { table, where, categoryExpr, valueExpr }) {
    return this.materializedCte(
      name,
      `SELECT ${categoryExpr} AS __d0, ${percentile(valueExpr, 0.25)} AS __q1, ${percentile(valueExpr, 0.5)} AS __med, ` +
        `${percentile(valueExpr, 0.75)} AS __q3, MIN(${valueExpr}) AS __min, MAX(${valueExpr}) AS __max, COUNT(${valueExpr}) AS __n ` +
        `FROM ${table}${where} GROUP BY ${categoryExpr}`,
    );
  },
  // Averages and percentiles of a NUMBER keep only a few decimals.
  addend: (value, agg) => (agg === "avg" ? `CAST(${value} AS DOUBLE)` : value),
  aggregates: {
    joinText: (value, separator) => `LISTAGG(${value}, '${separator}')`,
    countIf: (condition) => `COUNT_IF(${condition})`,
    sumIf: (value, condition) => `SUM(IFF(${condition}, ${value}, NULL))`,
    avgIf: (value, condition) => `AVG(IFF(${condition}, CAST(${value} AS DOUBLE), NULL))`,
    median: (value) => percentile(value, 0.5),
    percentile,
  },
  formula: snowflakeFormula,
  dateKind: (nativeType) => own(DATE_KINDS, nativeType.replace(/\(\d+\)$/, "").toUpperCase()),
};
