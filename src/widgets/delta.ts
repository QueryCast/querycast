import type { DeltaDisplay, Field, WidgetStyle } from "../document/types";
import { formatValue } from "./format";

export type Delta = {
  current: number;
  previous: number;
  absolute: number;
  /** A ratio (0.5 = +50%). Null when the previous value is zero. */
  percent: number | null;
};

export type DeltaTone = "positive" | "negative" | "neutral";

const NONE = "—";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Null when either side is missing: an empty previous period gives no change at all. */
export function computeDelta(current: unknown, previous: unknown): Delta | null {
  if (!isNumber(current) || !isNumber(previous)) return null;
  const absolute = current - previous;
  return { current, previous, absolute, percent: previous === 0 ? null : absolute / Math.abs(previous) };
}

export function deltaTone(delta: Delta | null, lowerIsBetter: boolean): DeltaTone {
  if (!delta || delta.absolute === 0) return "neutral";
  return delta.absolute > 0 !== lowerIsBetter ? "positive" : "negative";
}

const percentFormat = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero" });

function signed(value: number, field: Field | null, style: WidgetStyle): string {
  const text = formatValue(value, field, style);
  return value > 0 ? `+${text}` : text;
}

export type DeltaFormat = { display: DeltaDisplay; field: Field | null; style: WidgetStyle };

export function describeComparison(
  current: unknown,
  previous: unknown,
  { display, field, style }: DeltaFormat,
): { text: string; tooltip: string; delta: Delta | null } {
  const delta = computeDelta(current, previous);
  const absolute = delta ? signed(delta.absolute, field, style) : NONE;
  const percent = delta?.percent == null ? NONE : percentFormat.format(delta.percent);
  const text = !delta ? NONE : display === "percent" ? percent : display === "absolute" ? absolute : `${absolute} (${percent})`;
  const shown = (value: unknown) => (isNumber(value) ? formatValue(value, field, style) : "(none)");
  const tooltip = [
    `Current: ${shown(current)}`,
    `Previous: ${shown(previous)}`,
    `Change: ${absolute}`,
    `Change %: ${percent}`,
  ].join("\n");
  return { text, tooltip, delta };
}
