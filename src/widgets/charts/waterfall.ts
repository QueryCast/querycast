import type { BarSeriesOption } from "echarts/charts";
import type { ScalarValue } from "../../document/types";
import { formatAxisValue, formatDimensionAxisValue, formatDimensionValue, formatMetricValue, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { gridLineColor, isDarkColor, withAlpha } from "./color";
import type { ChartModel } from "./ModelRenderer";
import {
  baseTooltipStyle,
  computeBarCategoryAxisLayout,
  DIMMED_OPACITY,
  escapeHtml,
  isValueSelected,
  renderTooltipRow,
  resolveColumnIndex,
  resolveMetricLabels,
  toNumericValue,
} from "./options";
import { measureTextWidth } from "./measure";

export type WaterfallStep = {
  start: number;
  end: number;
  delta: number;
  kind: "increase" | "decrease" | "total";
};

export function waterfallSteps(values: readonly (number | null)[], options: { total?: boolean } = {}): WaterfallStep[] {
  const steps: WaterfallStep[] = [];
  let running = 0;
  for (const v of values) {
    const delta = v !== null && Number.isFinite(v) ? v : 0;
    steps.push({ start: running, end: running + delta, delta, kind: delta < 0 ? "decrease" : "increase" });
    running += delta;
  }
  if (options.total ?? true) steps.push({ start: 0, end: running, delta: running, kind: "total" });
  return steps;
}

// ECharts stacks positive and negative values separately, so a bar that crosses zero is drawn as `up` from 0 and `down`
// from 0, and a bar entirely on one side sits on an invisible base.
export function stackPieces(a: number, b: number): { base: number | null; up: number | null; down: number | null } {
  const low = Math.min(a, b);
  const high = Math.max(a, b);
  if (low >= 0) return { base: low === 0 ? null : low, up: high - low, down: null };
  if (high <= 0) return { base: high === 0 ? null : high, up: null, down: low - high };
  return { base: null, up: high, down: low };
}

const AXIS_FONT_SIZE = 11;
const STACK = "waterfall";
// Series order: the invisible base (0), then the parts above (1) and below (2) zero.
const UP_SERIES = 1;
const DOWN_SERIES = 2;

export function buildWaterfallModel(props: ChartRendererProps): ChartModel {
  const { widget, result, dimensionFields, metricFields, theme, selectedValues, width, height } = props;
  const { query, style } = widget;
  if (query.dimensions.length === 0 || result.rows.length === 0) return { option: {}, empty: true };

  const d0Col = resolveColumnIndex(result.columns, "d0", 0);
  const m0Col = resolveColumnIndex(result.columns, "m0", query.dimensions.length);
  const d0Field = dimensionFields[0] ?? null;
  const m0Field = metricFields[0] ?? null;
  const format = resolveMetricFormat(query.metrics[0], m0Field, style);
  const metricName = resolveMetricLabels(props)[0] ?? "Change";
  const fiscal = props.calendar?.fiscalYearStartMonth;
  const granularity = query.dimensions[0]?.granularity;

  const raws = result.rows.map((row) => row[d0Col] as ScalarValue);
  const values = result.rows.map((row) => toNumericValue(row[m0Col]));
  const steps = waterfallSteps(values, { total: style.waterfallTotal !== false });
  const fullLabels = [...raws.map((raw) => formatDimensionValue(raw, d0Field, granularity, fiscal)), "Total"];
  const axisLabels = [...raws.map((raw) => formatDimensionAxisValue(raw, d0Field, granularity, fiscal)), "Total"].slice(0, steps.length);

  const hasSelection = selectedValues.length > 0;
  const clickable = Boolean(props.onElementClick);
  const showLabels = Boolean(style.showLabels);
  const gridColor = gridLineColor(theme);
  const kindColor = { increase: theme.positive, decrease: theme.negative, total: theme.accent } as const;
  const signed = (n: number, plus = true) => {
    const text = formatAxisValue(Math.abs(n), m0Field, format);
    return n > 0 && plus ? `+${text}` : n < 0 ? `−${text}` : text;
  };

  const extent = steps.reduce((acc, s) => [Math.min(acc[0]!, s.start, s.end), Math.max(acc[1]!, s.start, s.end)], [0, 0]);
  const axisFont = `400 ${AXIS_FONT_SIZE}px ${theme.fontFamily}`;
  const yAxisLabelWidth = Math.max(
    24,
    Math.ceil(Math.max(...extent.map((v) => measureTextWidth(formatAxisValue(v, m0Field, format), axisFont, AXIS_FONT_SIZE)))) + 4,
  );
  const layout = computeBarCategoryAxisLayout({
    labels: axisLabels,
    width,
    height,
    horizontal: false,
    fontFamily: theme.fontFamily,
    fontSize: AXIS_FONT_SIZE,
    yAxisLabelWidth,
  });

  const pieces = steps.map((s) => stackPieces(s.start, s.end));
  const itemFor = (i: number) => {
    const step = steps[i]!;
    const selected = step.kind !== "total" && isValueSelected(raws[i], selectedValues);
    return {
      color: kindColor[step.kind],
      opacity: hasSelection && !selected ? DIMMED_OPACITY : 1,
      borderRadius: 2,
    };
  };
  // The value label sits on the piece at the bar's far end: the top for a rise, the bottom for a fall.
  const labelEnd = (i: number): "up" | "down" => {
    const step = steps[i]!;
    const { up, down } = pieces[i]!;
    if (up === null) return "down";
    if (down === null) return "up";
    return step.end >= step.start ? "up" : "down";
  };
  const labelText = (i: number) => {
    const step = steps[i]!;
    return step.kind === "total" ? signed(step.end, false) : signed(step.delta);
  };

  const visible = (part: "up" | "down"): BarSeriesOption => ({
    name: metricName,
    type: "bar",
    stack: STACK,
    barMaxWidth: 48,
    barCategoryGap: "24%",
    cursor: clickable ? "pointer" : "default",
    emphasis: { focus: "none" },
    labelLayout: showLabels ? { hideOverlap: true } : undefined,
    data: pieces.map((p, i) => {
      const value = p[part];
      // A missing value is no change: its flat bar gets no label.
      const showLabel = showLabels && value !== null && labelEnd(i) === part && (steps[i]!.kind === "total" || values[i] !== null);
      return {
        value,
        itemStyle: itemFor(i),
        label: showLabel
          ? {
              show: true,
              position: part === "up" ? ("top" as const) : ("bottom" as const),
              color: theme.mutedText,
              fontFamily: theme.fontFamily,
              fontSize: AXIS_FONT_SIZE,
              fontWeight: 500,
              formatter: () => labelText(i),
            }
          : { show: false },
      };
    }),
  });

  const series: BarSeriesOption[] = [
    {
      name: "base",
      type: "bar",
      stack: STACK,
      silent: true,
      itemStyle: { color: "transparent" },
      emphasis: { disabled: true },
      tooltip: { show: false },
      data: pieces.map((p) => p.base),
    },
    visible("up"),
    visible("down"),
  ];

  return {
    option: {
      animationDuration: 280,
      animationDurationUpdate: 200,
      textStyle: { fontFamily: theme.fontFamily, color: theme.text },
      grid: { top: showLabels ? 24 : 16, right: 16, bottom: layout.gridBottom, left: 12, outerBoundsMode: "same" },
      tooltip: {
        ...baseTooltipStyle(theme),
        trigger: "axis",
        axisPointer: { type: "shadow", shadowStyle: { color: withAlpha(theme.accent, isDarkColor(theme.surface) ? 0.1 : 0.06) } },
        formatter: (params: unknown) => {
          const first = (Array.isArray(params) ? params[0] : params) as { dataIndex?: number } | undefined;
          const i = first?.dataIndex ?? -1;
          const step = steps[i];
          if (!step) return "";
          const dot = kindColor[step.kind];
          const header = `<div style="font-weight:600;margin-bottom:4px;color:${escapeHtml(theme.text)};">${escapeHtml(fullLabels[i] ?? "")}</div>`;
          if (step.kind === "total") return header + renderTooltipRow(dot, "Total", formatMetricValue(step.end, m0Field, format), theme);
          const change = values[i] === null ? "No change" : step.delta > 0 ? `+${formatMetricValue(step.delta, m0Field, format)}` : formatMetricValue(step.delta, m0Field, format);
          return header + renderTooltipRow(dot, metricName, change, theme) + renderTooltipRow(withAlpha(theme.mutedText, 0.6), "Running total", formatMetricValue(step.end, m0Field, format), theme);
        },
      },
      xAxis: {
        type: "category",
        data: axisLabels,
        axisLine: { show: true, lineStyle: { color: gridColor } },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: {
          color: theme.mutedText,
          fontFamily: theme.fontFamily,
          fontSize: AXIS_FONT_SIZE,
          interval: layout.interval,
          rotate: layout.rotate,
          width: layout.overflow === "none" ? undefined : layout.labelWidth,
          overflow: layout.overflow,
          lineHeight: layout.lineHeight,
          hideOverlap: true,
          margin: 10,
          formatter: (value: string) => layout.formatLabel(String(value)),
        },
      },
      yAxis: {
        type: "value",
        axisLine: { show: false },
        axisTick: { show: false },
        splitNumber: height < 200 ? 3 : 4,
        splitLine: { show: true, lineStyle: { color: gridColor } },
        axisLabel: {
          color: theme.mutedText,
          fontFamily: theme.fontFamily,
          fontSize: AXIS_FONT_SIZE,
          hideOverlap: true,
          margin: 10,
          formatter: (v: number) => formatAxisValue(v, m0Field, format),
        },
      },
      series,
    },
    hitTest: ({ dataIndex, seriesIndex }) => {
      if (seriesIndex !== UP_SERIES && seriesIndex !== DOWN_SERIES) return null;
      if (!Number.isInteger(dataIndex) || dataIndex < 0 || dataIndex >= raws.length || steps[dataIndex]?.kind === "total") return null;
      return { category: raws[dataIndex]! };
    },
  };
}
