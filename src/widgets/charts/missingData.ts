// A grouped result has no row for a date bucket with no data, so the buckets between the first and last date are filled
// in here (no extra query), on the report calendar's buckets (week start, fiscal year start).
import type { CalendarSettings, Granularity, MissingDataPolicy, ScalarValue } from "../../document/types";
import { addDays, bucketStart, isIsoDate, shiftDate, toIsoDate } from "../../query/calendar";

export type MissingDataChart = "bar" | "line" | "area" | "combo";

export const DEFAULT_MISSING_DATA: Record<MissingDataChart, MissingDataPolicy> = { line: "gap", area: "gap", combo: "gap", bar: "zero" };

// A missing bar is an empty slot whether it breaks or connects, so bars offer no "connect"; one saved from a line chart
// switched to bars draws and reads as "gap".
export function missingDataPolicy(type: MissingDataChart, saved: MissingDataPolicy | undefined): MissingDataPolicy {
  const policy = saved ?? DEFAULT_MISSING_DATA[type];
  return type === "bar" && policy === "connect" ? "gap" : policy;
}

const MAX_FILLED = 2000;

const MONTHS: Partial<Record<Granularity, number>> = { month: 1, fiscalPeriod: 1, quarter: 3, fiscalQuarter: 3, year: 12, fiscalYear: 12 };

export function nextBucket(iso: string, granularity: Granularity): string {
  if (granularity === "day") return addDays(iso, 1);
  if (granularity === "week") return addDays(iso, 7);
  return shiftDate(iso, { months: MONTHS[granularity] ?? 1 });
}

export type FilledCategories = {
  categories: ScalarValue[];
  sourceIndex: (number | null)[];
};

// Leaves the categories as they are when they are not dates in ascending order (a chart sorted by value), or when
// filling would add too many. A blank (null) date category keeps its place after the dates.
export function fillDateGaps(categories: readonly ScalarValue[], granularity: Granularity, calendar?: Partial<CalendarSettings>): FilledCategories {
  const unchanged = { categories: [...categories], sourceIndex: categories.map((_, i) => i) };
  const dated: { iso: string; index: number }[] = [];
  const blanks: number[] = [];
  for (let i = 0; i < categories.length; i++) {
    const value = categories[i];
    if (value === null || value === undefined) {
      blanks.push(i);
      continue;
    }
    // Only real dates ("2024-99-99" text would throw, "2024-01-01 Foo" would make up "2024-02-01 Foo").
    const iso = toIsoDate(value);
    if (!iso || !isIsoDate(iso) || String(value).slice(10).trim().replace(/^T?[\d:.]*Z?$/, "") !== "") return unchanged;
    dated.push({ iso: bucketStart(iso, granularity, calendar), index: i });
  }
  if (dated.length < 2 || blanks.some((b) => b < dated.at(-1)!.index)) return unchanged;
  for (let i = 1; i < dated.length; i++) if (dated[i]!.iso <= dated[i - 1]!.iso) return unchanged;

  // Added buckets copy the form of the result's own values ("2024-01-01" or "2024-01-01 00:00:00").
  const sample = String(categories[dated[0]!.index]);
  const suffix = sample.slice(10);
  const out: ScalarValue[] = [];
  const sourceIndex: (number | null)[] = [];
  let next = 0;
  for (let iso = dated[0]!.iso; iso <= dated.at(-1)!.iso; iso = nextBucket(iso, granularity)) {
    if (out.length >= MAX_FILLED) return unchanged;
    if (dated[next]?.iso === iso) {
      out.push(categories[dated[next]!.index]!);
      sourceIndex.push(dated[next]!.index);
      next++;
    } else {
      out.push(`${iso}${suffix}`);
      sourceIndex.push(null);
    }
  }
  // A value not on the bucket grid (it should not happen) means the walk would drop it: keep the categories as they were.
  if (next !== dated.length) return unchanged;
  for (const b of blanks) {
    out.push(categories[b]!);
    sourceIndex.push(b);
  }
  return { categories: out, sourceIndex };
}

export function valuesOnFilled(values: readonly (number | null)[], sourceIndex: readonly (number | null)[], policy: MissingDataPolicy): (number | null)[] {
  return sourceIndex.map((i) => {
    const v = i === null ? null : (values[i] ?? null);
    return v === null && policy === "zero" ? 0 : v;
  });
}
