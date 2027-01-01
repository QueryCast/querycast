import type { QueryResult } from "../../query/result";
import type { CalendarSettings, Granularity, ScalarValue } from "../../document/types";
import { bucketStart, shiftDate, toIsoDate, type PeriodOffset } from "../../query/calendar";
import type { ChartRendererProps } from "../types";
import { pivotBreakdown, seriesKey } from "./breakdown";

export { seriesKey };

/** Dates on the period's own date field move by the period's offset; anything else is matched by value. */
export function comparisonDateAlignment({
  widget,
  comparisonStatus,
  dimensionFields,
  calendar,
}: Pick<ChartRendererProps, "widget" | "comparisonStatus" | "dimensionFields" | "calendar">): ComparisonAlignmentInput["date"] {
  const d0Field = dimensionFields[0] ?? null;
  if (comparisonStatus?.state !== "on" || comparisonStatus.offset === undefined) return undefined;
  if (d0Field?.type !== "date" || comparisonStatus.dateFieldId !== d0Field.id) return undefined;
  return { offset: comparisonStatus.offset, granularity: widget.query.dimensions[0]?.granularity, calendar };
}

export type ComparisonAlignmentInput = {
  categories: ScalarValue[];
  comparison: QueryResult;
  metricCount: number;
  /** The comparison result is a long breakdown result (d0, d1, m0..mN[, other]). */
  breakdown?: boolean;
  /**
   * Set when d0 is a date on the period's own date field: each current bucket is compared with the bucket one
   * `offset` earlier. Without it, categories are matched by value.
   */
  date?: { offset: PeriodOffset; granularity?: Granularity; calendar?: Partial<CalendarSettings> };
  /** Per metric: a running total, read through the comparison's own dates rather than per category. */
  runningTotals?: boolean[];
};

export type AlignedComparison = {
  /** For each current category, the comparison result's own d0 value it is compared with (undefined = none). */
  sources: (ScalarValue | undefined)[];
  /** Per breakdown series key (`seriesKey(null, false)` without a breakdown): values[metric][categoryIndex]. */
  series: Map<string, (number | null)[][]>;
};

export function alignComparison({ categories, comparison, metricCount, breakdown, date, runningTotals }: ComparisonAlignmentInput): AlignedComparison {
  const pivot = breakdown
    ? pivotBreakdown(comparison, metricCount)
    : pivotBreakdown(
        {
          columns: ["d0", "d1", ...Array.from({ length: metricCount }, (_, m) => `m${m}`)],
          rows: comparison.rows.map((row) => [row[column(comparison, "d0", 0)], null, ...Array.from({ length: metricCount }, (_, m) => row[column(comparison, `m${m}`, 1 + m)])]),
        },
        metricCount,
      );
  const plain = (value: ScalarValue) => (date ? (toIsoDate(value) ?? `v:${String(value)}`) : `${typeof value}:${String(value)}`);
  const indexByKey = new Map<string, number>();
  pivot.categories.forEach((value, i) => {
    const key = plain(value);
    if (!indexByKey.has(key)) indexByKey.set(key, i);
  });

  // The comparison result's own key for each current category: a value match, or the date one offset earlier.
  const keys = categories.map((value): string | undefined => {
    if (!date) return plain(value);
    const iso = toIsoDate(value);
    if (iso === null) return undefined;
    const shifted = shiftDate(iso, date.offset);
    return date.granularity ? bucketStart(shifted, date.granularity, date.calendar) : shifted;
  });
  const positions = keys.map((key) => (key === undefined ? undefined : indexByKey.get(key)));
  const through = date && runningTotals?.some(Boolean) ? runningTotalSources(categories.map(toIsoDate), keys, pivot.categories.map(toIsoDate)) : undefined;

  const series = new Map<string, (number | null)[][]>();
  for (const s of pivot.series) {
    series.set(
      breakdown ? seriesKey(s.value, s.other) : seriesKey(null, false),
      s.values.map((values, m) => {
        if (!runningTotals?.[m]) return positions.map((p) => (p === undefined ? null : (values[p] ?? null)));
        let last: number | null = null;
        // Without a breakdown every category has its own total, and the rows may come back in any order.
        const held = breakdown ? values.map((v) => (last = v ?? last)) : values;
        return (through ?? positions).map((p) => (p === undefined ? null : (held[p] ?? null)));
      }),
    );
  }
  return { sources: positions.map((p) => (p === undefined ? undefined : pivot.categories[p])), series };
}

/**
 * Along dates in either order, a running total is the comparison's total through its last date that the shifted one has
 * reached, whether or not that date has rows. The current dates set the direction: shifted ones can tie, as several days
 * fall back onto one month end. Elsewhere where a missing category falls depends on the source's collation, so only a
 * matching category's total is known, as in a comparison table.
 */
function runningTotalSources(axis: (string | null)[], keys: (string | undefined)[], dates: (string | null)[]): (number | undefined)[] | undefined {
  const runs = (list: (string | null)[], up: boolean) => {
    const known = list.filter((d) => d !== null);
    return known.every((d, i) => i === 0 || (up ? known[i - 1]! <= d : known[i - 1]! >= d));
  };
  const up = runs(axis, true) && runs(dates, true);
  // Neither direction, or no way to tell with a single date on each side.
  if (up === (runs(axis, false) && runs(dates, false))) return undefined;
  // Sorted dates satisfy the test on a prefix, so a binary search finds its end.
  const known = dates.flatMap((d, j) => (d === null ? [] : [{ d, j }]));
  return keys.map((key) => {
    if (key === undefined) return undefined;
    let lo = 0;
    let hi = known.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (up ? known[mid]!.d <= key : known[mid]!.d >= key) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? undefined : known[lo - 1]!.j;
  });
}

function column(result: QueryResult, alias: string, fallback: number): number {
  const i = result.columns.indexOf(alias);
  return i >= 0 ? i : fallback;
}
