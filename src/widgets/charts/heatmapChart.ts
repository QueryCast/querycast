import type { HeatmapSeriesOption } from "echarts/charts";
import type { QueryResult } from "../../query/result";
import type { ScalarValue, Theme } from "../../document/types";
import { HEATMAP_X_COUNT, HEATMAP_X_POS, HEATMAP_Y_COUNT, HEATMAP_Y_POS } from "../../query/heatmapQuery";
import { dimensionLabel, formatAxisValue, formatDimensionAxisValue, formatDimensionValue, formatMetricValue, resolveMetricFormat, truncateLabel } from "../format";
import type { ChartRendererProps } from "../types";
import { mixColor, readableTextOn } from "./color";
import type { ChartOption } from "./EChart";
import { measureTextWidth } from "./measure";
import type { ChartModel } from "./ModelRenderer";
import {
  baseTooltipStyle,
  DIMMED_OPACITY,
  escapeHtml,
  isValueSelected,
  renderTooltipRow,
  resolveColumnIndex,
  resolveMetricLabels,
  toNumericValue,
} from "./options";

export type HeatmapMatrix = {
  xValues: ScalarValue[];
  yValues: ScalarValue[];
  cells: [number, number, number][];
  // 0 and 0 with no cells.
  min: number;
  max: number;
  xCount: number | null;
  yCount: number | null;
};

function axisValues(result: QueryResult, valueCol: number, posCol: number): { values: ScalarValue[]; index: Map<ScalarValue, number> } {
  const pos = new Map<ScalarValue, number>();
  result.rows.forEach((row, i) => {
    const value = (row[valueCol] ?? null) as ScalarValue;
    if (pos.has(value)) return;
    const p = posCol >= 0 ? toNumericValue(row[posCol]) : null;
    pos.set(value, p ?? result.rows.length + i);
  });
  const values = [...pos.entries()].sort((a, b) => a[1] - b[1]).map(([value]) => value);
  return { values, index: new Map(values.map((value, i) => [value, i])) };
}

export function heatmapMatrix(result: QueryResult): HeatmapMatrix {
  const { columns } = result;
  const d0 = resolveColumnIndex(columns, "d0", 0);
  const d1 = resolveColumnIndex(columns, "d1", 1);
  const m0 = resolveColumnIndex(columns, "m0", 2);
  const x = axisValues(result, d0, columns.indexOf(HEATMAP_X_POS));
  const y = axisValues(result, d1, columns.indexOf(HEATMAP_Y_POS));
  const cells: [number, number, number][] = [];
  let min = Infinity;
  let max = -Infinity;
  for (const row of result.rows) {
    const value = toNumericValue(row[m0]);
    if (value === null) continue;
    cells.push([x.index.get((row[d0] ?? null) as ScalarValue)!, y.index.get((row[d1] ?? null) as ScalarValue)!, value]);
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const count = (name: string) => {
    const col = columns.indexOf(name);
    return col >= 0 && result.rows.length > 0 ? toNumericValue(result.rows[0]![col]) : null;
  };
  return {
    xValues: x.values,
    yValues: y.values,
    cells,
    min: cells.length ? min : 0,
    max: cells.length ? max : 0,
    xCount: count(HEATMAP_X_COUNT),
    yCount: count(HEATMAP_Y_COUNT),
  };
}

function colorAt(stops: string[], t: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 1));
  const span = stops.length - 1;
  const i = Math.min(span - 1, Math.floor(clamped * span));
  return mixColor(stops[i]!, stops[i + 1]!, clamped * span - i);
}

// A diverging scale is centred on 0 and stays diverging when every value has one sign, so all-positive data runs from
// the neutral to the positive colour rather than across the whole scale.
export function heatmapScale(theme: Theme, scale: "sequential" | "diverging" | undefined, min: number, max: number) {
  if (scale === "diverging") {
    const bound = Math.max(Math.abs(min), Math.abs(max)) || 1;
    return { kind: "diverging" as const, min: -bound, max: bound, colors: [theme.negative, mixColor(theme.surface, theme.text, 0.06), theme.positive] };
  }
  // One value everywhere is drawn in the accent, not the faint end.
  const low = min === max ? min - 1 : min;
  return { kind: "sequential" as const, min: low, max, colors: [mixColor(theme.surface, theme.accent, 0.12), theme.accent] };
}

const AXIS_FONT_SIZE = 11;
const LABEL_FONT_SIZE = 11;
const MAX_Y_LABEL_CHARS = 18;
const MAX_X_LABEL_CHARS = 14;
const VISUAL_MAP_HEIGHT = 28;

export function buildHeatmapModel(props: ChartRendererProps): ChartModel {
  const { widget, result, dimensionFields, metricFields, theme, selectedValues, width, height } = props;
  const { query, style } = widget;
  if (query.dimensions.length < 2 || query.metrics.length === 0) return { option: {}, empty: true };
  const matrix = heatmapMatrix(result);
  if (matrix.cells.length === 0) return { option: {}, empty: true };

  const { xValues, yValues, cells } = matrix;
  const fiscal = props.calendar?.fiscalYearStartMonth;
  const [xField = null, yField = null] = dimensionFields;
  const [xDim, yDim] = query.dimensions;
  const metricField = metricFields[0] ?? null;
  const metricFormat = resolveMetricFormat(query.metrics[0], metricField, style);
  const metricName = resolveMetricLabels(props)[0] ?? "Value";
  const scale = heatmapScale(theme, style.heatmapScale, matrix.min, matrix.max);
  const hasSelection = selectedValues.length > 0;
  const clickable = Boolean(props.onElementClick);

  const xFull = xValues.map((v) => formatDimensionValue(v, xField, xDim?.granularity, fiscal));
  const yFull = yValues.map((v) => formatDimensionValue(v, yField, yDim?.granularity, fiscal));
  const xAxisLabels = xValues.map((v) => formatDimensionAxisValue(v, xField, xDim?.granularity, fiscal));
  const yAxisLabels = yValues.map((v) => truncateLabel(formatDimensionAxisValue(v, yField, yDim?.granularity, fiscal), MAX_Y_LABEL_CHARS));

  // Size the plot area from the axis labels, so cell labels and x-label rotation can be decided here.
  const axisFont = `400 ${AXIS_FONT_SIZE}px ${theme.fontFamily}`;
  const measure = (text: string, font = axisFont, size = AXIS_FONT_SIZE) => measureTextWidth(text, font, size);
  const yLabelWidth = Math.max(0, ...yAxisLabels.map((l) => measure(l))) + 8;
  const showScale = style.showLegend === true && width >= 260 && height >= 180;
  const gridTop = 8;
  const gridRight = 12;
  const gridLeft = 4;
  const plotWidth = Math.max(1, width - gridLeft - gridRight - yLabelWidth);
  const cellWidth = plotWidth / xValues.length;
  const xLabelWidth = Math.max(0, ...xAxisLabels.map((l) => measure(l)));
  const rotate = xLabelWidth + 2 > cellWidth ? (cellWidth < 14 ? 90 : 45) : 0;
  const xLabels = rotate ? xAxisLabels.map((l) => truncateLabel(l, MAX_X_LABEL_CHARS)) : xAxisLabels;
  const xLabelHeight = rotate
    ? Math.min(MAX_X_LABEL_CHARS * AXIS_FONT_SIZE * 0.6, Math.max(0, ...xLabels.map((l) => measure(l)))) * (rotate === 90 ? 1 : 0.71) + 14
    : AXIS_FONT_SIZE + 12;
  const gridBottom = 4 + (showScale ? VISUAL_MAP_HEIGHT : 0);
  const plotHeight = Math.max(1, height - gridTop - gridBottom - xLabelHeight);
  const cellHeight = plotHeight / yValues.length;

  // Labels are all or nothing: at 11 px, else 10 px, when the widest one fits every cell; never a patchy mix.
  const labelTexts = style.showLabels ? cells.map(([, , value]) => formatAxisValue(value, metricField, metricFormat)) : [];
  const labelSize = !style.showLabels
    ? null
    : ([LABEL_FONT_SIZE, LABEL_FONT_SIZE - 1].find((size) => {
        const font = `500 ${size}px ${theme.fontFamily}`;
        return cellHeight >= size + 4 && labelTexts.every((text) => measure(text, font, size) + 8 <= cellWidth);
      }) ?? null);
  const showLabels = labelSize !== null;
  const span = scale.max - scale.min;

  const data = cells.map(([xi, yi, value], i) => {
    const selected = !hasSelection || isValueSelected(xValues[xi], selectedValues);
    const fill = colorAt(scale.colors, span > 0 ? (value - scale.min) / span : 1);
    return {
      value: [xi, yi, value],
      itemStyle: hasSelection ? { opacity: selected ? 1 : DIMMED_OPACITY } : undefined,
      label: showLabels
        ? { show: true, formatter: labelTexts[i], color: readableTextOn(fill, [theme.text, theme.surface]) }
        : { show: false },
    };
  });

  const category = (labels: string[]) => ({
    type: "category" as const,
    data: labels,
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { show: false },
    splitArea: { show: false },
  });
  const axisLabel = { color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: AXIS_FONT_SIZE };

  const series: HeatmapSeriesOption = {
    type: "heatmap",
    data,
    cursor: clickable ? "pointer" : "default",
    progressive: 0,
    itemStyle: {
      borderColor: theme.surface,
      borderWidth: Math.min(cellWidth, cellHeight) >= 12 ? 2 : Math.min(cellWidth, cellHeight) >= 5 ? 1 : 0,
      borderRadius: Math.min(cellWidth, cellHeight) >= 16 ? 3 : 0,
    },
    label: { show: showLabels, fontFamily: theme.fontFamily, fontSize: labelSize ?? LABEL_FONT_SIZE, fontWeight: 500 },
    emphasis: { itemStyle: { borderColor: theme.text, borderWidth: 1 } },
  };

  const option: ChartOption = {
    animation: false,
    textStyle: { fontFamily: theme.fontFamily, color: theme.text },
    grid: { top: gridTop, right: gridRight, bottom: gridBottom, left: gridLeft, outerBoundsMode: "same" },
    xAxis: {
      ...category(xLabels),
      position: "bottom",
      axisLabel: { ...axisLabel, interval: cellWidth < 8 ? "auto" : 0, rotate, hideOverlap: true, margin: 8 },
    },
    yAxis: {
      ...category(yAxisLabels),
      inverse: true,
      axisLabel: { ...axisLabel, interval: cellHeight < 10 ? "auto" : 0, hideOverlap: true, margin: 8 },
    },
    visualMap: {
      type: "continuous",
      show: showScale,
      calculable: false,
      dimension: 2,
      seriesIndex: 0,
      min: scale.min,
      max: scale.max,
      inRange: { color: scale.colors },
      orient: "horizontal",
      right: gridRight,
      bottom: 0,
      itemWidth: 10,
      itemHeight: 120,
      textGap: 6,
      text: [formatAxisValue(scale.max, metricField, metricFormat), formatAxisValue(scale.kind === "sequential" ? matrix.min : scale.min, metricField, metricFormat)],
      textStyle: { color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: 10 },
    },
    tooltip: {
      ...baseTooltipStyle(theme),
      trigger: "item",
      formatter: (params: unknown) => {
        const p = params as { value?: unknown; color?: unknown };
        const [xi, yi, value] = Array.isArray(p.value) ? (p.value as number[]) : [];
        if (xi === undefined || yi === undefined) return "";
        const header = `${xFull[xi] ?? ""} · ${yFull[yi] ?? ""}`;
        const color = typeof p.color === "string" ? p.color : theme.accent;
        return (
          `<div style="font-weight:600;margin-bottom:4px;color:${escapeHtml(theme.text)};">${escapeHtml(header)}</div>` +
          renderTooltipRow(color, metricName, formatMetricValue(value, metricField, metricFormat), theme)
        );
      },
    },
    series: [series],
  };

  const notes: string[] = [];
  // Each axis, a date axis included, keeps its top values by the metric (see heatmapQuery.ts).
  if (matrix.xCount !== null && matrix.xCount > xValues.length) notes.push(`Top ${xValues.length} of ${matrix.xCount} ${xField ? dimensionLabel(xDim, xField) : "X axis"} values`);
  if (matrix.yCount !== null && matrix.yCount > yValues.length) notes.push(`Top ${yValues.length} of ${matrix.yCount} ${yField ? dimensionLabel(yDim, yField) : "Y axis"} values`);

  return {
    option,
    note: notes.length ? notes.join(" · ") : null,
    hitTest: ({ dataIndex }) => {
      const cell = cells[dataIndex];
      if (!cell) return null;
      return { category: xValues[cell[0]] ?? null, second: yValues[cell[1]] ?? null };
    },
  };
}
