/** Snowflake SQL that both its dialect and its formulas write. */
import type { WeekStart } from "../document/types";
import type { DateKind } from "./dialect";

/** Backslashes escape in a quoted string here, as in GoogleSQL. */
export function snowflakeString(text: string): string {
  if (text.includes("\0")) throw new Error("SQL string literal must not contain NUL bytes");
  return `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}'`;
}

/** The civil (UTC) date-time a value stands for. Every statement runs with the UTC time zone. */
export function snowflakeCivil(value: string, kind: DateKind): string {
  if (kind === "DATETIME") return value;
  return kind === "DATE" ? `CAST(${value} AS TIMESTAMP_NTZ)` : `CAST(CONVERT_TIMEZONE('UTC', ${value}) AS TIMESTAMP_NTZ)`;
}

const FIRST_WEEKS: Readonly<Record<WeekStart, string>> = { monday: "1970-01-05", sunday: "1970-01-04", saturday: "1970-01-03" };

/** The first day of a date's or date-time's week, as a DATE. Snowflake's own weeks start on the day the account chose. */
export function snowflakeWeek(date: string, start: WeekStart = "monday"): string {
  const first = `TO_DATE('${FIRST_WEEKS[start]}', 'YYYY-MM-DD')`;
  return `DATEADD(day, FLOOR(DATEDIFF(day, ${first}, ${date}) / 7) * 7, ${first})`;
}
