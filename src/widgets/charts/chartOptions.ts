import { axisRangeIssue } from "../../document/chartStyle";
import type { LegendPosition, Theme, TrendLine } from "../../document/types";
import { escapeHtml } from "./options";
import { withAlpha } from "./color";
import type { ChartOption } from "./EChart";
import { measureTextWidth } from "./measure";
import { trendValues } from "./trendLine";

type Grid = { top?: number; right?: number; bottom?: number; left?: number };
type Option = Record<string, unknown> & { grid?: Grid; legend?: Record<string, unknown>; series?: unknown[] };

const LEGEND_BAND = 28;
const SIDE_LEGEND_MAX = 160;

const SIDE_LEGEND_GAP = 8;

function sideLegendWidth(names: readonly string[], theme: Theme, chartWidth: number): number {
  const font = `400 11px ${theme.fontFamily}`;
  const longest = names.reduce((max, n) => Math.max(max, measureTextWidth(n, font, 11)), 0);
  return Math.max(48, Math.ceil(Math.min(SIDE_LEGEND_MAX, chartWidth * 0.4, longest + 34)));
}

export function legendColumnWidth(position: LegendPosition | undefined, names: readonly string[], theme: Theme, chartWidth = Infinity): number {
  return position === "left" || position === "right" ? sideLegendWidth(names, theme, chartWidth) + SIDE_LEGEND_GAP : 0;
}

export function placeLegend(option: ChartOption, position: LegendPosition | undefined, names: readonly string[], theme: Theme, chartWidth = Infinity): void {
  const o = option as Option;
  if (!position || position === "top" || !o.legend || o.legend.show === false) return;
  const grid = { ...(o.grid ?? {}) };
  const legend = { ...o.legend };
  delete legend.top;
  delete legend.left;
  // The chart reserved the top band for its legend; give it back.
  grid.top = 16;
  if (position === "bottom") {
    legend.bottom = 2;
    legend.left = "center";
    grid.bottom = (grid.bottom ?? 12) + LEGEND_BAND;
  } else {
    const width = sideLegendWidth(names, theme, chartWidth);
    legend.orient = "vertical";
    legend.top = "middle";
    legend[position] = 4;
    legend.width = width;
    legend.textStyle = { ...((legend.textStyle as object | undefined) ?? {}), width: Math.max(16, width - 30), overflow: "truncate", ellipsis: "…" };
    grid[position] = (grid[position] ?? 12) + width + SIDE_LEGEND_GAP;
  }
  o.grid = grid;
  o.legend = legend;
}

// Stacked values are sums that must start at zero, which a log axis cannot show.
export const canUseLogScale = (stacked: boolean): boolean => !stacked;

// Values of 0 or less cannot be placed on a log axis: they are drawn as blanks and counted for a note. Run before
// `addTrendLines`.
export function applyLogScale(option: ChartOption, valueAxis: "xAxis" | "yAxis"): number {
  const o = option as Option;
  const axis = o[valueAxis] as Record<string, unknown> | Record<string, unknown>[] | undefined;
  if (!axis) return 0;
  const toLog = (a: Record<string, unknown>) => ({ ...a, type: "log", logBase: 10, min: undefined, scale: true });
  o[valueAxis] = Array.isArray(axis) ? axis.map(toLog) : toLog(axis);
  let hidden = 0;
  o.series = (o.series ?? []).map((s) => {
    const series = s as { data?: unknown[] };
    if (!Array.isArray(series.data)) return s;
    return {
      ...series,
      data: series.data.map((d) => {
        const item = d && typeof d === "object" ? (d as { value?: unknown }) : { value: d };
        if (typeof item.value === "number" && item.value <= 0) {
          hidden++;
          return d && typeof d === "object" ? { ...(d as object), value: null } : null;
        }
        return d;
      }),
    };
  });
  return hidden;
}

// Run after `applyLogScale`, which resets the axis minimum. A range the validator would reject (min ≥ max) is ignored
// whole, and on a log axis an end of 0 or less is ignored.
export function applyAxisRange(
  option: ChartOption,
  valueAxis: "xAxis" | "yAxis",
  index: number,
  range: { min?: number; max?: number },
  logScale = false,
): void {
  if (axisRangeIssue(range.min, range.max) !== null) return;
  const o = option as Option;
  const raw = o[valueAxis] as Record<string, unknown> | Record<string, unknown>[] | undefined;
  const axis = Array.isArray(raw) ? raw[index] : index === 0 ? raw : undefined;
  if (!axis) return;
  const next = { ...axis };
  if (range.min !== undefined && !(logScale && range.min <= 0)) next.min = range.min;
  if (range.max !== undefined && !(logScale && range.max <= 0)) next.max = range.max;
  if (Array.isArray(raw)) o[valueAxis] = raw.map((a, i) => (i === index ? next : a));
  else o[valueAxis] = next;
}

export const TREND_LINE_LABELS: Record<TrendLine["kind"], string> = {
  linear: "Linear",
  exponential: "Exponential",
  polynomial: "Polynomial",
  movingAverage: "Moving average",
};

/** `axisIndex`: the value axis the series is on (a combo chart's right axis is 1). */
export type TrendSource = { name: string; color: string; values: readonly (number | null)[]; format: (value: number) => string; axisIndex?: number };

// Each trend line takes its series' name, so the series' legend item hides and shows both (ECharts toggles every series
// of a name); `legend.data` lists each name once.
export function addTrendLines(
  option: ChartOption,
  sources: readonly TrendSource[],
  spec: TrendLine,
  theme: Theme,
  { logScale = false, header }: { logScale?: boolean; header: (dataIndex: number) => string },
): number {
  const o = option as Option;
  const own = o.series ?? [];
  const base = own.length;
  if (o.legend && o.legend.show !== false && o.legend.data === undefined) {
    const names = own.map((s) => (s as { name?: unknown }).name).filter((n): n is string => typeof n === "string");
    o.legend = { ...o.legend, data: [...new Set(names)] };
  }
  let ignored = 0;
  const label = TREND_LINE_LABELS[spec.kind].toLowerCase();
  const trends = sources.map((src, i) => {
    const trend = trendValues(src.values, spec);
    ignored += trend.ignored;
    return {
      id: `trend:${i}`,
      name: src.name,
      type: "line",
      silent: true,
      showSymbol: false,
      smooth: false,
      // Bars draw at z 2 and lines at z 3; a trend line under them would be hidden by every bar taller than it.
      z: 4,
      connectNulls: false,
      lineStyle: { type: "dashed", width: 1.75, color: withAlpha(src.color, 0.85) },
      itemStyle: { color: src.color },
      emphasis: { disabled: true },
      ...(src.axisIndex ? { yAxisIndex: src.axisIndex } : {}),
      data: trend.values.map((v) => (v === null || (logScale && v <= 0) ? null : v)),
    };
  });
  o.series = [...(o.series ?? []), ...trends];

  const tooltip = o.tooltip as { formatter?: (params: unknown) => string } | undefined;
  const formatter = tooltip?.formatter;
  if (tooltip && formatter) {
    o.tooltip = {
      ...tooltip,
      formatter: (params: unknown) => {
        const items = (Array.isArray(params) ? params : [params]) as { seriesIndex?: number; dataIndex?: number; value?: unknown }[];
        const own = items.filter((p) => (p.seriesIndex ?? 0) < base);
        const rows = items
          .filter((p) => (p.seriesIndex ?? 0) >= base && typeof p.value === "number")
          .map((p) => {
            const src = sources[(p.seriesIndex ?? 0) - base];
            if (!src) return "";
            return (
              `<div style="display:flex;justify-content:space-between;gap:16px;margin-top:3px;color:${escapeHtml(theme.mutedText)};">` +
              `<span>${escapeHtml(src.name)} · ${escapeHtml(label)} trend</span>` +
              `<span style="font-variant-numeric:tabular-nums;">${escapeHtml(src.format(p.value as number))}</span></div>`
            );
          })
          .join("");
        if (own.length > 0) return formatter(own) + rows;
        // Only trend rows (their series' values are blank here): the chart's formatter has no item to take the header from.
        const dataIndex = items[0]?.dataIndex;
        return rows && typeof dataIndex === "number" ? header(dataIndex) + rows : rows;
      },
    };
  }
  return ignored;
}
