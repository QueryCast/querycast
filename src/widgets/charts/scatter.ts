import type { LineSeriesOption, ScatterSeriesOption } from "echarts/charts";
import type { ScalarValue } from "../../document/types";
import { formatAxisValue, formatDimensionValue, formatMetricValue, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { applyAxisRange, canUseLogScale, placeLegend, TREND_LINE_LABELS } from "./chartOptions";
import { gridLineColor, isDarkColor, resolvePalette, withAlpha } from "./color";
import type { ChartOption } from "./EChart";
import { measureTextWidth } from "./measure";
import type { ChartModel } from "./ModelRenderer";
import {
  baseTooltipStyle,
  DIMMED_OPACITY,
  escapeHtml,
  isValueSelected,
  plural,
  renderTooltipRow,
  resolveColumnIndex,
  resolveMetricLabels,
  shouldShowLegend,
  toNumericValue,
} from "./options";
import { addReferenceLines } from "./referenceLines";
import { isChartStacked } from "./stacking";
import { trendOverPoints } from "./trendLine";

export type ScatterPoint = {
  raw: ScalarValue;
  label: string;
  group?: ScalarValue;
  x: number;
  y: number;
  size: number | null;
};

export const MAX_SCATTER_GROUPS = 10;
const BUBBLE_MIN = 5;
const POINT_SIZE = 9;

/** Why the chart draws no point for these values: a missing coordinate, or a y a log scale can't place. */
export function scatterSkip(x: number | null, y: number | null, logScale: boolean): "dropped" | "hiddenByLog" | null {
  if (x === null || y === null) return "dropped";
  return logScale && y <= 0 ? "hiddenByLog" : null;
}

// A scatter never stacks (whatever an imported style says), so the log scale always applies.
export const scatterLogScale = (widget: ChartRendererProps["widget"]) => Boolean(widget.style.logScale) && canUseLogScale(isChartStacked(widget));

export function scatterPoints(props: Pick<ChartRendererProps, "widget" | "result" | "dimensionFields" | "calendar">, logScale = false): { points: ScatterPoint[]; dropped: number; hiddenByLog: number } {
  const { widget, result, dimensionFields, calendar } = props;
  const { query } = widget;
  const dims = query.dimensions.length;
  const col = (alias: string, fallback: number) => resolveColumnIndex(result.columns, alias, fallback);
  const d0 = col("d0", 0);
  const d1 = col("d1", 1);
  const [mx, my, ms] = [col("m0", dims), col("m1", dims + 1), col("m2", dims + 2)];
  const points: ScatterPoint[] = [];
  let dropped = 0;
  let hiddenByLog = 0;
  for (const row of result.rows) {
    const x = toNumericValue(row[mx]);
    const y = toNumericValue(row[my]);
    const skip = scatterSkip(x, y, logScale);
    if (skip !== null || x === null || y === null) {
      if (skip === "hiddenByLog") hiddenByLog++;
      else dropped++;
      continue;
    }
    const raw = (dims > 0 ? row[d0] : null) as ScalarValue;
    points.push({
      raw,
      label: formatDimensionValue(raw, dimensionFields[0] ?? null, query.dimensions[0]?.granularity, calendar?.fiscalYearStartMonth),
      ...(dims > 1 ? { group: row[d1] as ScalarValue } : {}),
      x,
      y,
      size: query.metrics.length > 2 ? toNumericValue(row[ms]) : null,
    });
  }
  return { points, dropped, hiddenByLog };
}

// The area is proportional to the value, so the diameter is `max · √(v / largest)`.
export function bubbleSizes(values: readonly (number | null)[], max: number, min = BUBBLE_MIN): number[] {
  const largest = Math.max(0, ...values.filter((v): v is number => v !== null && Number.isFinite(v)));
  return values.map((v) => (v === null || !(v > 0) || largest <= 0 ? min : Math.max(min, max * Math.sqrt(v / largest))));
}

type Group = { key: string; name: string; color: string; points: ScatterPoint[]; other: boolean };

export function buildScatterModel(props: ChartRendererProps): ChartModel {
  const { widget, metricFields, dimensionFields, theme, selectedValues, width, height } = props;
  const { query, style } = widget;
  if (query.dimensions.length === 0 || query.metrics.length < 2) return { option: {}, empty: true };
  const logScale = scatterLogScale(widget);
  const { points, dropped, hiddenByLog } = scatterPoints(props, logScale);
  const notes: string[] = [];
  if (dropped > 0) notes.push(`${plural(dropped, "point")} without an X and a Y value left out`);
  if (hiddenByLog > 0) notes.push(`${plural(hiddenByLog, "point")} with Y ≤ 0 hidden on a log scale`);
  if (points.length === 0) return { option: {}, empty: true, note: notes.join(" · ") || null };

  const labels = resolveMetricLabels(props);
  const formats = [0, 1, 2].map((i) => {
    const field = metricFields[i] ?? null;
    const format = resolveMetricFormat(query.metrics[i], field, style);
    return { axis: (v: number) => formatAxisValue(v, field, format), full: (v: unknown) => formatMetricValue(v, field, format) };
  });
  const palette = resolvePalette(theme, style.color);
  const gridColor = gridLineColor(theme);
  const dark = isDarkColor(theme.surface);
  const bubbles = query.metrics.length > 2;

  const groups: Group[] = [];
  const byKey = new Map<string, Group>();
  const d1Field = dimensionFields[1] ?? null;
  for (const p of points) {
    const key = p.group === undefined ? "" : JSON.stringify(p.group);
    let group = byKey.get(key);
    if (!group) {
      if (groups.length >= MAX_SCATTER_GROUPS) {
        group = byKey.get("\u0000others");
        if (!group) {
          group = { key: "\u0000others", name: "Others", color: withAlpha(theme.mutedText, 0.6), points: [], other: true };
          byKey.set(group.key, group);
        }
      } else {
        const name = p.group === undefined ? labels[1] ?? "Points" : formatDimensionValue(p.group, d1Field, query.dimensions[1]?.granularity, props.calendar?.fiscalYearStartMonth);
        group = { key, name, color: palette[groups.length % palette.length] ?? theme.accent, points: [], other: false };
        groups.push(group);
        byKey.set(key, group);
      }
    }
    group.points.push(p);
  }
  const others = byKey.get("\u0000others");
  if (others) groups.push(others);

  const maxBubble = Math.max(16, Math.min(48, Math.min(width, height) / 7));
  const sizes = new Map<ScatterPoint, number>();
  if (bubbles) bubbleSizes(points.map((p) => p.size), maxBubble).forEach((s, i) => sizes.set(points[i]!, s));
  const hasSelection = selectedValues.length > 0;
  const pointSize = points.length > 300 ? 6 : POINT_SIZE;
  const showLegend = groups.length > 1 && shouldShowLegend(style.showLegend, groups.length, width, height);
  // A trend over every point, fitted on the real X values (not with a colour dimension: one trend per group would crowd it).
  const trendSpec = style.trendLine && query.dimensions.length < 2 ? style.trendLine : null;
  const trend = trendSpec ? trendOverPoints(points.map((p) => [p.x, p.y]), trendSpec) : null;
  const trendLabel = trendSpec ? `${TREND_LINE_LABELS[trendSpec.kind]} trend` : "";

  const series: (ScatterSeriesOption | LineSeriesOption)[] = groups.map((g) => ({
    name: g.name,
    type: "scatter",
    cursor: props.onElementClick ? "pointer" : "default",
    emphasis: { focus: "none", scale: 1.2 },
    labelLayout: { hideOverlap: true },
    label: style.showLabels
      ? { show: true, position: "right", color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: 10, formatter: "{b}" }
      : { show: false },
    data: g.points.map((p) => {
      const selected = isValueSelected(p.raw, selectedValues);
      return {
        name: p.label,
        value: [p.x, p.y],
        symbolSize: bubbles ? sizes.get(p)! : pointSize,
        itemStyle: {
          color: g.color,
          opacity: hasSelection ? (selected ? 1 : DIMMED_OPACITY) : bubbles ? 0.72 : 0.85,
          borderColor: hasSelection && selected ? theme.text : bubbles ? withAlpha(theme.surface, dark ? 0.5 : 0.9) : undefined,
          borderWidth: hasSelection && selected ? 2 : bubbles ? 1 : 0,
        },
      };
    }),
  }));

  const axisFont = `400 11px ${theme.fontFamily}`;
  const axisTitle = { color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: 11, fontWeight: 500 as const };
  const valueAxis = (title: string, format: (v: number) => string, extra: Record<string, unknown>, log = false) => ({
    type: log ? ("log" as const) : ("value" as const),
    ...(log ? { logBase: 10 } : {}),
    scale: true,
    name: title,
    nameLocation: "middle" as const,
    nameTextStyle: axisTitle,
    axisLine: { show: true, lineStyle: { color: gridColor } },
    axisTick: { show: false },
    splitNumber: height < 220 ? 3 : 5,
    splitLine: { show: true, lineStyle: { color: gridColor, type: "solid" as const } },
    axisLabel: { color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: 11, hideOverlap: true, margin: 8, formatter: (v: number) => format(v) },
    ...extra,
  });
  const truncate = (text: string, px: number) => {
    if (measureTextWidth(text, axisFont, 11) <= px) return text;
    let out = text;
    while (out.length > 1 && measureTextWidth(`${out}…`, axisFont, 11) > px) out = out.slice(0, -1);
    return `${out}…`;
  };

  const option: ChartOption = {
    animationDuration: 300,
    animationDurationUpdate: 200,
    color: palette,
    textStyle: { fontFamily: theme.fontFamily, color: theme.text },
    grid: { top: showLegend ? 36 : 16, right: 20, bottom: 12, left: 12, outerBoundsMode: "same" },
    legend: showLegend
      ? {
          show: true,
          type: "scroll",
          top: 2,
          left: 8,
          itemWidth: 10,
          itemHeight: 10,
          itemGap: 14,
          icon: "circle",
          data: groups.map((g) => g.name),
          textStyle: { color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: 11 },
          pageTextStyle: { color: theme.mutedText },
          pageIconColor: theme.mutedText,
          pageIconInactiveColor: gridColor,
        }
      : { show: false },
    tooltip: {
      ...baseTooltipStyle(theme),
      trigger: "item",
      formatter: (params: unknown) => {
        const p = params as { seriesIndex?: number; dataIndex?: number; color?: string };
        const group = groups[p.seriesIndex ?? -1];
        const point = group?.points[p.dataIndex ?? -1];
        if (!group || !point) return "";
        const color = typeof p.color === "string" ? p.color : group.color;
        const header = point.group === undefined ? point.label : `${point.label} · ${group.name}`;
        const rows = [
          renderTooltipRow(color, labels[0] ?? "X", formats[0]!.full(point.x), theme),
          renderTooltipRow(color, labels[1] ?? "Y", formats[1]!.full(point.y), theme),
          ...(bubbles ? [renderTooltipRow(color, labels[2] ?? "Size", formats[2]!.full(point.size), theme)] : []),
        ].join("");
        // The trend's value at the point's X, in the muted style trend rows have on the other charts.
        // On a log Y axis the line breaks where the trend is 0 or less, so the tooltip leaves that value out too.
        const rawTrend = trend?.at(point.x) ?? null;
        const trendValue = rawTrend !== null && !(logScale && rawTrend <= 0) ? rawTrend : null;
        const trendRow = trendValue === null
          ? ""
          : `<div style="display:flex;justify-content:space-between;gap:16px;margin-top:3px;color:${escapeHtml(theme.mutedText)};">` +
            `<span>${escapeHtml(trendLabel)}</span>` +
            `<span style="font-variant-numeric:tabular-nums;">${escapeHtml(formats[1]!.full(trendValue))}</span></div>`;
        return `<div style="font-weight:600;margin-bottom:4px;color:${escapeHtml(theme.text)};">${escapeHtml(header)}</div>${rows}${trendRow}`;
      },
    },
    xAxis: valueAxis(truncate(labels[0] ?? "X", Math.max(40, width - 80)), formats[0]!.axis, {}),
    yAxis: valueAxis(truncate(labels[1] ?? "Y", Math.max(40, height - 60)), formats[1]!.axis, { nameRotate: 90 }, logScale),
    series,
  };

  placeLegend(option, style.legendPosition, groups.map((g) => g.name), theme, width);
  applyAxisRange(option, "yAxis", 0, { min: style.axisMin, max: style.axisMax }, logScale);
  applyAxisRange(option, "xAxis", 0, { min: style.axisMin2, max: style.axisMax2 });

  if (trend) {
    if (trend.ignored > 0) notes.push(`The exponential trend leaves out ${plural(trend.ignored, "value")} ≤ 0`);
    const color = groups[0]?.color ?? theme.accent;
    series.push({
      name: trendLabel,
      type: "line",
      silent: true,
      showSymbol: false,
      z: 4,
      lineStyle: { type: "dashed", width: 1.75, color: withAlpha(color, 0.85) },
      itemStyle: { color },
      emphasis: { disabled: true },
      // Its value shows in each point's tooltip instead.
      tooltip: { show: false },
      connectNulls: false,
      // On a log Y axis a sample at 0 or less is a break, so a fit dipping below the axis isn't joined straight across.
      data: trend.points.map(([x, y]): [number, number | null] => [x, logScale && y <= 0 ? null : y]),
    } satisfies LineSeriesOption);
  }

  addReferenceLines(option, style.referenceLines, theme, (mIdx) => {
    if (mIdx > 1) return null;
    const x = mIdx === 0;
    return {
      seriesIndex: 0,
      orientation: x ? "vertical" : "horizontal",
      axis: { key: x ? "xAxis" : "yAxis", index: 0 },
      values: points.map((p) => (x ? p.x : p.y)),
      format: (v) => formats[mIdx]!.full(v),
    };
  }, { logScale });

  return {
    option,
    note: notes.length > 0 ? notes.join(" · ") : null,
    hitTest: ({ seriesIndex, dataIndex }) => {
      const point = groups[seriesIndex]?.points[dataIndex];
      return point ? { category: point.raw } : null;
    },
  };
}
