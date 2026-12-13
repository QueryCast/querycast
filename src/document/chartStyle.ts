import type { ComboSeries, WidgetStyle } from "./types";

export const MAX_REFERENCE_LINES = 5;
export const MAX_REFERENCE_LABEL = 80;
export const MAX_CHART_METRICS = 6;
export const MAX_COMBO_SERIES = MAX_CHART_METRICS;
export const DEFAULT_PERCENTILE = 90;

export type ResolvedComboSeries = Required<ComboSeries>;

export function comboSeriesOf(style: Pick<WidgetStyle, "comboSeries">, index: number): ResolvedComboSeries {
  const saved = style.comboSeries?.[index];
  const fallback: ResolvedComboSeries = index === 0 ? { type: "bar", axis: "left" } : { type: "line", axis: "right" };
  return { type: saved?.type ?? fallback.type, axis: saved?.axis ?? fallback.axis };
}

export function axisRangeIssue(min: number | undefined, max: number | undefined, logScale = false): string | null {
  if (min !== undefined && max !== undefined && min >= max) return "Max must be above min.";
  if (logScale && ((min !== undefined && min <= 0) || (max !== undefined && max <= 0))) return "On a log scale, min and max must be above 0.";
  return null;
}
