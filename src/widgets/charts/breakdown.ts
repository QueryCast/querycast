import type { QueryResult } from "../../query/result";
import type { ScalarValue } from "../../document/types";

export type BreakdownSeries = {
  value: ScalarValue;
  /** The "Others" bucket (its `value` is null and does not mean a missing breakdown value). */
  other: boolean;
  /** values[metric][categoryIndex]; null where the category has no row for this breakdown value. */
  values: (number | null)[][];
};

export type BreakdownPivot = {
  /** Raw d0 values in result order: category index = x position = click index. */
  categories: ScalarValue[];
  series: BreakdownSeries[];
};

// The same value (or Others) in two periods has the same key.
export const seriesKey = (value: ScalarValue, other: boolean): string => (other ? "other" : `v:${typeof value}:${String(value)}`);

const num = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

export function pivotBreakdown(result: QueryResult, metricCount: number): BreakdownPivot {
  const col = (alias: string, fallback: number) => {
    const i = result.columns.indexOf(alias);
    return i >= 0 ? i : fallback;
  };
  const d0 = col("d0", 0);
  const d1 = col("d1", 1);
  const otherCol = result.columns.indexOf("other");
  const metricCols = Array.from({ length: metricCount }, (_, m) => col(`m${m}`, 2 + m));

  const categories: ScalarValue[] = [];
  const categoryIndex = new Map<ScalarValue, number>();
  const seriesByKey = new Map<string, BreakdownSeries>();

  for (const row of result.rows) {
    const category = row[d0] as ScalarValue;
    let c = categoryIndex.get(category);
    if (c === undefined) {
      c = categories.length;
      categoryIndex.set(category, c);
      categories.push(category);
    }
    const other = otherCol >= 0 && row[otherCol] === true;
    const value = other ? null : (row[d1] as ScalarValue);
    const key = seriesKey(value, other);
    let series = seriesByKey.get(key);
    if (!series) {
      series = { value, other, values: metricCols.map(() => []) };
      seriesByKey.set(key, series);
    }
    metricCols.forEach((mc, m) => {
      series.values[m]![c] = num(row[mc]);
    });
  }

  const series = [...seriesByKey.values()];
  for (const s of series) for (const v of s.values) for (let i = 0; i < categories.length; i++) v[i] ??= null;
  const total = (s: BreakdownSeries) => s.values[0]?.reduce<number>((sum, v) => sum + (v ?? 0), 0) ?? 0;
  series.sort((a, b) => Number(a.other) - Number(b.other) || total(b) - total(a));
  return { categories, series };
}

export function canStack(breakdown: boolean, metricCount: number): boolean {
  return breakdown || metricCount > 1;
}

// A saved `stacked` wins; unset means stacked only with a breakdown. A chart with one series never stacks: a saved
// `stacked` is kept for when a second series comes back, but it can't disable a log scale meanwhile.
export function isBarStacked(style: { stacked?: boolean }, breakdown: boolean, metricCount: number): boolean {
  return canStack(breakdown, metricCount) && (style.stacked ?? breakdown);
}

export function isLineStacked(style: { stacked?: boolean }, breakdown: boolean, metricCount: number): boolean {
  return canStack(breakdown, metricCount) && Boolean(style.stacked);
}
