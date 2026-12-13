import { isDataWidget } from "../document/selectors";
import type { NamedPeriod, Report } from "../document/types";
import { isIsoDate, type ClosedDateRange, type DateRange } from "./calendar";

export const MAX_NAMED_PERIODS = 50;

export type NamedPeriodValidationResult =
  | { ok: true; value: Omit<NamedPeriod, "id"> }
  | { ok: false; error: string };

export function findNamedPeriod(
  periods: readonly NamedPeriod[] | undefined,
  periodId: string,
): NamedPeriod | undefined {
  return periods?.find((p) => p.id === periodId);
}

/** Never throws: a missing period or invalid bounds give `null`. */
export function resolveNamedPeriod(
  periods: readonly NamedPeriod[] | undefined,
  periodId: string,
): ClosedDateRange | null {
  const period = findNamedPeriod(periods, periodId);
  if (!period) return null;
  if (!isIsoDate(period.from) || !isIsoDate(period.to) || period.from > period.to) return null;
  return { from: period.from, to: period.to };
}

export function matchNamedPeriod(
  range: DateRange,
  periods: readonly NamedPeriod[] | undefined,
): NamedPeriod | null {
  if (!range.from || !range.to || !periods?.length) return null;
  return periods.find((p) => p.from === range.from && p.to === range.to) ?? null;
}

export function validateNamedPeriodInput(
  input: { name: string; from: string; to: string },
  existing: readonly NamedPeriod[],
  editingId: string | null,
): NamedPeriodValidationResult {
  const name = input.name.trim();
  if (!name) return { ok: false, error: "Enter a period name." };
  const nameKey = name.toLowerCase();
  if (existing.some((p) => p.id !== editingId && p.name.trim().toLowerCase() === nameKey)) {
    return { ok: false, error: `A period named “${name}” already exists.` };
  }
  if (editingId === null && existing.length >= MAX_NAMED_PERIODS) {
    return { ok: false, error: `At most ${MAX_NAMED_PERIODS} named periods are allowed.` };
  }
  const from = input.from.trim();
  const to = input.to.trim();
  if (!isIsoDate(from)) return { ok: false, error: "Enter a valid start date (YYYY-MM-DD)." };
  if (!isIsoDate(to)) return { ok: false, error: "Enter a valid end date (YYYY-MM-DD)." };
  if (from > to) return { ok: false, error: "Start date must be on or before end date." };
  return { ok: true, value: { name, from, to } };
}

export type NamedPeriodUsage = { charts: number; controls: number; total: number };

export function namedPeriodUsage(report: Pick<Report, "pages">, periodId: string): NamedPeriodUsage {
  let charts = 0;
  let controls = 0;
  for (const page of report.pages) {
    for (const w of page.widgets) {
      if (!isDataWidget(w)) continue;
      if (w.dateRange?.kind === "named" && w.dateRange.periodId === periodId) charts++;
      if (w.defaultDateRange?.kind === "named" && w.defaultDateRange.periodId === periodId) controls++;
    }
  }
  return { charts, controls, total: charts + controls };
}
