import type { BarSeriesOption, LineSeriesOption } from "echarts/charts";
import { comboSeriesOf, type ResolvedComboSeries } from "../../document/chartStyle";
import type { MetricRef, WidgetStyle } from "../../document/types";
import { formatAxisValue, formatDimensionAxisValue, formatDimensionValue, formatMetricValue, resolveMetricFormat } from "../format";
import { seriesKey } from "./breakdown";
import { legendColumnWidth } from "./chartOptions";
import { gridLineColor, isDarkColor, resolvePalette, withAlpha } from "./color";
import type { ChartOption } from "./EChart";
import { measureTextWidth } from "./measure";
import { isChartStacked } from "./stacking";
import {
  applyChartOptions,
  baseTooltipStyle,
  cartesianData,
  cartesianModel,
  computeBarCategoryAxisLayout,
  DIMMED_OPACITY,
  escapeHtml,
  isValueSelected,
  renderTooltipRow,
  resolveColumnIndex,
  resolveMetricLabels,
  shouldShowLegend,
  toNumericValue,
  type BreakdownSeriesDef,
  type CartesianChartModel,
  type CartesianModelProps,
} from "./options";

export type ComboAxes = {
  series: ResolvedComboSeries[];
  left: { used: boolean; formatMetric: number | null };
  right: { used: boolean; formatMetric: number | null };
};

export function comboAxes(style: Pick<WidgetStyle, "comboSeries">, metrics: readonly MetricRef[]): ComboAxes {
  const series = metrics.map((_, i) => comboSeriesOf(style, i));
  const first = (axis: "left" | "right") => {
    const i = series.findIndex((s) => s.axis === axis);
    return i < 0 ? null : i;
  };
  const left = first("left");
  const right = first("right");
  return { series, left: { used: left !== null, formatMetric: left }, right: { used: right !== null, formatMetric: right } };
}

const AXIS_FONT_SIZE = 11;

export function buildComboModel(props: CartesianModelProps): CartesianChartModel {
  const { widget, result, dimensionFields, metricFields, theme, selectedValues, width, height } = props;
  const { style, query } = widget;
  const { rawCategories, remap } = cartesianData("combo", props);
  const dimCount = query.dimensions.length;
  const clickable = props.clickable && dimCount > 0;
  const d0Field = dimensionFields[0] ?? null;
  const d0Granularity = query.dimensions[0]?.granularity;
  const fiscal = props.calendar?.fiscalYearStartMonth;
  const labels = resolveMetricLabels(props);
  const palette = resolvePalette(theme, style.color);
  const gridColor = gridLineColor(theme);
  const hasSelection = selectedValues.length > 0;
  const selectedBorderColor = withAlpha(theme.text, isDarkColor(theme.surface) ? 0.85 : 0.72);
  const axes = comboAxes(style, query.metrics);
  const axisOf = (mIdx: number) => (axes.series[mIdx]?.axis === "right" ? 1 : 0);
  const formatOf = (mIdx: number | null) => {
    if (mIdx === null) return (v: number) => formatAxisValue(v, null, style);
    const field = metricFields[mIdx] ?? null;
    const format = resolveMetricFormat(query.metrics[mIdx], field, style);
    return (v: number) => formatAxisValue(v, field, format);
  };

  const currentDefs: BreakdownSeriesDef[] = query.metrics.map((_, mIdx) => {
    const mCol = resolveColumnIndex(result.columns, `m${mIdx}`, dimCount + mIdx);
    return {
      name: labels[mIdx] ?? `Metric ${mIdx + 1}`,
      color: palette[mIdx % palette.length] ?? theme.accent,
      mIdx,
      values: remap(result.rows.map((row) => toNumericValue(row[mCol])), mIdx),
      key: seriesKey(null, false),
    };
  });

  const fullCategoryLabels = rawCategories.map((raw) => formatDimensionValue(raw, d0Field, d0Granularity, fiscal));
  const axisCategoryLabels = rawCategories.map((raw) => formatDimensionAxisValue(raw, d0Field, d0Granularity, fiscal));
  const showLegend = shouldShowLegend(style.showLegend, currentDefs.length, width, height);
  const showLabels = Boolean(style.showLabels);

  // Value label widths on each side, so the category labels get the width that is left between the two axes.
  const axisFont = `400 ${AXIS_FONT_SIZE}px ${theme.fontFamily}`;
  const sideWidth = (side: "left" | "right") => {
    const info = axes[side];
    if (!info.used) return 0;
    const values = currentDefs.filter((d) => (axisOf(d.mIdx) === 1) === (side === "right")).flatMap((d) => d.values);
    const max = Math.max(0, ...values.filter((v): v is number => v !== null));
    const min = Math.min(0, ...values.filter((v): v is number => v !== null));
    const format = formatOf(info.formatMetric);
    return Math.ceil(Math.max(measureTextWidth(format(max), axisFont, AXIS_FONT_SIZE), measureTextWidth(format(min), axisFont, AXIS_FONT_SIZE))) + 4;
  };
  const leftWidth = sideWidth("left");
  const rightWidth = sideWidth("right");
  // A legend on the left or right takes its column from the plot (`placeLegend`), as on bar charts, so the labels get the
  // width left over; it gives back the top band a legend otherwise takes.
  const legendColumn = showLegend ? legendColumnWidth(style.legendPosition, currentDefs.map((d) => d.name), theme, width) : 0;
  const layout = computeBarCategoryAxisLayout({
    labels: axisCategoryLabels,
    width: width - legendColumn - (rightWidth > 0 ? rightWidth + 10 : 0),
    height,
    horizontal: false,
    fontFamily: theme.fontFamily,
    fontSize: AXIS_FONT_SIZE,
    yAxisLabelWidth: Math.max(24, leftWidth),
    showLegend: showLegend && legendColumn === 0,
  });

  const series: (BarSeriesOption | LineSeriesOption)[] = currentDefs.map((def) => {
    const kind = axes.series[def.mIdx]?.type ?? "bar";
    const mField = metricFields[def.mIdx] ?? null;
    const format = resolveMetricFormat(query.metrics[def.mIdx], mField, style);
    const label = showLabels
      ? {
          show: true,
          position: "top" as const,
          color: theme.mutedText,
          fontFamily: theme.fontFamily,
          fontSize: kind === "bar" ? 11 : 10,
          formatter: (params: { value?: unknown }) => {
            const num = toNumericValue(params.value);
            return num === null ? "" : formatAxisValue(num, mField, format);
          },
        }
      : { show: false };
    const yAxisIndex = axisOf(def.mIdx);
    if (kind === "bar") {
      return {
        name: def.name,
        type: "bar",
        yAxisIndex,
        barMaxWidth: 42,
        barCategoryGap: "28%",
        cursor: clickable ? "pointer" : "default",
        itemStyle: { color: def.color },
        emphasis: { focus: "none" },
        labelLayout: showLabels ? { hideOverlap: true } : undefined,
        label,
        data: rawCategories.map((raw, i) => {
          const selected = isValueSelected(raw, selectedValues);
          return {
            value: def.values[i] ?? null,
            itemStyle: {
              color: def.color,
              opacity: hasSelection && !selected ? DIMMED_OPACITY : 1,
              borderRadius: [4, 4, 0, 0] as [number, number, number, number],
              borderColor: hasSelection && selected ? selectedBorderColor : undefined,
              borderWidth: hasSelection && selected ? 1.5 : 0,
            },
          };
        }),
      } satisfies BarSeriesOption;
    }
    return {
      name: def.name,
      type: "line",
      yAxisIndex,
      // Lines draw over the bars they are compared with.
      z: 3,
      smooth: style.smooth ? 0.3 : false,
      connectNulls: style.missingData === "connect",
      symbol: "circle",
      symbolSize: 6,
      showSymbol: rawCategories.length <= 24 || hasSelection,
      cursor: clickable ? "pointer" : "default",
      lineStyle: { width: 2.25, color: def.color, opacity: hasSelection ? 0.4 : 1 },
      itemStyle: { color: def.color, borderColor: theme.surface, borderWidth: 1.5 },
      emphasis: { scale: 1.35 },
      label,
      data: rawCategories.map((raw, i) => {
        const selected = isValueSelected(raw, selectedValues);
        return {
          value: def.values[i] ?? null,
          symbolSize: hasSelection && selected ? 10 : 6,
          itemStyle: { color: def.color, opacity: hasSelection && !selected ? DIMMED_OPACITY : 1 },
        };
      }),
    } satisfies LineSeriesOption;
  });

  const valueAxis = (side: "left" | "right") => {
    const info = axes[side];
    const format = formatOf(info.formatMetric);
    // One set of grid lines: the left axis draws them, or the right one when it is alone.
    const gridLines = side === "left" ? info.used : !axes.left.used;
    return {
      type: "value" as const,
      position: side,
      show: info.used,
      axisLine: { show: false },
      axisTick: { show: false },
      splitNumber: height < 200 ? 3 : 4,
      splitLine: { show: gridLines, lineStyle: { color: gridColor, type: "solid" as const } },
      // The right axis lines its ticks up with the left one's grid lines, unless a range is fixed (aligned to an
      // arbitrary left range, its ticks would be odd numbers like 0.3333) or the axes are logarithmic.
      ...(side === "right" && axes.left.used && !style.logScale && [style.axisMin, style.axisMax, style.axisMin2, style.axisMax2].every((v) => v === undefined)
        ? { alignTicks: true }
        : {}),
      axisLabel: {
        color: theme.mutedText,
        fontFamily: theme.fontFamily,
        fontSize: AXIS_FONT_SIZE,
        hideOverlap: true,
        margin: 10,
        formatter: (v: number) => format(v),
      },
    };
  };

  const option: ChartOption = {
    animationDuration: 280,
    animationDurationUpdate: 200,
    color: palette,
    textStyle: { fontFamily: theme.fontFamily, color: theme.text },
    grid: { top: showLegend ? 36 : 16, right: axes.right.used ? 12 : 16, bottom: layout.gridBottom, left: 12, outerBoundsMode: "same" },
    legend: showLegend
      ? {
          show: true,
          type: "scroll",
          top: 2,
          left: 8,
          itemWidth: 14,
          itemHeight: 10,
          itemGap: 14,
          textStyle: { color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: 11 },
          pageTextStyle: { color: theme.mutedText },
          pageIconColor: theme.mutedText,
          pageIconInactiveColor: gridColor,
        }
      : { show: false },
    tooltip: {
      ...baseTooltipStyle(theme),
      trigger: "axis",
      axisPointer: { type: "shadow", shadowStyle: { color: withAlpha(theme.accent, isDarkColor(theme.surface) ? 0.1 : 0.06) } },
      formatter: (params: unknown) => {
        const items = (Array.isArray(params) ? params : [params]) as { dataIndex?: number; seriesIndex?: number; seriesName?: string; value?: unknown; color?: string }[];
        const rowIdx = typeof items[0]?.dataIndex === "number" ? items[0].dataIndex : -1;
        const header = rowIdx >= 0 ? (fullCategoryLabels[rowIdx] ?? "") : "";
        const rows = items
          .map((p) => {
            const def = currentDefs[p.seriesIndex ?? 0];
            if (!def) return "";
            const field = metricFields[def.mIdx] ?? null;
            const formatted = formatMetricValue(p.value, field, resolveMetricFormat(query.metrics[def.mIdx], field, style));
            return renderTooltipRow(typeof p.color === "string" ? p.color : def.color, p.seriesName ?? def.name, formatted, theme);
          })
          .join("");
        return `<div style="font-weight:600;margin-bottom:4px;color:${escapeHtml(theme.text)};">${escapeHtml(header)}</div>${rows}`;
      },
    },
    xAxis: {
      type: "category",
      data: axisCategoryLabels,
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
    yAxis: [valueAxis("left"), valueAxis("right")],
    series,
  };
  const note = applyChartOptions(option, props, {
    // Never stacked (whatever an imported style says), so the log scale applies.
    stacked: isChartStacked(props.widget),
    valueAxis: "yAxis",
    currentDefs,
    seriesNames: currentDefs.map((d) => d.name),
    breakdown: false,
    categoryLabels: fullCategoryLabels,
    rawCategories,
    axisOf,
    secondAxis: true,
  });
  return cartesianModel({ option, categoryAxis: "x", rawCategories, hasDimension: dimCount > 0, currentDefs, note });
}
