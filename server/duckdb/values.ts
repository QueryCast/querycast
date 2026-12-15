/**
 * The same result values as the browser's engine (`src/data/duckdb.ts`): whole and decimal numbers as numbers, a DATE as
 * "YYYY-MM-DD", a TIMESTAMP as "YYYY-MM-DDTHH:mm:ss" with milliseconds only when there are any, and no zone.
 */
import { duckdbDialect, type SqlDialect } from "../../src/query/dialect";

/** The browser's DuckDB 1.1 answers `date_trunc` with a DATE; this DuckDB answers a TIMESTAMP unless it is cast. */
export const nativeDuckdbDialect: SqlDialect = {
  ...duckdbDialect,
  dateBucket: (...args) => `CAST(${duckdbDialect.dateBucket(...args)} AS DATE)`,
};

const MAX_DATE_MS = 8.64e15;
const DAY_MS = 86_400_000;

function iso(ms: number): string | null {
  return Math.abs(ms) <= MAX_DATE_MS ? new Date(ms).toISOString().slice(0, -1) : null;
}

/** `api` is passed in because the module is loaded only once a view link needs it. */
export function plainValue(api: typeof import("@duckdb/node-api"), value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof api.DuckDBDateValue) return iso(value.days * DAY_MS)?.slice(0, 10) ?? null;
  if (value instanceof api.DuckDBTimestampValue) return iso(Number(value.micros / 1000n))?.replace(/\.000$/, "") ?? null;
  if (value instanceof api.DuckDBDecimalValue) return value.toDouble();
  return String(value);
}
