import type { BarSeriesOption, GaugeSeriesOption } from "echarts/charts";
import type { TitleComponentOption } from "echarts/components";
import { resolveColor } from "../../document/colors";
import type { GaugeBand, QuerySpec, Theme, WidgetStyle } from "../../document/types";
import { formatAxisValue, formatMetricValue, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { withAlpha } from "./color";
import { formatShare } from "./funnel";
import type { ChartOption } from "./EChart";
import type { ChartModel } from "./ModelRenderer";
import { baseTooltipStyle, renderTooltipRow, resolveColumnIndex, resolveMetricLabels, toNumericValue } from "./options";
import { measureTextWidth } from "./measure";
import { stackPieces } from "./waterfall";

const NICE_STEPS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

/** The smallest of 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8 (times a power of ten) that is at least `x` (> 0). */
export function niceCeil(x: number): number {
  const exp = Math.floor(Math.log10(x));
  const scale = 10 ** exp;
  const f = x / scale;
  const step = NICE_STEPS.find((n) => n >= f - 1e-9) ?? 10;
  return Number((step * scale).toPrecision(12));
}

// When `largest` is missing or not above `min`, the span is a round number at least |min| (or 1 for a min of 0), so the
// range is never empty.
export function niceGaugeMax(largest: number | null, min = 0): number {
  if (largest === null || !Number.isFinite(largest) || largest <= min) return min + niceCeil(Math.max(Math.abs(min), 1));
  return min + niceCeil(largest - min);
}

export function gaugeRange(
  style: Pick<WidgetStyle, "gaugeMin" | "gaugeMax">,
  value: number | null,
  target: number | null,
): { min: number; max: number } {
  const known = [value, target].filter((v): v is number => v !== null && Number.isFinite(v));
  const largest = known.length > 0 ? Math.max(...known) : null;
  const min = style.gaugeMin ?? 0;
  if (style.gaugeMax === undefined) return { min, max: niceGaugeMax(largest, min) };
  if (style.gaugeMax > min) return { min, max: style.gaugeMax };
  // A fixed max at or below the default min of 0: the range ends there and starts a round span below it.
  return { min: style.gaugeMax - niceCeil(Math.max(Math.abs(style.gaugeMax), 1)), max: style.gaugeMax };
}

export type GaugeRange = { from: number; to: number; color: string | null };

export function gaugeBandRanges(bands: readonly { to: number; color: string }[], min: number, max: number): GaugeRange[] {
  const ranges: GaugeRange[] = [];
  let from = min;
  for (const band of bands) {
    const to = Math.min(max, Math.max(min, band.to));
    if (to <= from) continue;
    ranges.push({ from, to, color: band.color });
    from = to;
  }
  if (from < max) ranges.push({ from, to: max, color: null });
  return ranges;
}

/** ECharts gauge `axisLine.lineStyle.color` stops: [fraction of the range where a colour ends, colour]. */
export function gaugeColorStops(ranges: readonly GaugeRange[], min: number, max: number, track: string): [number, string][] {
  const span = max - min;
  return ranges.map((r) => [span > 0 ? (r.to - min) / span : 1, r.color ?? track]);
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const resolveBands = (bands: GaugeBand[] | undefined, theme: Theme) => (bands ?? []).map((b) => ({ to: b.to, color: resolveColor(b.color, theme) }));

type GaugeData = {
  value: number;
  target: number | null;
  min: number;
  max: number;
  valueText: string;
  compactValueText: string;
  targetText: string | null;
  valueLabel: string;
  targetLabel: string;
  ranges: GaugeRange[];
  hasBands: boolean;
};

export function gaugeTargetSource(query: Pick<QuerySpec, "metrics">, style: Pick<WidgetStyle, "gaugeTarget">): "metric" | "fixed" | null {
  if (query.metrics.length > 1) return "metric";
  return style.gaugeTarget !== undefined ? "fixed" : null;
}

export function buildGaugeModel(props: ChartRendererProps): ChartModel {
  const { widget, result, metricFields, theme } = props;
  const { query, style } = widget;
  const row = result.rows[0];
  if (!row || query.metrics.length === 0) return { option: {}, empty: true };
  const value = toNumericValue(row[resolveColumnIndex(result.columns, "m0", 0)]);
  if (value === null) return { option: {}, empty: true };
  const targetSource = gaugeTargetSource(query, style);
  const target =
    targetSource === "metric" ? toNumericValue(row[resolveColumnIndex(result.columns, "m1", 1)]) : targetSource === "fixed" ? style.gaugeTarget! : null;

  const labels = resolveMetricLabels(props);
  const valueFormat = resolveMetricFormat(query.metrics[0], metricFields[0] ?? null, style);
  // A fixed target is in the value's units, so it takes the value's field and format.
  const targetField = (targetSource === "metric" ? metricFields[1] : metricFields[0]) ?? null;
  const targetFormat = targetSource === "metric" ? resolveMetricFormat(query.metrics[1], targetField, style) : valueFormat;
  const { min, max } = gaugeRange(style, value, target);
  const bands = resolveBands(style.gaugeBands, theme);
  const data: GaugeData = {
    value,
    target,
    min,
    max,
    valueText: formatMetricValue(value, metricFields[0] ?? null, valueFormat),
    compactValueText: formatAxisValue(value, metricFields[0] ?? null, valueFormat),
    targetText: target === null ? null : formatMetricValue(target, targetField, targetFormat),
    valueLabel: labels[0] ?? "Value",
    targetLabel: (targetSource === "metric" ? labels[1] : undefined) ?? "Target",
    ranges: gaugeBandRanges(bands, min, max),
    hasBands: bands.length > 0,
  };
  const axisText = (v: number) => formatAxisValue(v, metricFields[0] ?? null, valueFormat);
  return { option: style.gaugeDisplay === "bullet" ? bulletOption(props, data, axisText) : dialOption(props, data, axisText) };
}

function tooltipFor(theme: Theme, d: GaugeData, color: string) {
  return {
    ...baseTooltipStyle(theme),
    trigger: "item" as const,
    formatter: () =>
      renderTooltipRow(color, d.valueLabel, d.valueText, theme) +
      (d.targetText !== null ? renderTooltipRow(theme.text, d.targetLabel, d.targetText, theme) : "") +
      (d.target !== null && d.target !== 0 ? renderTooltipRow(withAlpha(theme.mutedText, 0.6), "% of target", formatShare(d.value / d.target), theme) : ""),
  };
}

const START_ANGLE = 210;
const END_ANGLE = -30;
/** The arc's ends sit sin(30°) of the radius below the centre. */
const END_DROP = 0.5;
const PAD = 8;
const AXIS_LABEL_FONT = 10;
const AXIS_LABEL_SPACE = 16;

export function gaugeValueColor(ranges: readonly GaugeRange[], value: number, accent: string): string {
  const range = ranges.find((r) => value <= r.to) ?? ranges[ranges.length - 1];
  return range?.color ?? accent;
}

export type DialLayout = {
  cx: number;
  cy: number;
  r: number;
  lineWidth: number;
  valueFont: number;
  valueText: string;
  showTarget: boolean;
  showAxisLabels: boolean;
};

export function computeDialLayout(params: {
  width: number;
  height: number;
  valueText: string;
  compactValueText: string;
  hasTarget: boolean;
  fontFamily: string;
}): DialLayout {
  const { width, height, fontFamily } = params;
  const innerW = Math.max(0, width - PAD * 2);
  const innerH = Math.max(0, height - PAD * 2);
  const showAxisLabels = width >= 150 && height >= 110;
  const showTarget = params.hasTarget && height >= 90 && width >= 110;
  const subSpace = showTarget ? 4 + 12 : 0;
  const labelSpace = showAxisLabels ? AXIS_LABEL_SPACE : 0;
  const radiusFor = (font: number) => Math.max(8, Math.min(innerW / 2, (innerH - labelSpace) / (1 + END_DROP), innerH - font / 2 - subSpace));
  const startFont = clamp(Math.round(Math.min(width, height) * 0.14), 12, 30);

  let valueFont = startFont;
  let r = radiusFor(valueFont);
  const lineWidth = clamp(Math.round(r * 0.13), 5, 16);
  const room = 2 * (r - lineWidth) * 0.86;
  const measure = (text: string, font: number) => measureTextWidth(text, `700 ${font}px ${fontFamily}`, font, { tabularNums: true });
  let valueText = params.valueText;
  while (valueFont > 11 && measure(valueText, valueFont) > room) valueFont--;
  if (measure(valueText, valueFont) > room) {
    valueText = params.compactValueText;
    valueFont = startFont;
    while (valueFont > 11 && measure(valueText, valueFont) > room) valueFont--;
  }
  r = Math.max(r, radiusFor(valueFont));
  const below = Math.max(r * END_DROP + labelSpace, valueFont / 2 + subSpace);
  const top = PAD + Math.max(0, (innerH - r - below) / 2);
  return { cx: width / 2, cy: top + r, r, lineWidth, valueFont, valueText, showTarget, showAxisLabels };
}

function dialOption({ theme, width, height }: ChartRendererProps, d: GaugeData, axisText: (v: number) => string): ChartOption {
  const layout = computeDialLayout({
    width,
    height,
    valueText: d.valueText,
    compactValueText: d.compactValueText,
    hasTarget: d.targetText !== null,
    fontFamily: theme.fontFamily,
  });
  const { cx, cy, lineWidth } = layout;
  const track = withAlpha(theme.mutedText, 0.18);
  const shown = clamp(d.value, d.min, d.max);
  const color = gaugeValueColor(d.ranges, shown, theme.accent);
  // Bands are a thin outer ring; the value is the thick progress arc inside it.
  const bandWidth = d.hasBands ? clamp(Math.round(layout.r * 0.05), 3, 6) : 0;
  const arcR = d.hasBands ? layout.r - bandWidth - 3 : layout.r;
  const arc = { type: "gauge" as const, center: [cx, cy], startAngle: START_ANGLE, endAngle: END_ANGLE, min: d.min, max: d.max };
  const bare = {
    splitLine: { show: false },
    axisTick: { show: false },
    axisLabel: { show: false },
    pointer: { show: false },
    anchor: { show: false },
    title: { show: false },
    detail: { show: false },
  };

  const series: GaugeSeriesOption[] = [
    {
      ...arc,
      ...bare,
      name: d.valueLabel,
      radius: arcR,
      axisLine: { lineStyle: { width: lineWidth, color: [[1, track]] } },
      progress: { show: true, width: lineWidth, itemStyle: { color } },
      data: [{ value: shown }],
    },
  ];
  if (d.hasBands) {
    series.push({
      ...arc,
      ...bare,
      radius: layout.r,
      silent: true,
      axisLine: { lineStyle: { width: bandWidth, color: gaugeColorStops(d.ranges, d.min, d.max, track) } },
      progress: { show: false },
      data: [{ value: shown }],
    });
  }
  if (d.target !== null) {
    // The target is a short tick across the arc (and band ring): a rect pointer pushed out from the centre.
    const inner = arcR - lineWidth - 3;
    series.push({
      ...arc,
      ...bare,
      radius: layout.r,
      silent: true,
      axisLine: { show: false },
      progress: { show: false },
      pointer: { show: true, icon: "rect", width: 3, length: layout.r + 3 - inner, offsetCenter: [0, -inner], itemStyle: { color: theme.text } },
      data: [{ value: clamp(d.target, d.min, d.max) }],
    });
  }

  const text = (content: string, left: number, top: number, style: Record<string, unknown>): TitleOption => ({
    text: content,
    left,
    top,
    padding: 0,
    textAlign: "center",
    textVerticalAlign: "top",
    textStyle: { fontFamily: theme.fontFamily, ...style },
  });
  const valueTop = cy - layout.valueFont / 2;
  const titles: TitleOption[] = [
    text(layout.valueText, cx, valueTop, { color: theme.text, fontSize: layout.valueFont, fontWeight: 700, lineHeight: layout.valueFont }),
  ];
  if (layout.showTarget && d.targetText !== null) {
    titles.push(text(`Target ${d.targetText}`, cx, valueTop + layout.valueFont + 4, { color: theme.mutedText, fontSize: 11, fontWeight: 400, lineHeight: 12 }));
  }
  if (layout.showAxisLabels) {
    const mid = layout.r - (d.hasBands ? 0 : lineWidth / 2);
    const dx = mid * Math.cos(Math.PI / 6);
    const labelTop = cy + layout.r * END_DROP + 2;
    const axisStyle = { color: theme.mutedText, fontSize: AXIS_LABEL_FONT, fontWeight: 400, lineHeight: 12 };
    titles.push(text(axisText(d.min), cx - dx, labelTop, axisStyle), text(axisText(d.max), cx + dx, labelTop, axisStyle));
  }

  return {
    animationDuration: 400,
    animationDurationUpdate: 250,
    textStyle: { fontFamily: theme.fontFamily, color: theme.text },
    tooltip: tooltipFor(theme, d, color),
    title: titles,
    series,
  };
}

type TitleOption = TitleComponentOption;

export function niceAxisInterval(min: number, max: number): number {
  const span = max - min;
  for (const n of [4, 5, 3, 6, 2]) {
    const step = span / n;
    if (step > 0 && Math.abs(niceCeil(step) - step) <= step * 1e-9) return step;
  }
  return span / 4;
}

const BULLET_MAX_BAR = 44;

function bulletOption({ theme, width, height }: ChartRendererProps, d: GaugeData, axisText: (v: number) => string): ChartOption {
  const showText = height >= 96 && width >= 120;
  const valueFont = clamp(Math.round(height * 0.14), 16, 26);
  const textHeight = showText ? valueFont + 6 + (d.targetText !== null ? 18 : 0) : 0;
  const axisHeight = 22;
  const available = Math.max(12, height - textHeight - axisHeight - 12);
  const barHeight = Math.min(BULLET_MAX_BAR, available);
  const top = textHeight + 8 + Math.max(0, (available - barHeight) / 2);
  const valueBar = Math.max(4, Math.round(barHeight * 0.36));
  const color = d.hasBands ? theme.text : theme.accent;
  const track = withAlpha(theme.mutedText, 0.15);

  // Each range is a floating bar in its own stack (base, part above zero, part below zero) so the range can start
  // anywhere, including below zero. `barGap: -100%` overlays the stacks on one row.
  const rangeSeries = (pieces: ReturnType<typeof stackPieces>, stack: string, fill: string, yAxisIndex: number, barWidth: number): BarSeriesOption[] =>
    (["base", "up", "down"] as const).map((part) => ({
      type: "bar",
      stack,
      yAxisIndex,
      barWidth,
      barGap: "-100%",
      silent: part === "base" || yAxisIndex === 0,
      itemStyle: { color: part === "base" ? "transparent" : fill },
      emphasis: { disabled: true },
      tooltip: { show: part !== "base" && yAxisIndex === 1 },
      data: [pieces[part]],
    }));

  const bandSeries = d.ranges.flatMap((range, i) =>
    rangeSeries(stackPieces(range.from, range.to), `band${i}`, range.color === null ? track : withAlpha(range.color, 0.4), 0, barHeight),
  );
  const valueSeries = rangeSeries(stackPieces(d.min, clamp(d.value, d.min, d.max)), "value", color, 1, valueBar);
  if (d.target !== null) {
    valueSeries[1] = {
      ...valueSeries[1]!,
      markLine: {
        silent: true,
        symbol: "none",
        label: { show: false },
        lineStyle: { color: theme.text, width: 3, type: "solid" },
        data: [{ xAxis: clamp(d.target, d.min, d.max) }],
      },
    };
  }

  const categoryAxis = (index: number) => ({ type: "category" as const, data: ["value"], show: false, gridIndex: 0, id: `y${index}` });

  return {
    animationDuration: 400,
    animationDurationUpdate: 250,
    textStyle: { fontFamily: theme.fontFamily, color: theme.text },
    title: showText
      ? {
          text: d.valueText,
          subtext: d.targetText !== null ? `Target ${d.targetText}` : "",
          left: 10,
          top: 2,
          padding: 0,
          itemGap: 4,
          textStyle: { color: theme.text, fontFamily: theme.fontFamily, fontSize: valueFont, fontWeight: 700, lineHeight: valueFont },
          subtextStyle: { color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: 12 },
        }
      : undefined,
    tooltip: tooltipFor(theme, d, color),
    grid: { left: 14, right: 18, top, height: barHeight, outerBoundsMode: "none" },
    xAxis: {
      type: "value" as const,
      min: d.min,
      max: d.max,
      interval: width < 260 ? d.max - d.min : niceAxisInterval(d.min, d.max),
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: { color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: 10, hideOverlap: true, formatter: (v: number) => axisText(v) },
    },
    yAxis: [categoryAxis(0), categoryAxis(1)],
    series: [...bandSeries, ...valueSeries],
  };
}
