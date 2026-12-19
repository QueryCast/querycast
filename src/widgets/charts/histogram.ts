import type { BarSeriesOption } from "echarts/charts";
import type { DataWidget, NumericRange, ScalarValue } from "../../document/types";
import {
  HISTOGRAM_BIN_COLUMN,
  HISTOGRAM_COUNT_COLUMN,
  HISTOGRAM_END_COLUMN,
  HISTOGRAM_MAX_COLUMN,
  HISTOGRAM_WHOLE_COLUMN,
  HISTOGRAM_MIN_COLUMN,
  HISTOGRAM_NULLS_COLUMN,
  HISTOGRAM_ORIGIN_COLUMN,
  HISTOGRAM_START_COLUMN,
  HISTOGRAM_STEP_COLUMN,
  MAX_HISTOGRAM_BINS,
  MAX_HISTOGRAM_COMPUTED_BINS,
} from "../../query/histogramQuery";
import { PIE_OTHER_COLUMN } from "../../query/sql";
import { formatAxisValue, formatDimensionValue, formatMetricValue, formatRangeText, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { placeLegend } from "./chartOptions";
import { gridLineColor, isDarkColor, resolvePalette, withAlpha } from "./color";
import type { ChartOption } from "./EChart";
import { measureTextWidth } from "./measure";
import type { ChartModel } from "./ModelRenderer";
import {
  baseTooltipStyle,
  computeBarCategoryAxisLayout,
  DIMMED_OPACITY,
  escapeHtml,
  plural,
  renderTooltipHeader,
  renderTooltipRow,
  shouldShowLegend,
  toNumericValue,
} from "./options";

const COUNT_FORMAT = { numberFormat: "integer" } as const;

export type HistogramBin = {
  index: number;
  range: NumericRange;
  /** The bin's computed edges; `range` can differ from them at the ends of the data. */
  start: number;
  end: number;
  axisLabel: string;
  fullAxisLabel: string;
  fullLabel: string;
};

export type HistogramSeries = {
  key: string;
  name: string;
  other: boolean;
  breakdown?: ScalarValue;
  counts: number[];
};

function labelBound(v: number, step: number): number {
  if (!Number.isFinite(v)) return 0;
  if (Math.abs(v) < 1e-12) return 0;
  // Keep full precision when the bin step is fine relative to the value's magnitude (e.g. values near 1e15).
  if (step > 0 && step / Math.max(Math.abs(v), 1) < 1e-10) return v;
  return Number(v.toPrecision(12));
}

/**
 * The bounds a bin's label shows, and whether the bin holds both. On whole-number data a bin holds the integers from its
 * first whole value up to, not including, its end; the last bin also holds the maximum.
 */
export function binLabelBounds(bin: { start: number; end: number; step: number; whole: boolean; lastMax: number | null }) {
  const wholeFrom = Math.ceil(bin.start);
  const wholeTo = bin.lastMax !== null ? Math.floor(bin.lastMax) : Math.ceil(bin.end) - 1;
  if (bin.whole && wholeTo >= wholeFrom) return { from: wholeFrom, to: wholeTo, holdsBoth: true };
  return { from: labelBound(bin.start, bin.step), to: labelBound(bin.end, bin.step), holdsBoth: bin.lastMax !== null };
}

// Auto and count bins move when other filters change while the cross-filter keeps its edges, so only a bin with exactly
// those edges counts as selected.
function sameRange(a: NumericRange, b: NumericRange | null | undefined): boolean {
  return !!b && a.from === b.from && a.to === b.to && Boolean(a.toExclusive) === Boolean(b.toExclusive);
}

export type HistogramBars =
  | { empty: true; note: string | null }
  | { empty: false; bins: HistogramBin[]; series: HistogramSeries[]; breakdown: boolean; totalBins: number; nullCount: number };

export type HistogramBarsInput = Pick<ChartRendererProps, "result" | "dimensionFields" | "calendar"> & { widget: Pick<DataWidget, "query" | "style"> };

/** The bins and series a histogram draws: the chart, its View data table and its CSV download all read them. */
export function histogramBars(props: HistogramBarsInput): HistogramBars {
  const { widget, result, dimensionFields } = props;
  const { query, style } = widget;
  const binCol = result.columns.indexOf(HISTOGRAM_BIN_COLUMN);
  const startCol = result.columns.indexOf(HISTOGRAM_START_COLUMN);
  const endCol = result.columns.indexOf(HISTOGRAM_END_COLUMN);
  const m0Col = result.columns.indexOf("m0");
  const stepCol = result.columns.indexOf(HISTOGRAM_STEP_COLUMN);
  const originCol = result.columns.indexOf(HISTOGRAM_ORIGIN_COLUMN);
  const countCol = result.columns.indexOf(HISTOGRAM_COUNT_COLUMN);
  const nullsCol = result.columns.indexOf(HISTOGRAM_NULLS_COLUMN);
  const minCol = result.columns.indexOf(HISTOGRAM_MIN_COLUMN);
  const maxCol = result.columns.indexOf(HISTOGRAM_MAX_COLUMN);
  const wholeCol = result.columns.indexOf(HISTOGRAM_WHOLE_COLUMN);
  const d1Col = result.columns.indexOf("d1");
  const otherCol = result.columns.indexOf(PIE_OTHER_COLUMN);

  if (result.rows.length === 0 || binCol < 0 || m0Col < 0) return { empty: true, note: null };

  const first = result.rows[0]!;
  const binStep = stepCol >= 0 ? (toNumericValue(first[stepCol]) ?? 0) : 0;
  const binOrigin =
    originCol >= 0
      ? (toNumericValue(first[originCol]) ?? 0)
      : startCol >= 0
        ? (toNumericValue(first[startCol]) ?? 0)
        : 0;
  const rawTotalBins =
    countCol >= 0 ? (toNumericValue(first[countCol]) ?? result.rows.length) : result.rows.length;
  const totalBins = Math.max(0, Math.round(rawTotalBins));
  const nullCount = nullsCol >= 0 ? Math.max(0, Math.round(toNumericValue(first[nullsCol]) ?? 0)) : 0;
  const binMin = minCol >= 0 ? toNumericValue(first[minCol]) : null;
  const binMax = maxCol >= 0 ? toNumericValue(first[maxCol]) : null;
  const whole = wholeCol >= 0 && toNumericValue(first[wholeCol]) === 1;

  if (totalBins > MAX_HISTOGRAM_COMPUTED_BINS) {
    return {
      empty: true,
      note: `Bin width makes over ${MAX_HISTOGRAM_COMPUTED_BINS.toLocaleString()} bins. Increase bin width or switch to Auto.`,
    };
  }
  const hasDataRows = result.rows.some((r) => toNumericValue(r[binCol]) !== null);
  if (totalBins === 0 || !hasDataRows) {
    return {
      empty: true,
      note: nullCount > 0 ? `All ${plural(nullCount, "value")} are blank` : null,
    };
  }

  const shownBins = Math.min(totalBins, MAX_HISTOGRAM_BINS);

  const d0Field = dimensionFields[0] ?? null;
  const d1Field = dimensionFields[1] ?? null;
  const valueFormat = resolveMetricFormat(undefined, d0Field, style);
  const fmtAxis = (v: number) => formatAxisValue(v, d0Field, valueFormat);
  const fmtFull = (v: number) => formatMetricValue(v, d0Field, valueFormat);

  const sqlEdges = new Map<number, { start: number; end: number }>();
  if (startCol >= 0 && endCol >= 0) {
    for (const row of result.rows) {
      const idx = toNumericValue(row[binCol]);
      if (idx === null) continue;
      const start = toNumericValue(row[startCol]);
      const end = toNumericValue(row[endCol]);
      if (start !== null && end !== null) sqlEdges.set(Math.round(idx), { start, end });
    }
  }

  let compactEndsCollide = false;
  const bins: HistogramBin[] = Array.from({ length: shownBins }, (_, i) => {
    const edge = sqlEdges.get(i);
    const rawStart = edge ? edge.start : binStep > 0 ? binOrigin + i * binStep : binOrigin;
    const rawEnd = edge ? edge.end : binStep > 0 ? binOrigin + (i + 1) * binStep : binOrigin;
    const isLast = i === totalBins - 1;
    const from = i === 0 && binMin !== null ? Math.min(rawStart, binMin) : rawStart;
    // The last bin is inclusive; on whole-number data it ends at the maximum so it filters to what its label shows.
    const to = isLast && binMax !== null ? (whole ? binMax : Math.max(rawEnd, binMax)) : rawEnd;
    const toExclusive = binStep > 0 && !isLast && from !== to;
    const range: NumericRange = { from, to, ...(toExclusive && { toExclusive: true }) };
    const { from: dispFrom, to: dispTo, holdsBoth } = binLabelBounds({ start: rawStart, end: rawEnd, step: binStep, whole, lastMax: isLast ? binMax : null });
    const single = dispFrom === dispTo;
    const axisFrom = fmtAxis(dispFrom);
    const axisTo = fmtAxis(dispTo);
    const fullFrom = fmtFull(dispFrom);
    const fullTo = fmtFull(dispTo);
    if (!single && axisFrom === axisTo) compactEndsCollide = true;
    return {
      index: i,
      range,
      start: rawStart,
      end: rawEnd,
      axisLabel: single ? axisFrom : `${axisFrom}–${axisTo}`,
      fullAxisLabel: single ? fullFrom : `${fullFrom}–${fullTo}`,
      fullLabel: single ? fullFrom : formatRangeText(fullFrom, fullTo, toExclusive && !holdsBoth),
    };
  });
  // Compact axis values can round neighbouring bins (or both ends of one bin) to the same text, as near 1e15.
  if (compactEndsCollide || new Set(bins.map((b) => b.axisLabel)).size < bins.length) for (const b of bins) b.axisLabel = b.fullAxisLabel;

  const hasBreakdownDim = d1Col >= 0;
  const groups: HistogramSeries[] = [];

  if (!hasBreakdownDim) {
    const counts = new Array<number>(shownBins).fill(0);
    for (const row of result.rows) {
      const idx = Math.round(toNumericValue(row[binCol]) ?? -1);
      const n = toNumericValue(row[m0Col]) ?? 0;
      if (idx >= 0 && idx < shownBins) counts[idx] = counts[idx]! + n;
    }
    groups.push({
      key: "",
      name: "Count",
      other: false,
      counts,
    });
  } else {
    const byKey = new Map<string, HistogramSeries>();
    const normalGroups: HistogramSeries[] = [];
    let otherGroup: HistogramSeries | null = null;
    const d1Granularity = query.dimensions[1]?.granularity;
    for (const row of result.rows) {
      const idx = Math.round(toNumericValue(row[binCol]) ?? -1);
      if (idx < 0 || idx >= shownBins) continue;
      const n = toNumericValue(row[m0Col]) ?? 0;
      const isOther = otherCol >= 0 && row[otherCol] === true;
      const rawD1 = row[d1Col] as ScalarValue;
      const key = isOther ? "\u0000other" : `v:${JSON.stringify(rawD1)}`;
      let g = byKey.get(key);
      if (!g) {
        if (isOther) {
          g = {
            key,
            name: "Others",
            other: true,
            counts: new Array<number>(shownBins).fill(0),
          };
          otherGroup = g;
        } else {
          const name = formatDimensionValue(rawD1, d1Field, d1Granularity, props.calendar?.fiscalYearStartMonth);
          g = {
            key,
            name,
            other: false,
            breakdown: rawD1,
            counts: new Array<number>(shownBins).fill(0),
          };
          normalGroups.push(g);
        }
        byKey.set(key, g);
      }
      g.counts[idx] = g.counts[idx]! + n;
    }
    groups.push(...normalGroups);
    if (otherGroup) groups.push(otherGroup);
  }

  return { empty: false, bins, series: groups, breakdown: hasBreakdownDim, totalBins, nullCount };
}

export function buildHistogramModel(props: ChartRendererProps): ChartModel {
  const { widget, theme, selectedRange, width, height } = props;
  const { style } = widget;
  const bars = histogramBars(props);
  if (bars.empty) return { option: {}, empty: true, ...(bars.note !== null && { note: bars.note }) };
  const { bins, totalBins, nullCount, breakdown: hasBreakdownDim } = bars;
  const shownBins = bins.length;
  const palette = resolvePalette(theme, style.color);
  let normal = 0;
  const groups = bars.series.map((g) => ({
    ...g,
    color: g.other ? withAlpha(theme.mutedText, 0.55) : (hasBreakdownDim ? palette[normal++ % palette.length] : palette[0]) ?? theme.accent,
  }));

  const overlaid = hasBreakdownDim && groups.length > 1 && style.histogramDisplay === "overlaid";
  const stacked = hasBreakdownDim && groups.length > 1 && !overlaid;
  const showLegend = groups.length > 1 && shouldShowLegend(style.showLegend, groups.length, width, height);
  const showLabels = Boolean(style.showLabels);
  const clickable = Boolean(props.onElementRangeClick);
  const hasSelection =
    selectedRange !== null && selectedRange !== undefined && bins.some((b) => sameRange(b.range, selectedRange));
  const darkSurface = isDarkColor(theme.surface);
  const selectedBorderColor = withAlpha(theme.text, darkSurface ? 0.85 : 0.72);
  const gridColor = gridLineColor(theme);

  let maxCount = 0;
  for (let i = 0; i < shownBins; i++) {
    if (stacked) {
      let sum = 0;
      for (const g of groups) sum += g.counts[i] ?? 0;
      if (sum > maxCount) maxCount = sum;
    } else {
      for (const g of groups) {
        const v = g.counts[i] ?? 0;
        if (v > maxCount) maxCount = v;
      }
    }
  }
  const totalCount = groups.reduce((acc, g) => acc + g.counts.reduce((s, v) => s + v, 0), 0);

  const axisFont = `400 11px ${theme.fontFamily}`;
  const ySample = formatAxisValue(maxCount, null, COUNT_FORMAT);
  const yAxisLabelWidth = Math.max(24, measureTextWidth(ySample, axisFont, 11));
  const xAxisLayout = computeBarCategoryAxisLayout({
    labels: bins.map((b) => b.axisLabel),
    width,
    height,
    horizontal: false,
    fontFamily: theme.fontFamily,
    yAxisLabelWidth,
    showLegend,
  });

  const series: BarSeriesOption[] = groups.map((g, sIdx) => {
    const isTopSeries = sIdx === groups.length - 1;
    return {
      name: g.name,
      type: "bar",
      stack: stacked ? "hist" : undefined,
      barGap: overlaid ? "-100%" : "0%",
      barCategoryGap: "6%",
      cursor: clickable ? "pointer" : "default",
      emphasis: { focus: "none" },
      label:
        showLabels && (!stacked || isTopSeries)
          ? {
              show: true,
              position: "top",
              color: theme.mutedText,
              fontFamily: theme.fontFamily,
              fontSize: 10,
              formatter: (params: { dataIndex?: number; value?: unknown }) => {
                const idx = params.dataIndex ?? -1;
                const val = stacked
                  ? groups.reduce((sum, grp) => sum + (grp.counts[idx] ?? 0), 0)
                  : toNumericValue(params.value) ?? 0;
                return val > 0 ? formatAxisValue(val, null, COUNT_FORMAT) : "";
              },
            }
          : { show: false },
      data: bins.map((b, i) => {
        const count = g.counts[i] ?? 0;
        const selected = sameRange(b.range, selectedRange);
        const baseOpacity = overlaid ? 0.48 : 0.92;
        const opacity = hasSelection ? (selected ? (overlaid ? 0.65 : 1) : DIMMED_OPACITY) : baseOpacity;
        return {
          value: count,
          itemStyle: {
            color: g.color,
            opacity,
            borderRadius: stacked && !isTopSeries ? [0, 0, 0, 0] : [2, 2, 0, 0],
            ...(hasSelection && selected
              ? { borderColor: selectedBorderColor, borderWidth: 1.5 }
              : overlaid
                ? { borderColor: g.color, borderWidth: 1.5 }
                : {}),
          },
        };
      }),
    };
  });

  const option: ChartOption = {
    animationDuration: 300,
    animationDurationUpdate: 200,
    color: palette,
    textStyle: { fontFamily: theme.fontFamily, color: theme.text },
    grid: {
      top: showLegend ? 36 : 16,
      right: 16,
      bottom: xAxisLayout.gridBottom,
      left: 12,
      outerBoundsMode: "same",
    },
    legend: showLegend
      ? {
          show: true,
          type: "scroll",
          top: 2,
          left: 8,
          itemWidth: 10,
          itemHeight: 10,
          itemGap: 14,
          data: groups.map((g) => g.name),
          textStyle: { color: theme.mutedText, fontFamily: theme.fontFamily, fontSize: 11 },
          pageTextStyle: { color: theme.mutedText },
          pageIconColor: theme.mutedText,
          pageIconInactiveColor: gridColor,
        }
      : { show: false },
    tooltip: {
      ...baseTooltipStyle(theme),
      trigger: "axis",
      axisPointer: { type: "shadow" },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const firstParam = list[0] as { dataIndex?: number } | undefined;
        const idx = firstParam?.dataIndex ?? -1;
        const bin = bins[idx];
        if (!bin) return "";
        const rowsHtml: string[] = [];
        let binTotal = 0;
        for (const g of groups) {
          const c = g.counts[idx] ?? 0;
          binTotal += c;
          if (hasBreakdownDim && c === 0) continue;
          const pct = totalCount > 0 ? ` (${Math.round((c / totalCount) * 100)}%)` : "";
          rowsHtml.push(
            renderTooltipRow(
              g.color,
              g.name,
              `${formatMetricValue(c, null, COUNT_FORMAT)}${hasBreakdownDim ? "" : pct}`,
              theme,
            ),
          );
        }
        if (hasBreakdownDim && groups.length > 1) {
          const pct = totalCount > 0 ? ` (${Math.round((binTotal / totalCount) * 100)}%)` : "";
          rowsHtml.push(
            `<div style="display:flex;justify-content:space-between;gap:16px;margin-top:4px;padding-top:4px;border-top:1px solid ${escapeHtml(theme.border)};color:${escapeHtml(theme.mutedText)};">` +
              `<span>Total</span>` +
              `<span style="font-weight:600;font-variant-numeric:tabular-nums;color:${escapeHtml(theme.text)};">${escapeHtml(formatMetricValue(binTotal, null, COUNT_FORMAT))}${escapeHtml(pct)}</span></div>`,
          );
        }
        if (rowsHtml.length === 0) {
          rowsHtml.push(renderTooltipRow(palette[0] ?? theme.accent, "Count", "0", theme));
        }
        return `${renderTooltipHeader(bin.fullLabel, theme)}${rowsHtml.join("")}`;
      },
    },
    xAxis: {
      type: "category",
      data: bins.map((b) => b.axisLabel),
      axisLine: { show: true, lineStyle: { color: gridColor } },
      axisTick: { show: false },
      axisLabel: {
        color: theme.mutedText,
        fontFamily: theme.fontFamily,
        fontSize: 11,
        margin: 10,
        interval: xAxisLayout.interval,
        rotate: xAxisLayout.rotate,
        width: xAxisLayout.labelWidth,
        overflow: xAxisLayout.overflow,
        ...(xAxisLayout.lineHeight !== undefined && { lineHeight: xAxisLayout.lineHeight }),
        formatter: xAxisLayout.formatLabel,
      },
    },
    yAxis: {
      type: "value",
      minInterval: 1,
      axisLine: { show: false },
      axisTick: { show: false },
      splitNumber: height < 220 ? 3 : 5,
      splitLine: { show: true, lineStyle: { color: gridColor } },
      axisLabel: {
        color: theme.mutedText,
        fontFamily: theme.fontFamily,
        fontSize: 11,
        margin: 8,
        formatter: (v: number) => formatAxisValue(v, null, COUNT_FORMAT),
      },
    },
    series,
  };

  placeLegend(
    option,
    style.legendPosition,
    groups.map((g) => g.name),
    theme,
    width,
  );

  const notes: string[] = [];
  if (totalBins > MAX_HISTOGRAM_BINS) {
    notes.push(`Showing first ${MAX_HISTOGRAM_BINS} of ${totalBins.toLocaleString()} bins. Increase bin width to see the full range.`);
  }
  if (nullCount > 0) {
    notes.push(`${plural(nullCount, "blank value")} left out`);
  }

  return {
    option,
    note: notes.length > 0 ? notes.join(" · ") : null,
    hitTest: ({ dataIndex, seriesIndex }) => {
      const bin = bins[dataIndex];
      if (!bin) return null;
      const group = groups[seriesIndex];
      const breakdown = hasBreakdownDim && group && !group.other ? group.breakdown : undefined;
      return { category: null, range: bin.range, ...(breakdown !== undefined && { breakdown }) };
    },
  };
}
