import { DEFAULT_PERCENTILE } from "../../document/chartStyle";
import { resolveColor } from "../../document/colors";
import type { ReferenceLine, ReferenceLineKind, Theme } from "../../document/types";
import type { ChartOption } from "./EChart";

export const REFERENCE_LINE_KIND_LABELS: Record<ReferenceLineKind, string> = {
  constant: "Constant",
  average: "Average",
  median: "Median",
  min: "Min",
  max: "Max",
  percentile: "Percentile",
};

const finite = (values: readonly (number | null | undefined)[]): number[] =>
  values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));

// Interpolated between the closest ranks, as Excel's PERCENTILE.INC.
export function percentile(values: readonly (number | null)[], p: number): number | null {
  const sorted = finite(values).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = (Math.min(100, Math.max(0, p)) / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (rank - lo);
}

export function referenceLineValue(line: ReferenceLine, values: readonly (number | null)[]): number | null {
  if (line.kind === "constant") return line.value ?? null;
  const nums = finite(values);
  if (nums.length === 0) return null;
  switch (line.kind) {
    case "average":
      return nums.reduce((s, v) => s + v, 0) / nums.length;
    case "median":
      return percentile(nums, 50);
    case "min":
      return Math.min(...nums);
    case "max":
      return Math.max(...nums);
    case "percentile":
      return percentile(nums, line.value ?? DEFAULT_PERCENTILE);
  }
}

function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
}

export function referenceLineName(line: ReferenceLine): string {
  const label = line.label?.trim();
  if (label) return label;
  if (line.kind === "constant") return "";
  if (line.kind === "percentile") return `${ordinal(line.value ?? DEFAULT_PERCENTILE)} percentile`;
  return REFERENCE_LINE_KIND_LABELS[line.kind];
}

export function referenceLineLabel(line: ReferenceLine, value: number, format: (v: number) => string): string {
  const name = referenceLineName(line);
  return name ? `${name} · ${format(value)}` : format(value);
}

export type ReferenceTarget = {
  seriesIndex: number;
  orientation: "horizontal" | "vertical";
  axis: { key: "xAxis" | "yAxis"; index: number };
  values: readonly (number | null)[];
  format: (value: number) => string;
  // On a 100% stacked chart a typed 50 means 50%, so 0.5 on the axis.
  constant?: (value: number) => number;
  // A vertical line's label sits past its top end. The line runs from the y axis' minimum ("start") to its maximum
  // ("end"), so on an inverted y axis (horizontal bars) the top is the start.
  invertedY?: boolean;
};

const AXIS_STEPS = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
// A little above `x`, so a line just above the data is not drawn on the plot's edge.
function roundUp(x: number): number {
  const target = x * 1.02;
  const scale = 10 ** Math.floor(Math.log10(target));
  // Compared in steps (scaled units), so the tolerance holds for tiny and huge values alike.
  return Number(((AXIS_STEPS.find((s) => s >= target / scale - 1e-9) ?? 10) * scale).toPrecision(12));
}
function roundDown(x: number): number {
  const target = x / 1.02;
  const scale = 10 ** Math.floor(Math.log10(target));
  const step = [...AXIS_STEPS].reverse().find((s) => s <= target / scale + 1e-9) ?? 1;
  return Number((step * scale).toPrecision(12));
}

type Axis = Record<string, unknown> & { type?: string; min?: unknown; max?: unknown; scale?: boolean };
type Series = Record<string, unknown> & { markLine?: { data?: unknown[] } & Record<string, unknown> };

function axisAt(option: Record<string, unknown>, key: "xAxis" | "yAxis", index: number): { get: () => Axis | undefined; set: (a: Axis) => void } {
  const raw = option[key];
  if (Array.isArray(raw)) {
    return {
      get: () => raw[index] as Axis | undefined,
      set: (a) => {
        const next = [...raw];
        next[index] = a;
        option[key] = next;
      },
    };
  }
  return { get: () => (index === 0 ? (raw as Axis | undefined) : undefined), set: (a) => void (option[key] = a) };
}

// An automatic value axis is stretched to a round number so a line outside the data (a target above every bar) stays
// in view; a fixed axis end is kept.
export function addReferenceLines(
  option: ChartOption,
  lines: readonly ReferenceLine[] | undefined,
  theme: Theme,
  target: (metric: number) => ReferenceTarget | null,
  opts: { logScale?: boolean } = {},
): void {
  if (!lines || lines.length === 0) return;
  const o = option as Record<string, unknown> & { series?: Series[] };
  const series = [...(o.series ?? [])];
  const reach = new Map<string, { key: "xAxis" | "yAxis"; index: number; lo: number; hi: number }>();
  for (const line of lines) {
    const t = target(line.metric ?? 0);
    if (!t || !series[t.seriesIndex]) continue;
    const raw = referenceLineValue(line, t.values);
    const value = raw !== null && line.kind === "constant" && t.constant ? t.constant(raw) : raw;
    // Only the axis the line sits on matters: a scatter's linear X axis keeps a break-even line at 0 when Y is logarithmic.
    const lineAxis = axisAt(o, t.axis.key, t.axis.index).get();
    const logAxis = lineAxis ? lineAxis.type === "log" : opts.logScale === true;
    if (value === null || !Number.isFinite(value) || (logAxis && value <= 0)) continue;
    const color = resolveColor(line.color ?? "mutedText", theme);
    const horizontal = t.orientation === "horizontal";
    const entry = {
      [horizontal ? "yAxis" : "xAxis"]: value,
      lineStyle: { color, width: 1.5, type: line.dashed ? "dashed" : "solid", opacity: 0.95 },
      label: {
        show: true,
        position: horizontal ? "insideEndTop" : t.invertedY ? "start" : "end",
        formatter: referenceLineLabel(line, value, t.format),
        color,
        fontFamily: theme.fontFamily,
        fontSize: 11,
        fontWeight: 600,
        ...(horizontal
          ? {
              // Inside the plot, a box in the card colour keeps the text clean where it crosses bars, points and grid
              // lines (a text halo alone left fragments of the data showing between the letters). Kept tight and close
              // to the line, so a line at the top of the plot still has its label inside the canvas.
              backgroundColor: theme.surface,
              padding: [1, 4],
              borderRadius: 3,
              distance: 2,
            }
          : {
              // A vertical line's label sits above the plot, over the bare card, so a halo is enough; a box there would
              // reach past the canvas top or over a top legend.
              textBorderColor: theme.surface,
              textBorderWidth: 3,
            }),
      },
    };
    const s = series[t.seriesIndex]!;
    series[t.seriesIndex] = {
      ...s,
      markLine: {
        silent: true,
        symbol: ["none", "none"],
        animation: false,
        emphasis: { disabled: true },
        ...(s.markLine ?? {}),
        data: [...(s.markLine?.data ?? []), entry],
      },
    };
    const axisId = `${t.axis.key}:${t.axis.index}`;
    const known = reach.get(axisId);
    reach.set(axisId, { ...t.axis, lo: Math.min(known?.lo ?? value, value), hi: Math.max(known?.hi ?? value, value) });
  }
  o.series = series;

  for (const { key, index, lo, hi } of reach.values()) {
    const at = axisAt(o, key, index);
    const axis = at.get();
    if (!axis || axis.type === "category") continue;
    const next: Axis = { ...axis };
    // An axis that doesn't start at zero by itself (`scale`, or log) must also be stretched towards zero or below.
    const scale = Boolean(axis.scale) || axis.type === "log";
    if (axis.max === undefined) {
      if (hi > 0) next.max = (ext: { max: number }) => (ext.max >= hi ? undefined : roundUp(hi));
      else if (scale) next.max = (ext: { max: number }) => (ext.max >= hi ? undefined : hi === 0 ? 0 : -roundDown(-hi));
    }
    if (axis.min === undefined) {
      if (lo < 0) next.min = (ext: { min: number }) => (ext.min <= lo ? undefined : -roundUp(-lo));
      else if (scale) next.min = (ext: { min: number }) => (ext.min <= lo ? undefined : lo === 0 ? 0 : roundDown(lo));
    }
    at.set(next);
  }
}
