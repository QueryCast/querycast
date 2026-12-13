import type { CalendarSettings, Granularity, Report, WeekStart } from "../document/types";

/** Inclusive YYYY-MM-DD dates in UTC. Absent calendar settings use `DEFAULT_CALENDAR`. */
export type DatePresetId =
  | "yesterday"
  | "last7"
  | "last28"
  | "last30"
  | "last90"
  | "thisMonth"
  | "lastMonth"
  | "thisQuarter"
  | "lastQuarter"
  | "thisYear"
  | "lastYear"
  | "thisFiscalQuarter"
  | "lastFiscalQuarter"
  | "thisFiscalYear"
  | "lastFiscalYear"
  | "all";
export type DateBounds = { min: string; max: string };
export type DateRange = { from?: string; to?: string };
export type ClosedDateRange = Required<DateRange>;

export const DATE_PRESETS: { id: DatePresetId; label: string }[] = [
  { id: "yesterday", label: "Yesterday" },
  { id: "last7", label: "Last 7 days" },
  { id: "last28", label: "Last 28 days" },
  { id: "last30", label: "Last 30 days" },
  { id: "last90", label: "Last 90 days" },
  { id: "thisMonth", label: "This month" },
  { id: "lastMonth", label: "Last month" },
  { id: "thisQuarter", label: "This quarter" },
  { id: "lastQuarter", label: "Last quarter" },
  { id: "thisYear", label: "This year" },
  { id: "lastYear", label: "Last year" },
  { id: "thisFiscalQuarter", label: "This fiscal quarter" },
  { id: "lastFiscalQuarter", label: "Last fiscal quarter" },
  { id: "thisFiscalYear", label: "This fiscal year" },
  { id: "lastFiscalYear", label: "Last fiscal year" },
  { id: "all", label: "All time" },
];

export const FISCAL_PRESET_IDS: ReadonlySet<DatePresetId> = new Set<DatePresetId>([
  "thisFiscalQuarter",
  "lastFiscalQuarter",
  "thisFiscalYear",
  "lastFiscalYear",
]);

export const DEFAULT_CALENDAR: CalendarSettings = { fiscalYearStartMonth: 1, weekStart: "monday", timeZone: "UTC" };

export function resolveCalendar(report: Pick<Report, "calendar">): CalendarSettings {
  const c = report.calendar;
  return {
    fiscalYearStartMonth: c?.fiscalYearStartMonth ?? DEFAULT_CALENDAR.fiscalYearStartMonth,
    weekStart: c?.weekStart ?? DEFAULT_CALENDAR.weekStart,
    timeZone: c?.timeZone ?? DEFAULT_CALENDAR.timeZone,
  };
}

function fiscalStart(calendar: Partial<CalendarSettings> | undefined): number {
  return calendar?.fiscalYearStartMonth ?? DEFAULT_CALENDAR.fiscalYearStartMonth;
}

/** With a January fiscal year the fiscal presets would repeat the calendar ones, so they are left out. */
export function presetsFor(calendar: Partial<CalendarSettings> | undefined): { id: DatePresetId; label: string }[] {
  return fiscalStart(calendar) === 1 ? DATE_PRESETS.filter(({ id }) => !FISCAL_PRESET_IDS.has(id)) : DATE_PRESETS;
}

const DAY_MS = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;

export function toIsoDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = ISO_DATE.exec(value);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

export function isIsoDate(value: string): boolean {
  return toIsoDate(value) === value && Number.isFinite(parse(value)) && format(parse(value)) === value;
}

function parse(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`);
}

function format(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Every relative preset counts back from today, even when the data stops earlier. An unknown time zone falls back to
 * UTC. Callers pass it in so resolution stays testable.
 */
export function todayIso(now: Date = new Date(), timeZone = "UTC"): string {
  if (timeZone !== "UTC") {
    let fmt = dayFormatters.get(timeZone);
    if (!fmt) {
      try {
        fmt = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
      } catch {
        return now.toISOString().slice(0, 10);
      }
      dayFormatters.set(timeZone, fmt);
    }
    const parts = fmt.formatToParts(now);
    const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    return `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
  }
  return now.toISOString().slice(0, 10);
}

export function addDays(iso: string, days: number): string {
  return format(parse(iso) + days * DAY_MS);
}

/** `all` has no ends: callers clear the filter instead. */
export function presetRange(preset: DatePresetId, today: string, calendar?: Partial<CalendarSettings>): DateRange {
  const date = today;
  switch (preset) {
    case "yesterday": {
      const day = addDays(date, -1);
      return { from: day, to: day };
    }
    case "last7":
      return { from: addDays(date, -6), to: date };
    case "last28":
      return { from: addDays(date, -27), to: date };
    case "last30":
      return { from: addDays(date, -29), to: date };
    case "last90":
      return { from: addDays(date, -89), to: date };
    case "thisMonth":
      return { from: bucketStart(date, "month"), to: date };
    case "lastMonth":
      return wholeUnitBefore(date, "month");
    case "thisQuarter":
      return { from: bucketStart(date, "quarter"), to: date };
    case "lastQuarter":
      return wholeUnitBefore(date, "quarter");
    case "thisYear":
      return { from: bucketStart(date, "year"), to: date };
    case "lastYear":
      return wholeUnitBefore(date, "year");
    case "thisFiscalQuarter":
      return { from: bucketStart(date, "fiscalQuarter", calendar), to: date };
    case "lastFiscalQuarter":
      return wholeUnitBefore(date, "fiscalQuarter", calendar);
    case "thisFiscalYear":
      return { from: bucketStart(date, "fiscalYear", calendar), to: date };
    case "lastFiscalYear":
      return wholeUnitBefore(date, "fiscalYear", calendar);
    case "all":
      return {};
  }
}

function wholeUnitBefore(date: string, unit: PeriodUnit, calendar?: Partial<CalendarSettings>): ClosedDateRange {
  const to = addDays(bucketStart(date, unit, calendar), -1);
  return { from: bucketStart(to, unit, calendar), to };
}

/** Only presets from `presetsFor(calendar)` match. */
export function matchPreset(range: DateRange, today: string, calendar?: Partial<CalendarSettings>): DatePresetId | null {
  if (!range.from && !range.to) return "all";
  for (const p of presetsFor(calendar)) {
    if (p.id === "all") continue;
    const r = presetRange(p.id, today, calendar);
    if (sameRange(r, range)) return p.id;
  }
  return null;
}

export function sameRange(a: DateRange, b: DateRange): boolean {
  return a.from === b.from && a.to === b.to;
}

const MONTHS_PER_UNIT = { month: 1, quarter: 3, year: 12, fiscalPeriod: 1, fiscalQuarter: 3, fiscalYear: 12 } as const;
type PeriodUnit = keyof typeof MONTHS_PER_UNIT;
const PERIOD_UNITS: PeriodUnit[] = ["month", "quarter", "year"];
/** With a fiscal year that does not start in January, fiscal units come after the calendar unit of the same length. */
const FISCAL_PERIOD_UNITS: PeriodUnit[] = ["month", "quarter", "fiscalQuarter", "year", "fiscalYear"];

function monthStart(date: Date, months: number): Date {
  const start = new Date(date);
  start.setUTCMonth(date.getUTCMonth() + months, 1);
  return start;
}

function shiftMonths(iso: string, months: number): string {
  const date = new Date(parse(iso));
  const start = monthStart(date, months);
  const lastDay = new Date(+monthStart(start, 1) - DAY_MS).getUTCDate();
  start.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return format(+start);
}

/** A calendar shift: whole months (clamped to month end) or a plain day count. Negative moves back in time. */
export type PeriodOffset = { months: number } | { days: number };

export function shiftDate(iso: string, offset: PeriodOffset): string {
  return "months" in offset ? shiftMonths(iso, offset.months) : addDays(iso, offset.days);
}

/** For unlabelled ranges, prefer a whole unit, then the shortest matching to-date unit. */
function resolvePreviousPeriod(
  range: ClosedDateRange,
  unit?: PeriodUnit | "custom",
  calendar?: Partial<CalendarSettings>,
): { range: ClosedDateRange; offset: PeriodOffset } {
  const { from, to } = range;
  const start = new Date(parse(from));
  const units = unit === "custom" ? [] : unit ? [unit] : fiscalStart(calendar) === 1 ? PERIOD_UNITS : FISCAL_PERIOD_UNITS;
  let toDate: { range: ClosedDateRange; offset: PeriodOffset } | undefined;

  for (const candidate of units) {
    const months = MONTHS_PER_UNIT[candidate];
    if (bucketStart(from, candidate, calendar) !== from) continue;

    const end = format(+monthStart(start, months) - DAY_MS);
    const previousStart = format(+monthStart(start, -months));
    const offset = { months: -months };
    if (to === end) return { range: { from: previousStart, to: addDays(from, -1) }, offset };
    // A single day is a day, not a one-day month-to-date, unless the caller says which unit it is.
    if (to < end && !toDate && (unit || from !== to)) toDate = { range: { from: previousStart, to: shiftMonths(to, -months) }, offset };
  }

  const days = inclusiveDays(range);
  return toDate ?? { range: { from: addDays(from, -days), to: addDays(from, -1) }, offset: { days: -days } };
}

export function previousPeriod(range: ClosedDateRange, unit?: PeriodUnit | "custom", calendar?: Partial<CalendarSettings>): ClosedDateRange {
  return resolvePreviousPeriod(range, unit, calendar).range;
}

/** The shift that maps the previous period's dates onto the period, used to move other date clauses with it. */
export function previousPeriodOffset(range: ClosedDateRange, unit?: PeriodUnit | "custom", calendar?: Partial<CalendarSettings>): PeriodOffset {
  return resolvePreviousPeriod(range, unit, calendar).offset;
}

/** Clamps to the last day of the destination month. */
export function previousYear({ from, to }: ClosedDateRange): ClosedDateRange {
  return { from: shiftMonths(from, -12), to: shiftMonths(to, -12) };
}

export const PREVIOUS_YEAR_OFFSET: PeriodOffset = { months: -12 };

/**
 * The whole year before the one `from` falls in: a fiscal year when the calendar's fiscal year doesn't start in
 * January, else a calendar year. "This fiscal year" so far (1 Jul – 7 Dec 2026) compares with all of 1 Jul 2025 –
 * 30 Jun 2026. Dates in the period still line up with the same dates a year earlier (`PREVIOUS_YEAR_OFFSET`).
 */
export function previousFullYear({ from }: ClosedDateRange, calendar?: Partial<CalendarSettings>): ClosedDateRange {
  const yearStart = bucketStart(from, "fiscalYear", calendar);
  return { from: shiftMonths(yearStart, -12), to: addDays(yearStart, -1) };
}

const WEEK_START_DAY: Record<WeekStart, number> = { sunday: 0, monday: 1, saturday: 6 };

/** Weeks start on Monday by default, as in DuckDB. */
export function bucketStart(iso: string, granularity: Granularity, calendar?: Partial<CalendarSettings>): string {
  if (granularity === "day") return iso;

  const date = new Date(parse(iso));
  if (granularity === "week") {
    const startDay = WEEK_START_DAY[calendar?.weekStart ?? DEFAULT_CALENDAR.weekStart];
    return addDays(iso, -((date.getUTCDay() - startDay + 7) % 7));
  }

  const months = MONTHS_PER_UNIT[granularity];
  const firstMonth = granularity === "fiscalYear" || granularity === "fiscalQuarter" ? fiscalStart(calendar) - 1 : 0;
  return format(+monthStart(date, -((date.getUTCMonth() - firstMonth + 12) % months)));
}

/** The fiscal year a date falls in, named by the calendar year it ends in (start July: Jul 2025-Jun 2026 is 2026). */
export function fiscalYearOf(iso: string, startMonth: number): number {
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  return startMonth > 1 && month >= startMonth ? year + 1 : year;
}

export function fiscalQuarterOf(iso: string, startMonth: number): 1 | 2 | 3 | 4 {
  const month = Number(iso.slice(5, 7));
  return (Math.floor(((month - startMonth + 12) % 12) / 3) + 1) as 1 | 2 | 3 | 4;
}

/** The fiscal period (1-12) a date falls in: its month's position in the fiscal year (start July: July is 1). */
export function fiscalPeriodOf(iso: string, startMonth: number): number {
  const month = Number(iso.slice(5, 7));
  return ((month - startMonth + 12) % 12) + 1;
}

export function inclusiveDays({ from, to }: ClosedDateRange): number {
  return Math.round((parse(to) - parse(from)) / DAY_MS) + 1;
}

export type SparklineGranularity = "day" | "week" | "month";

export function sparklineGranularity(range: ClosedDateRange): SparklineGranularity {
  const days = inclusiveDays(range);
  if (days <= 31) return "day";
  if (days <= 180) return "week";
  return "month";
}

const MAX_LISTED_BUCKETS = 2000;

export function listBuckets(range: ClosedDateRange, granularity: SparklineGranularity, calendar?: Partial<CalendarSettings>): string[] {
  if (!isIsoDate(range.from) || !isIsoDate(range.to) || range.from > range.to) return [];
  const start = bucketStart(range.from, granularity, calendar);
  const end = bucketStart(range.to, granularity, calendar);
  const buckets: string[] = [];
  let current = start;
  while (current <= end && buckets.length < MAX_LISTED_BUCKETS) {
    buckets.push(current);
    current = granularity === "day"
      ? addDays(current, 1)
      : granularity === "week"
        ? addDays(current, 7)
        : shiftMonths(current, 1);
  }
  return buckets;
}
