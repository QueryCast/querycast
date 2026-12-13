import type { WeekStart } from "../../document/types";

const utc = (iso: string) => new Date(`${iso}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);

const WEEK_START_DAY: Record<WeekStart, number> = { sunday: 0, monday: 1, saturday: 6 };

export const monthOf = (date: string): string => date.slice(0, 7);

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return iso(d).slice(0, 7);
}

// Always six weeks so two months side by side line up and the popover doesn't change height when paging.
export function monthGrid(month: string, weekStart: WeekStart = "monday"): { date: string; inMonth: boolean }[] {
  const first = utc(`${month}-01`);
  const lead = (first.getUTCDay() - WEEK_START_DAY[weekStart] + 7) % 7;
  const start = new Date(first.getTime() - lead * 86_400_000);
  return Array.from({ length: 42 }, (_, i) => {
    const d = iso(new Date(start.getTime() + i * 86_400_000));
    return { date: d, inMonth: monthOf(d) === month };
  });
}

export function monthLabel(month: string, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(utc(`${month}-01`));
}

export function longDate(date: string, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(utc(date));
}

export function shortRange(from: string, to: string, refYear?: string, locale?: string): string {
  const withYear = from.slice(0, 4) !== to.slice(0, 4) || (refYear !== undefined && from.slice(0, 4) !== refYear);
  const fmt = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", ...(withYear && { year: "numeric" }), timeZone: "UTC" });
  return from === to ? fmt.format(utc(from)) : fmt.formatRange(utc(from), utc(to));
}

export const orderedRange = (a: string, b: string) => (a <= b ? { from: a, to: b } : { from: b, to: a });
