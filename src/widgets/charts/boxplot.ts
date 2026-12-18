import type { BoxplotSeriesOption, ScatterSeriesOption } from "echarts/charts";
import type { ScalarValue } from "../../document/types";
import { BOXPLOT_KIND_COLUMN, MAX_BOXPLOT_OUTLIERS_PER_CATEGORY } from "../../query/boxplotQuery";
import { formatAxisValue, formatDimensionAxisValue, formatDimensionValue, formatMetricValue, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { gridLineColor, isDarkColor, resolvePalette, withAlpha } from "./color";
import type { ChartOption } from "./EChart";
import { measureTextWidth } from "./measure";
import type { ChartModel } from "./ModelRenderer";
import {
  baseTooltipStyle,
  computeBarCategoryAxisLayout,
  DIMMED_OPACITY,
  isValueSelected,
  renderTooltipHeader,
  renderTooltipRow,
  toNumericValue,
} from "./options";

const COUNT_FORMAT = { numberFormat: "integer" } as const;

export type BoxplotItem = {
  raw: ScalarValue;
  label: string;
  axisLabel: string;
  low: number;
  q1: number;
  median: number;
  q3: number;
  high: number;
  min: number;
  max: number;
  n: number;
  outlierCount: number;
};

export type BoxplotOutlier = {
  catIndex: number;
  raw: ScalarValue;
  label: string;
  value: number;
};

export function parseBoxplotRows(
  props: Pick<ChartRendererProps, "widget" | "result" | "dimensionFields" | "calendar">,
): { boxes: BoxplotItem[]; outliers: BoxplotOutlier[]; cappedOutliers: boolean } {
  const { widget, result, dimensionFields, calendar } = props;
  const kindCol = result.columns.indexOf(BOXPLOT_KIND_COLUMN);
  const d0Col = result.columns.indexOf("d0");
  const lowCol = result.columns.indexOf("low");
  const q1Col = result.columns.indexOf("q1");
  const medCol = result.columns.indexOf("median");
  const q3Col = result.columns.indexOf("q3");
  const highCol = result.columns.indexOf("high");
  const minCol = result.columns.indexOf("min");
  const maxCol = result.columns.indexOf("max");
  const nCol = result.columns.indexOf("n");
  const outlierCol = result.columns.indexOf("outlier");

  if (d0Col < 0 || q1Col < 0 || medCol < 0 || q3Col < 0) {
    return { boxes: [], outliers: [], cappedOutliers: false };
  }

  const d0Field = dimensionFields[0] ?? null;
  const d0Granularity = widget.query.dimensions[0]?.granularity;
  const fiscalStart = calendar?.fiscalYearStartMonth;
  const boxes: BoxplotItem[] = [];
  const outliers: BoxplotOutlier[] = [];
  const indexByKey = new Map<string, number>();

  for (const row of result.rows) {
    const kind = kindCol >= 0 ? row[kindCol] : "box";
    const raw = row[d0Col] as ScalarValue;
    const key = JSON.stringify(raw);
    if (kind === "outlier") {
      const catIndex = indexByKey.get(key);
      const val = outlierCol >= 0 ? toNumericValue(row[outlierCol]) : null;
      if (catIndex === undefined || val === null) continue;
      const box = boxes[catIndex]!;
      box.outlierCount++;
      outliers.push({ catIndex, raw, label: box.label, value: val });
      continue;
    }

    const q1 = toNumericValue(row[q1Col]);
    const median = toNumericValue(row[medCol]);
    const q3 = toNumericValue(row[q3Col]);
    if (q1 === null || median === null || q3 === null) continue;
    const min = minCol >= 0 ? (toNumericValue(row[minCol]) ?? q1) : q1;
    const max = maxCol >= 0 ? (toNumericValue(row[maxCol]) ?? q3) : q3;
    const low = lowCol >= 0 ? (toNumericValue(row[lowCol]) ?? min) : min;
    const high = highCol >= 0 ? (toNumericValue(row[highCol]) ?? max) : max;
    const n = nCol >= 0 ? Math.max(0, Math.round(toNumericValue(row[nCol]) ?? 0)) : 0;

    indexByKey.set(key, boxes.length);
    boxes.push({
      raw,
      label: formatDimensionValue(raw, d0Field, d0Granularity, fiscalStart),
      axisLabel: formatDimensionAxisValue(raw, d0Field, d0Granularity, fiscalStart),
      low,
      q1,
      median,
      q3,
      high,
      min,
      max,
      n,
      outlierCount: 0,
    });
  }

  const cappedOutliers = boxes.some((b) => b.outlierCount >= MAX_BOXPLOT_OUTLIERS_PER_CATEGORY);
  return { boxes, outliers, cappedOutliers };
}

export function buildBoxplotModel(props: ChartRendererProps): ChartModel {
  const { widget, dimensionFields, theme, selectedValues, width, height } = props;
  const { style } = widget;
  const { boxes, outliers, cappedOutliers } = parseBoxplotRows(props);
  if (boxes.length === 0) return { option: {}, empty: true };

  const horizontal = Boolean(style.horizontal);
  const d1Field = dimensionFields[1] ?? null;
  const valueFormat = resolveMetricFormat(undefined, d1Field, style);
  const fmtAxis = (v: number) => formatAxisValue(v, d1Field, valueFormat);
  const fmtFull = (v: number) => formatMetricValue(v, d1Field, valueFormat);

  const palette = resolvePalette(theme, style.color);
  const color = palette[0] ?? theme.accent;
  const darkSurface = isDarkColor(theme.surface);
  const gridColor = gridLineColor(theme);
  const hasSelection = selectedValues.length > 0;
  const clickable = Boolean(props.onElementClick);

  let minVal = Infinity;
  let maxVal = -Infinity;
  for (const b of boxes) {
    if (b.min < minVal) minVal = b.min;
    if (b.max > maxVal) maxVal = b.max;
  }
  const axisFont = `400 11px ${theme.fontFamily}`;
  const valueAxisLabelWidth = Math.max(
    28,
    measureTextWidth(fmtAxis(minVal), axisFont, 11),
    measureTextWidth(fmtAxis(maxVal), axisFont, 11),
  );
  const catLayout = computeBarCategoryAxisLayout({
    labels: boxes.map((b) => b.axisLabel),
    width,
    height,
    horizontal,
    fontFamily: theme.fontFamily,
    yAxisLabelWidth: valueAxisLabelWidth,
    showLegend: false,
  });

  const boxSeries: BoxplotSeriesOption = {
    name: d1Field?.name ?? "Distribution",
    type: "boxplot",
    cursor: clickable ? "pointer" : "default",
    boxWidth: [8, 44],
    emphasis: {
      focus: "none",
      itemStyle: { borderWidth: 2 },
    },
    data: boxes.map((b) => {
      const selected = isValueSelected(b.raw, selectedValues);
      const dimmed = hasSelection && !selected;
      return {
        value: [b.low, b.q1, b.median, b.q3, b.high],
        itemStyle: {
          color: withAlpha(color, dimmed ? 0.08 : darkSurface ? 0.28 : 0.22),
          borderColor: dimmed ? withAlpha(color, DIMMED_OPACITY) : color,
          borderWidth: selected ? 2.2 : 1.5,
        },
      };
    }),
  };

  const series: (BoxplotSeriesOption | ScatterSeriesOption)[] = [boxSeries];
  if (outliers.length > 0) {
    series.push({
      name: "Outliers",
      type: "scatter",
      cursor: clickable ? "pointer" : "default",
      symbolSize: 6,
      z: 3,
      emphasis: { focus: "none", scale: 1.3 },
      data: outliers.map((o) => {
        const selected = isValueSelected(o.raw, selectedValues);
        const dimmed = hasSelection && !selected;
        return {
          value: horizontal ? [o.value, o.catIndex] : [o.catIndex, o.value],
          itemStyle: {
            color: withAlpha(color, dimmed ? DIMMED_OPACITY * 0.6 : 0.65),
            borderColor: withAlpha(color, dimmed ? DIMMED_OPACITY : 0.95),
            borderWidth: 1,
          },
        };
      }),
    });
  }

  const categoryAxis = {
    type: "category" as const,
    data: boxes.map((b) => b.axisLabel),
    ...(horizontal && { inverse: true }),
    axisLine: { show: true, lineStyle: { color: gridColor } },
    axisTick: { show: false },
    axisLabel: {
      color: theme.mutedText,
      fontFamily: theme.fontFamily,
      fontSize: 11,
      margin: 10,
      interval: catLayout.interval,
      rotate: catLayout.rotate,
      width: catLayout.labelWidth,
      overflow: catLayout.overflow,
      ...(catLayout.lineHeight !== undefined && { lineHeight: catLayout.lineHeight }),
      formatter: catLayout.formatLabel,
    },
  };

  const valueAxis = {
    type: "value" as const,
    scale: true,
    axisLine: { show: false },
    axisTick: { show: false },
    splitNumber: (horizontal ? width : height) < 220 ? 3 : 5,
    splitLine: { show: true, lineStyle: { color: gridColor } },
    axisLabel: {
      color: theme.mutedText,
      fontFamily: theme.fontFamily,
      fontSize: 11,
      margin: 8,
      hideOverlap: true,
      formatter: (v: number) => fmtAxis(v),
    },
  };

  const option: ChartOption = {
    animationDuration: 300,
    animationDurationUpdate: 200,
    color: palette,
    textStyle: { fontFamily: theme.fontFamily, color: theme.text },
    grid: {
      top: 16,
      right: 16,
      bottom: catLayout.gridBottom,
      left: 12,
      outerBoundsMode: "same",
    },
    tooltip: {
      ...baseTooltipStyle(theme),
      trigger: "item",
      formatter: (params: unknown) => {
        const p = params as { seriesIndex?: number; dataIndex?: number };
        if (p.seriesIndex === 1) {
          const out = outliers[p.dataIndex ?? -1];
          if (!out) return "";
          return `${renderTooltipHeader(out.label, theme)}${renderTooltipRow(color, "Outlier", fmtFull(out.value), theme)}`;
        }
        const box = boxes[p.dataIndex ?? -1];
        if (!box) return "";
        const rows = [
          ...(box.max !== box.high ? [renderTooltipRow(color, "Max", fmtFull(box.max), theme)] : []),
          renderTooltipRow(color, box.max !== box.high ? "Upper whisker" : "Max", fmtFull(box.high), theme),
          renderTooltipRow(color, "Q3 (75%)", fmtFull(box.q3), theme),
          renderTooltipRow(color, "Median", fmtFull(box.median), theme),
          renderTooltipRow(color, "Q1 (25%)", fmtFull(box.q1), theme),
          renderTooltipRow(color, box.min !== box.low ? "Lower whisker" : "Min", fmtFull(box.low), theme),
          ...(box.min !== box.low ? [renderTooltipRow(color, "Min", fmtFull(box.min), theme)] : []),
          renderTooltipRow(theme.mutedText, "Count", formatMetricValue(box.n, null, COUNT_FORMAT), theme),
          ...(box.outlierCount > 0
            ? [
                renderTooltipRow(
                  theme.mutedText,
                  "Outlier values",
                  box.outlierCount >= MAX_BOXPLOT_OUTLIERS_PER_CATEGORY
                    ? `${MAX_BOXPLOT_OUTLIERS_PER_CATEGORY}+`
                    : formatMetricValue(box.outlierCount, null, COUNT_FORMAT),
                  theme,
                ),
              ]
            : []),
        ];
        return `${renderTooltipHeader(box.label, theme)}${rows.join("")}`;
      },
    },
    xAxis: horizontal ? valueAxis : categoryAxis,
    yAxis: horizontal ? categoryAxis : valueAxis,
    series,
  };

  return {
    option,
    note: cappedOutliers ? `Showing up to ${MAX_BOXPLOT_OUTLIERS_PER_CATEGORY} extreme outlier values per category` : null,
    hitTest: ({ seriesIndex, dataIndex }) => {
      if (seriesIndex === 1) {
        const out = outliers[dataIndex];
        return out ? { category: out.raw } : null;
      }
      const box = boxes[dataIndex];
      return box ? { category: box.raw } : null;
    },
  };
}
