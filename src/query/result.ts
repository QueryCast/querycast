export const LIVE_RESULT_ROWS = 10_000;

/** `truncated`: a live source returned only the first rows of a larger result. */
export type QueryResult = { columns: string[]; rows: unknown[][]; truncated?: boolean };

/**
 * Results carry no NaN, Infinity or -0: they reach the browser as JSON, which turns them into null and 0, so every
 * engine's decoder does too and the server's own results match what the browser gets.
 */
export function finiteOrNull(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  return value === 0 ? 0 : value;
}

/** `2026-01-02 03:04:05.123456` -> `2026-01-02T03:04:05.123`, the DuckDB result convention. */
export function isoDateTime(text: string): string {
  const [base, fraction] = text.replace(/([+-]\d{2}(?::?\d{2}){0,2})$/, "").replace(" ", "T").split(".");
  if (!fraction) return base!;
  const ms = fraction.slice(0, 3).padEnd(3, "0");
  return ms === "000" ? base! : `${base}.${ms}`;
}
