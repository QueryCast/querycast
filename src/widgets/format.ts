import type { DimensionRef, Field, Granularity, MetricCalculation, MetricRef, NumberFormatSettings } from "../document/types";
import { isCoordinateSemantic, semanticNumberFormat, semanticOf } from "../document/fieldSemantics";
import { fiscalPeriodOf, fiscalQuarterOf, fiscalYearOf } from "../query/calendar";

function fieldNumberFormat(field: Field): NumberFormatSettings | null {
  if (field.numberFormat !== undefined) return field;
  return semanticNumberFormat(field) ?? (isCoordinate(field) ? {} : null);
}

export const isCount = (metric: Pick<MetricRef, "agg"> | undefined): boolean => metric?.agg === "count" || metric?.agg === "count_distinct";

// A count or distinct count is a number of rows or values, not an amount of the field, so it never takes the field's
// format.
export function metricUsesFieldFormat(metric: Pick<MetricRef, "agg"> | undefined, field: Field | null | undefined): boolean {
  return !!field && !isCount(metric) && fieldNumberFormat(field) !== null;
}

export const isPercentCalculation = (showAs: MetricCalculation | undefined) =>
  showAs === "percentOfTotal" || showAs === "percentChange";

export function resolveMetricFormat(
  metric: MetricRef | undefined,
  field: Field | null,
  fallback: NumberFormatSettings,
): NumberFormatSettings {
  if (metric?.numberFormat !== undefined) return metric;
  if (isPercentCalculation(metric?.showAs)) return { numberFormat: "percent" };
  // A coordinate (avg latitude) keeps its 4 decimals over the chart's format, which `formatValue` applies to `{}`.
  if (field && metricUsesFieldFormat(metric, field)) return fieldNumberFormat(field)!;
  // A count of a coordinate field is a plain count, not a coordinate.
  if (isCount(metric) && isCoordinate(field) && fallback.numberFormat === undefined) return { ...fallback, numberFormat: "auto" };
  return fallback;
}

const isCoordinate = (field: Field | null): boolean => isCoordinateSemantic(field ? semanticOf(field) : undefined);

const LOCALE_NUM = "en-US";
const LOCALE_DATE = "en-GB";

const numberFormatCache = new Map<string, Intl.NumberFormat>();
const dateFormatCache = new Map<string, Intl.DateTimeFormat>();

function getNumberFormatter(key: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  let fmt = numberFormatCache.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(LOCALE_NUM, options);
    numberFormatCache.set(key, fmt);
  }
  return fmt;
}

function getDateFormatter(key: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  let fmt = dateFormatCache.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(LOCALE_DATE, { ...options, timeZone: "UTC" });
    dateFormatCache.set(key, fmt);
  }
  return fmt;
}

function getCurrencyFormatter(
  currency: string,
  options: Omit<Intl.NumberFormatOptions, "style" | "currency">,
): Intl.NumberFormat {
  const code = (currency || "USD").trim().toUpperCase();
  const key = `cur:${code}:${JSON.stringify(options)}`;
  let fmt = numberFormatCache.get(key);
  if (!fmt) {
    try {
      fmt = new Intl.NumberFormat(LOCALE_NUM, { style: "currency", currency: code, ...options });
    } catch {
      fmt = new Intl.NumberFormat(LOCALE_NUM, { style: "currency", currency: "USD", ...options });
    }
    numberFormatCache.set(key, fmt);
  }
  return fmt;
}

type ParsedDate = {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number;
  minute: number;
  second: number;
  hasTime: boolean;
  utcDate: Date;
};

const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function parseIsoDate(value: unknown): ParsedDate | null {
  if (typeof value !== "string") return null;
  const m = ISO_DATE_RE.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const hour = m[4] !== undefined ? Number(m[4]) : 0;
  const minute = m[5] !== undefined ? Number(m[5]) : 0;
  const second = m[6] !== undefined ? Number(m[6]) : 0;
  const utcDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return null;
  }
  const hasTime = m[4] !== undefined && (hour !== 0 || minute !== 0 || second !== 0);
  return { year, month, day, hour, minute, second, hasTime, utcDate };
}

function formatDate(parsed: ParsedDate, granularity: Granularity | undefined, compact: boolean, fiscalYearStartMonth = 1): string {
  switch (granularity) {
    case "year":
      return String(parsed.year);
    case "fiscalYear":
    case "fiscalQuarter":
    case "fiscalPeriod": {
      const iso = parsed.utcDate.toISOString().slice(0, 10);
      const fy = fiscalYearOf(iso, fiscalYearStartMonth);
      const year = compact ? `FY${String(fy).slice(-2)}` : `FY${fy}`;
      if (granularity === "fiscalYear") return year;
      if (granularity === "fiscalPeriod") {
        const p = fiscalPeriodOf(iso, fiscalYearStartMonth);
        return compact ? `P${p} ${year}` : `${year} P${p}`;
      }
      const q = fiscalQuarterOf(iso, fiscalYearStartMonth);
      return compact ? `Q${q} ${year}` : `${year} Q${q}`;
    }
    case "quarter": {
      const q = Math.floor((parsed.month - 1) / 3) + 1;
      return compact ? `Q${q} '${String(parsed.year).slice(-2)}` : `Q${q} ${parsed.year}`;
    }
    case "month": {
      if (compact) {
        const mon = getDateFormatter("mon", { month: "short" }).format(parsed.utcDate);
        return `${mon} '${String(parsed.year).slice(-2)}`;
      }
      return getDateFormatter("mon-year", { month: "short", year: "numeric" }).format(parsed.utcDate);
    }
    case "week": {
      if (compact) {
        const dayMon = getDateFormatter("day-mon", { day: "numeric", month: "short" }).format(
          parsed.utcDate,
        );
        return `${dayMon} '${String(parsed.year).slice(-2)}`;
      }
      const full = getDateFormatter("day-mon-year", {
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(parsed.utcDate);
      return `Week of ${full}`;
    }
    case "day": {
      if (compact) {
        const dayMon = getDateFormatter("day-mon", { day: "numeric", month: "short" }).format(
          parsed.utcDate,
        );
        return `${dayMon} '${String(parsed.year).slice(-2)}`;
      }
      return getDateFormatter("day-mon-year", {
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(parsed.utcDate);
    }
    default: {
      if (compact) {
        const dayMon = getDateFormatter("day-mon", { day: "numeric", month: "short" }).format(
          parsed.utcDate,
        );
        return `${dayMon} '${String(parsed.year).slice(-2)}`;
      }
      const base = getDateFormatter("day-mon-year", {
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(parsed.utcDate);
      if (parsed.hasTime) {
        const hh = String(parsed.hour).padStart(2, "0");
        const mm = String(parsed.minute).padStart(2, "0");
        return `${base}, ${hh}:${mm}`;
      }
      return base;
    }
  }
}

/** Latitude or longitude: up to 4 decimals (about 10 m), no thousands grouping. */
function formatCoordinate(n: number): string {
  if (!Number.isFinite(n)) return Number.isNaN(n) ? "(null)" : String(n);
  return getNumberFormatter("coordinate", { maximumFractionDigits: 4, useGrouping: false }).format(n);
}

function formatNumber(n: number, style: NumberFormatSettings, compactAxis: boolean): string {
  if (Number.isNaN(n)) return "(null)";
  if (!Number.isFinite(n)) return String(n);

  const mode = style.numberFormat ?? "auto";
  const abs = Math.abs(n);

  switch (mode) {
    case "compact":
      return getNumberFormatter("compact", {
        notation: "compact",
        maximumFractionDigits: 1,
      }).format(n);

    case "integer":
      if (compactAxis && abs >= 1000) {
        return getNumberFormatter("compact", {
          notation: "compact",
          maximumFractionDigits: 1,
        }).format(n);
      }
      return getNumberFormatter("integer", { maximumFractionDigits: 0 }).format(n);

    case "decimal2":
      if (compactAxis && abs >= 1000) {
        return getNumberFormatter("compact", {
          notation: "compact",
          maximumFractionDigits: 1,
        }).format(n);
      }
      return getNumberFormatter("decimal2", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(n);

    case "percent":
      return getNumberFormatter("percent", {
        style: "percent",
        maximumFractionDigits: 1,
      }).format(n);

    case "currency": {
      const currency = style.currency ?? "USD";
      if (compactAxis && abs >= 1000) {
        return getCurrencyFormatter(currency, {
          notation: "compact",
          maximumFractionDigits: 1,
        }).format(n);
      }
      if (compactAxis && Number.isInteger(n)) {
        return getCurrencyFormatter(currency, {
          minimumFractionDigits: 0,
          maximumFractionDigits: 0,
        }).format(n);
      }
      return getCurrencyFormatter(currency, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(n);
    }

    case "auto":
    default: {
      if (compactAxis && abs >= 1000) {
        return getNumberFormatter("compact", {
          notation: "compact",
          maximumFractionDigits: 1,
        }).format(n);
      }
      if (Number.isInteger(n)) {
        return getNumberFormatter("auto-int", { maximumFractionDigits: 0 }).format(n);
      }
      if (abs > 0 && abs < 1) {
        return getNumberFormatter("auto-small", { maximumFractionDigits: 4 }).format(n);
      }
      return getNumberFormatter("auto-dec", { maximumFractionDigits: 2 }).format(n);
    }
  }
}

// Dates are parsed and formatted in UTC so naive ISO strings never shift by local timezone.
export function formatValue(
  value: unknown,
  field: Field | null,
  style: NumberFormatSettings,
  granularity?: Granularity,
  fiscalYearStartMonth?: number,
): string {
  if (value === null || value === undefined) return "(null)";

  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }

  if (field?.type === "boolean") {
    if (value === "true" || value === 1) return "Yes";
    if (value === "false" || value === 0) return "No";
  }

  if (field?.type === "date" || granularity !== undefined) {
    const parsed = parseIsoDate(value);
    if (parsed) return formatDate(parsed, granularity, false, fiscalYearStartMonth);
  }

  if (typeof value === "number") {
    if (style.numberFormat === undefined && isCoordinate(field)) return formatCoordinate(value);
    return formatNumber(value, style, false);
  }

  return String(value);
}

// A NULL or NaN metric (division by zero, an empty group) is blank rather than "(null)".
export function formatMetricValue(value: unknown, field: Field | null, style: NumberFormatSettings): string {
  if (value === null || value === undefined || (typeof value === "number" && Number.isNaN(value))) return "";
  return formatValue(value, field, style);
}

export function formatAxisValue(
  value: unknown,
  field: Field | null,
  style: NumberFormatSettings,
  granularity?: Granularity,
  fiscalYearStartMonth?: number,
): string {
  if (value === null || value === undefined) return "(null)";

  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }

  if (field?.type === "boolean") {
    if (value === "true" || value === 1) return "Yes";
    if (value === "false" || value === 0) return "No";
  }

  if (field?.type === "date" || granularity !== undefined) {
    const parsed = parseIsoDate(value);
    if (parsed) return formatDate(parsed, granularity, true, fiscalYearStartMonth);
  }

  if (typeof value === "number") {
    if (style.numberFormat === undefined && isCoordinate(field)) return formatCoordinate(value);
    return formatNumber(value, style, true);
  }

  return String(value);
}

// By the field's own format, never the chart's, which is for metrics.
export function formatDimensionValue(value: unknown, field: Field | null, granularity?: Granularity, fiscalYearStartMonth?: number): string {
  return formatValue(value, field, dimensionFormat(field), granularity, fiscalYearStartMonth);
}

export function formatDimensionAxisValue(value: unknown, field: Field | null, granularity?: Granularity, fiscalYearStartMonth?: number): string {
  return formatAxisValue(value, field, dimensionFormat(field), granularity, fiscalYearStartMonth);
}

const NO_FORMAT: NumberFormatSettings = {};
const dimensionFormat = (field: Field | null): NumberFormatSettings => (field ? fieldNumberFormat(field) : null) ?? NO_FORMAT;

export function truncateLabel(label: string, maxChars: number): string {
  if (maxChars <= 1) return label.slice(0, Math.max(0, maxChars));
  if (label.length <= maxChars) return label;
  return `${label.slice(0, maxChars - 1).trimEnd()}…`;
}

export function customLabel(ref: { label?: string }): string | undefined {
  return ref.label?.trim() || undefined;
}

export function dimensionLabel(d: DimensionRef | undefined, field: Field | null): string {
  return (d && customLabel(d)) ?? field?.name ?? d?.fieldId ?? "";
}

export function metricLabel(m: MetricRef, field: Field | null): string {
  return customLabel(m) ?? withCalculation(baseMetricLabel(m, field), m.showAs);
}

export function withCalculation(label: string, showAs: MetricCalculation | undefined): string {
  switch (showAs) {
    case "runningTotal": return `${label} (running total)`;
    case "percentOfTotal": return `${label} (% of total)`;
    case "difference": return `${label} (difference)`;
    case "percentChange": return `${label} (% change)`;
    case undefined: return label;
  }
}

function baseMetricLabel(m: MetricRef, field: Field | null): string {
  if (m.fieldId === "*") return "Record count";
  const base = field?.name ?? m.fieldId;
  switch (m.agg) {
    case undefined:
    case "sum":
      return base;
    case "avg":
      return `Avg ${base}`;
    case "min":
      return `Min ${base}`;
    case "max":
      return `Max ${base}`;
    case "count":
      return `Count ${base}`;
    case "count_distinct":
      return `Distinct ${base}`;
  }
}

export function formatRangeText(from: string, to: string, toExclusive?: boolean): string {
  if (from === to && !toExclusive) return from;
  return toExclusive ? `${from} to under ${to}` : `${from} – ${to}`;
}
