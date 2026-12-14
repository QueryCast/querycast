import type {
  BarSeriesOption,
  LineSeriesOption,
  PieSeriesOption,
} from "echarts/charts";
import type { ChartType, LegendPosition, MetricRef, MissingDataPolicy, ScalarValue, Theme } from "../../document/types";
import {
  formatAxisValue,
  formatDimensionAxisValue,
  formatDimensionValue,
  formatMetricValue,
  resolveMetricFormat,
  metricLabel,
  truncateLabel,
} from "../format";
import { CHART_META, pieMaxSlices } from "../meta";
import type { ChartRendererProps } from "../types";
import { contrastRatio, gridLineColor, isDarkColor, resolvePalette, withAlpha } from "./color";
import type { ChartOption } from "./EChart";
import type { PlotClickAxis } from "./interaction";
import { COMPARISON_SERIES_SUFFIX } from "../../query/comparisonSpec";
import { hasBreakdown, PIE_OTHER_COLUMN } from "../../query/sql";
import { isBarStacked, pivotBreakdown, seriesKey, type BreakdownPivot } from "./breakdown";
import { alignComparison, comparisonDateAlignment } from "./comparison";
import { measureTextWidth } from "./measure";
import { fillDateGaps, missingDataPolicy, valuesOnFilled } from "./missingData";
import { addTrendLines, applyAxisRange, applyLogScale, canUseLogScale, legendColumnWidth, placeLegend } from "./chartOptions";
import { addPeriodAnnotations } from "./periodAnnotations";
import { addReferenceLines } from "./referenceLines";
import { isChartStacked, isPercentStacked } from "./stacking";

export const DIMMED_OPACITY = 0.25;
export const MAX_PIE_SLICES = CHART_META.pie.rowLimit.defaultValue;
export const PIE_LEGEND_MAX_CHARS = 16;
const PIE_LABEL_MAX_CHARS = 12;
// The text gap is ECharts' default.
const PIE_LABEL_LINE_LENGTH = 8;
const PIE_LABEL_LINE_LENGTH2 = 10;
const PIE_LABEL_TEXT_GAP = 5;
// ECharts' default margin between an outside pie label and the edge of the series box.
const PIE_LABEL_BLEED = 10;

const PIE_TABLE_FONT_SIZE = 12;
const PIE_TABLE_COLUMN_GAP = 12;
const PIE_TABLE_ICON = 15;
// In case the drawn font is a little wider than measured.
const PIE_TABLE_NAME_SAFETY = 1.08;
const PIE_INSIDE_MIN_THICKNESS = 15;
const PIE_INSIDE_ARC_PADDING = 8;

export function pieShareText(value: number, total: number): string {
  if (!(total > 0)) return "";
  const pct = (value / total) * 100;
  return pct > 0 && pct < 0.5 ? "<1%" : `${Math.round(pct)}%`;
}

function pieLabelText(name: string, percent: string): string {
  return `${truncateLabel(name, PIE_LABEL_MAX_CHARS)} ${percent}`;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function isValueSelected(
  raw: unknown,
  selectedValues: ScalarValue[],
): boolean {
  if (selectedValues.length === 0) return false;
  for (let i = 0; i < selectedValues.length; i++) {
    if (selectedValues[i] === raw) return true;
  }
  return false;
}

export function toNumericValue(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function resolveColumnIndex(
  columns: string[],
  alias: string,
  fallbackIndex: number,
): number {
  const idx = columns.indexOf(alias);
  return idx >= 0 ? idx : fallbackIndex;
}

export function resolveMetricLabels(props: Pick<ChartRendererProps, "widget" | "metricFields" | "metricLabels">): string[] {
  return labelMetrics(props.widget.query.metrics, props.metricFields, props.metricLabels);
}

export function labelMetrics(
  metrics: ChartRendererProps["widget"]["query"]["metrics"],
  metricFields: ChartRendererProps["metricFields"],
  metricLabels: ChartRendererProps["metricLabels"],
): string[] {
  return metrics.map((m, i) => {
    const provided = metricLabels[i];
    if (provided && provided.trim().length > 0) return provided;
    return metricLabel(m, metricFields[i] ?? null);
  });
}

export function baseTooltipStyle(theme: Theme) {
  const dark = isDarkColor(theme.surface);
  return {
    confine: true,
    backgroundColor: theme.surface,
    borderColor: theme.border,
    borderWidth: 1,
    padding: [8, 12] as [number, number],
    textStyle: {
      color: theme.text,
      fontFamily: theme.fontFamily,
      fontSize: 12,
    },
    extraCssText: dark
      ? "box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45); border-radius: 8px; max-width: 260px; white-space: normal;"
      : "box-shadow: 0 8px 24px rgba(15, 23, 42, 0.10); border-radius: 8px; max-width: 260px; white-space: normal;",
  };
}

export function renderTooltipHeader(text: string, theme: Theme): string {
  return `<div style="font-weight:600;margin-bottom:4px;color:${escapeHtml(theme.text)};">${escapeHtml(text)}</div>`;
}

export function renderTooltipRow(
  color: string,
  label: string,
  formattedValue: string,
  theme: Theme,
): string {
  const dot = `<span style="display:inline-block;width:8px;height:8px;border-radius:999px;background:${escapeHtml(color)};margin-right:7px;flex-shrink:0;"></span>`;
  return (
    `<div style="display:flex;align-items:center;justify-content:space-between;gap:16px;margin-top:3px;">` +
    `<span style="display:flex;align-items:center;color:${escapeHtml(theme.mutedText)};">${dot}${escapeHtml(label)}</span>` +
    `<span style="font-weight:600;font-variant-numeric:tabular-nums;color:${escapeHtml(theme.text)};">${escapeHtml(formattedValue)}</span>` +
    `</div>`
  );
}

export function shouldShowLegend(
  explicit: boolean | undefined,
  seriesCount: number,
  width: number,
  height: number,
): boolean {
  if (explicit === false) return false;
  if (width < 170 || height < 120) return false;
  if (explicit === true) return true;
  return seriesCount > 1;
}

export type CartesianModelProps = Pick<ChartRendererProps,
  "widget" | "result" | "comparison" | "comparisonStatus" | "dimensionFields" |
  "metricFields" | "metricLabels" | "theme" | "calendar" | "namedPeriods" | "selectedValues" | "width" | "height"
> & {
  clickable: boolean;
  contextMenuEnabled: boolean;
};

export type CartesianChartType = Extract<ChartType, "bar" | "line" | "area" | "combo">;

export type CartesianChartModel = {
  option: ChartOption;
  categoryAxis: PlotClickAxis;
  categoryCount: number;
  hitTest: (dataIndex: number, seriesIndex?: number) => { category: ScalarValue; breakdown?: ScalarValue } | null;
  note: string | null;
};

const PERCENT_FORMAT = { numberFormat: "percent" } as const;
export const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

// No log scale for stacked values, no fixed axis range on a 100% stacked chart (always 0–100%), and no trend lines
// with a breakdown.
export function applyChartOptions(
  option: ChartOption,
  props: CartesianModelProps,
  { stacked, valueAxis, currentDefs, seriesNames, breakdown, categoryLabels, rawCategories, percent = false, axisOf = () => 0, secondAxis = false }: {
    stacked: boolean;
    valueAxis: "xAxis" | "yAxis";
    currentDefs: readonly BreakdownSeriesDef[];
    seriesNames: readonly string[];
    breakdown: boolean;
    categoryLabels: readonly string[];
    rawCategories: readonly ScalarValue[];
    percent?: boolean;
    axisOf?: (mIdx: number) => number;
    secondAxis?: boolean;
  },
): string | null {
  const { style, query } = props.widget;
  placeLegend(option, style.legendPosition, seriesNames, props.theme, props.width);
  const notes: string[] = [];
  const log = Boolean(style.logScale) && canUseLogScale(stacked);
  if (log) {
    const hidden = applyLogScale(option, valueAxis);
    if (hidden > 0) notes.push(`${plural(hidden, "value")} ≤ 0 hidden on a log scale`);
  }
  if (!percent) {
    applyAxisRange(option, valueAxis, 0, { min: style.axisMin, max: style.axisMax }, log);
    if (secondAxis) applyAxisRange(option, valueAxis, 1, { min: style.axisMin2, max: style.axisMax2 }, log);
  }
  const formatOf = (mIdx: number) => {
    if (percent) return (v: number) => formatMetricValue(v, null, PERCENT_FORMAT);
    const field = props.metricFields[mIdx] ?? null;
    const format = resolveMetricFormat(query.metrics[mIdx], field, style);
    return (v: number) => formatMetricValue(v, field, format);
  };
  if (style.trendLine && !breakdown && currentDefs.length > 0) {
    const ignored = addTrendLines(
      option,
      currentDefs.map((def) => ({ name: def.name, color: def.color, values: def.values, format: formatOf(def.mIdx), axisIndex: axisOf(def.mIdx) })),
      style.trendLine,
      props.theme,
      { logScale: log, header: (i) => renderTooltipHeader(categoryLabels[i] ?? "", props.theme) },
    );
    if (ignored > 0) notes.push(`The exponential trend leaves out ${plural(ignored, "value")} ≤ 0`);
  }
  // The current series come first in the option, so a metric's first current series index is its series index.
  addReferenceLines(option, style.referenceLines, props.theme, (mIdx) => {
    const seriesIndex = currentDefs.findIndex((def) => def.mIdx === mIdx);
    if (seriesIndex < 0) return null;
    return {
      seriesIndex,
      orientation: valueAxis === "xAxis" ? "vertical" : "horizontal",
      // Horizontal bars invert their category (y) axis.
      invertedY: valueAxis === "xAxis",
      axis: { key: valueAxis, index: axisOf(mIdx) },
      // On a log scale the statistics are of the values drawn: those ≤ 0 are hidden, so they don't count.
      values: currentDefs.filter((def) => def.mIdx === mIdx).flatMap((def) => def.values).filter((v) => !log || v === null || v > 0),
      format: formatOf(mIdx),
      constant: percent ? (v: number) => v / 100 : undefined,
    };
  }, { logScale: log });
  addPeriodAnnotations({
    option,
    setting: style.periodAnnotations,
    namedPeriods: props.namedPeriods,
    rawCategories,
    isDateDimension: props.dimensionFields[0]?.type === "date",
    granularity: query.dimensions[0]?.granularity,
    calendar: props.calendar,
    categoryAxis: valueAxis === "xAxis" ? "yAxis" : "xAxis",
    currentSeriesCount: currentDefs.length,
    hasOuterDataLabels: Boolean(style.showLabels) && !(props.widget.type === "bar" && stacked),
    theme: props.theme,
    width: props.width,
    height: props.height,
  });
  return notes.length > 0 ? notes.join(" · ") : null;
}

// A negative value takes its absolute share, so the stack fills 0–100%; the tooltip shows the signed value beside it.
export function percentStack(series: readonly (readonly (number | null)[])[]): (number | null)[][] {
  const length = Math.max(0, ...series.map((s) => s.length));
  const totals = Array.from({ length }, (_, i) => series.reduce((sum, s) => sum + Math.abs(s[i] ?? 0), 0));
  return series.map((s) => Array.from({ length }, (_, i) => {
    const v = s[i] ?? null;
    return v === null || totals[i] === 0 ? null : Math.abs(v) / totals[i]!;
  }));
}

function zeroMissing(values: (number | null)[], policy: MissingDataPolicy): (number | null)[] {
  return policy === "zero" ? values.map((v) => v ?? 0) : values;
}

export function cartesianData(
  type: CartesianChartType,
  { widget: { query, style }, result, calendar, dimensionFields }: Pick<CartesianModelProps, "widget" | "result" | "calendar" | "dimensionFields">,
) {
  const pivot = hasBreakdown(type, query) ? pivotBreakdown(result, query.metrics.length) : null;
  const d0Col = resolveColumnIndex(result.columns, "d0", 0);
  const hasDimension = query.dimensions.length > 0;
  const ownCategories = pivot?.categories ?? result.rows.map((row) => hasDimension ? row[d0Col] as ScalarValue : null);
  const policy = missingDataPolicy(type, style.missingData);
  const granularity = query.dimensions[0]?.granularity;
  if (!hasDimension) {
    return {
      pivot,
      policy,
      rawCategories: ownCategories,
      sourceIndex: ownCategories.map((_, i): number | null => i),
      remap: (values: (number | null)[]) => values,
      blanks: (values: (number | null)[]) => values.map((v) => v === null),
    };
  }
  // Only a date field is filled: a granularity left on a field changed to text must not invent categories.
  const filled = granularity && dimensionFields[0]?.type === "date"
    ? fillDateGaps(ownCategories, granularity, calendar)
    : { categories: ownCategories, sourceIndex: ownCategories.map((_, i) => i) };
  const onFilled = (values: (number | null)[], mIdx: number) => holdRunningTotal(valuesOnFilled(values, filled.sourceIndex, "gap"), query.metrics[mIdx]);
  return {
    pivot,
    policy,
    rawCategories: filled.categories,
    sourceIndex: filled.sourceIndex,
    remap: (values: (number | null)[], mIdx: number) => fillMissing(onFilled(values, mIdx), query.metrics[mIdx], policy),
    blanks: (values: (number | null)[], mIdx: number) => onFilled(values, mIdx).map((v) => v === null),
  };
}

export function cartesianModel({ option, categoryAxis, rawCategories, hasDimension, currentDefs, note = null }: {
  option: ChartOption;
  categoryAxis: PlotClickAxis;
  rawCategories: ScalarValue[];
  hasDimension: boolean;
  currentDefs: BreakdownSeriesDef[];
  note?: string | null;
}): CartesianChartModel {
  return {
    option,
    note,
    categoryAxis,
    categoryCount: rawCategories.length,
    hitTest(dataIndex, seriesIndex) {
      if (!hasDimension || !Number.isInteger(dataIndex) || dataIndex < 0 || dataIndex >= rawCategories.length) return null;
      const category = rawCategories[dataIndex]!;
      // Comparison series follow the current series and offer only the category, as do plot background hits.
      const breakdown = seriesIndex === undefined ? undefined : currentDefs[seriesIndex]?.breakdown;
      return breakdown === undefined ? { category } : { category, breakdown };
    },
  };
}

export function modelProps(props: ChartRendererProps): CartesianModelProps {
  return { ...props, clickable: Boolean(props.onElementClick), contextMenuEnabled: Boolean(props.onElementContextMenu) };
}

// `key` identifies the breakdown value across periods. `periodLabels` is a comparison series' own category label at
// each x position.
export type BreakdownSeriesDef = {
  name: string;
  color: string;
  mIdx: number;
  values: (number | null)[];
  key: string;
  breakdown?: ScalarValue;
  periodLabels?: string[];
  blank?: boolean[];
};

// A breakdown series has no value in a category where its breakdown value does not occur, so the tooltip leaves that
// row out, even when "Treat as zero" draws it as zero. A real zero is kept.
function hasTooltipValue(item: unknown, defs: readonly BreakdownSeriesDef[], rowIdx: number): boolean {
  const seriesIndex = (item as { seriesIndex?: number }).seriesIndex ?? 0;
  if (defs[seriesIndex]?.blank?.[rowIdx]) return false;
  const value = (item as { value?: unknown }).value;
  return value !== null && value !== undefined && value !== "-" && !(typeof value === "number" && Number.isNaN(value));
}

function tooltipSeriesLabel(def: BreakdownSeriesDef | undefined, seriesName: string | undefined, rowIdx: number): string {
  const name = seriesName ?? def?.name ?? "";
  const period = def?.periodLabels?.[rowIdx];
  return period ? `${name} · ${period}` : name;
}

const COMPARISON_OPACITY = 0.4;
const COMPARISON_LINE_OPACITY = 0.65;

// A calculation the data leaves undefined stays blank: a zero would read as a real result. Running totals are already
// carried through categories without rows.
export function fillMissing(values: (number | null)[], metric: MetricRef | undefined, policy: MissingDataPolicy): (number | null)[] {
  return metric?.showAs ? values : zeroMissing(values, policy);
}

// A running total keeps its value through a category with no rows of its own.
function holdRunningTotal(values: (number | null)[], metric: MetricRef | undefined): (number | null)[] {
  if (metric?.showAs !== "runningTotal") return values;
  let last: number | null = null;
  return values.map((v) => (last = v ?? last));
}

function comparisonSeriesDefs(
  props: CartesianModelProps,
  current: BreakdownSeriesDef[],
  categories: ScalarValue[],
  breakdown: boolean,
): BreakdownSeriesDef[] {
  const { widget, comparison, comparisonStatus, dimensionFields, calendar } = props;
  const fiscalStart = calendar?.fiscalYearStartMonth;
  if (!comparison || comparisonStatus?.state !== "on" || !widget.comparison || widget.query.dimensions.length === 0) return [];
  const d0Field = dimensionFields[0] ?? null;
  const granularity = widget.query.dimensions[0]?.granularity;
  const date = comparisonDateAlignment(props);
  const runningTotals = widget.query.metrics.map((m) => m.showAs === "runningTotal");
  const aligned = alignComparison({ categories, comparison, metricCount: widget.query.metrics.length, breakdown, date, runningTotals });
  const periodLabels = aligned.sources.map((source) => (source === undefined || !date ? "" : formatDimensionValue(source, d0Field, granularity, fiscalStart)));
  const suffix = COMPARISON_SERIES_SUFFIX[widget.comparison];
  return current.flatMap((def) => {
    const values = aligned.series.get(def.key)?.[def.mIdx];
    return values ? [{ ...def, name: `${def.name} (${suffix})`, values, periodLabels }] : [];
  });
}

function breakdownSeriesDefs(
  pivot: BreakdownPivot,
  props: CartesianModelProps,
  palette: string[],
): BreakdownSeriesDef[] {
  const { widget, dimensionFields, theme } = props;
  const { query } = widget;
  const labels = resolveMetricLabels(props);
  const d1Field = dimensionFields[1] ?? null;
  return pivot.series.flatMap((s, sIdx) => {
    const valueLabel = s.other ? "Others" : formatDimensionValue(s.value, d1Field, query.dimensions[1]?.granularity, props.calendar?.fiscalYearStartMonth);
    const color = s.other ? withAlpha(theme.mutedText, 0.55) : (palette[sIdx % palette.length] ?? theme.accent);
    return query.metrics.map((_, mIdx) => ({
      name: query.metrics.length > 1 ? `${valueLabel} \u00b7 ${labels[mIdx] ?? `Metric ${mIdx + 1}`}` : valueLabel,
      color,
      mIdx,
      values: s.values[mIdx]!,
      key: seriesKey(s.value, s.other),
      breakdown: s.other ? undefined : s.value,
    }));
  });
}

const METRIC_DASHES: Array<"solid" | "dashed" | "dotted" | number[]> = ["solid", "dashed", "dotted", [10, 3, 2, 3], [2, 6], [14, 4]];


const BAR_AXIS_FONT_SIZE = 11;
const BAR_AXIS_LINE_HEIGHT = 14;
const BAR_AXIS_MARGIN = 10;
const BAR_GRID_LEFT = 12;
const BAR_GRID_RIGHT_VERTICAL = 16;
const BAR_BAND_PADDING_PX = 6;
const BAR_MIN_FLAT_TRUNC_CHARS = 8;
const BAR_ROTATE_DEG = 45;
const BAR_ROTATE_MAX_HEIGHT_RATIO = 0.35;
const BAR_MIN_ROTATED_PERP_PITCH = 16;
const BAR_HORIZONTAL_LABEL_WIDTH_RATIO = 0.35;
const BAR_HORIZONTAL_MIN_BAND_HEIGHT = 16;
const BAR_MEASURE_SAFETY_FACTOR = 1.03;

export type BarCategoryLabelMode =
  | "flat"
  | "flat-wrap"
  | "flat-truncate"
  | "rotate-45"
  | "horizontal-truncate";

export type BarCategoryAxisLayoutParams = {
  labels: readonly string[];
  width: number;
  height: number;
  horizontal: boolean;
  fontFamily: string;
  fontSize?: number;
  yAxisLabelWidth?: number;
  showLegend?: boolean;
};

export type BarCategoryAxisLayout = {
  mode: BarCategoryLabelMode;
  rotate: 0 | 45;
  // ECharts axisLabel.interval: 0 = show all, N - 1 = show every Nth label.
  interval: number;
  labelWidth: number;
  overflow: "none" | "break" | "truncate";
  lineHeight?: number;
  bandWidth: number;
  gridBottom: number;
  formatLabel: (value: string) => string;
};

function normalizeSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateLabelToWidth(
  rawText: string,
  maxWidthPx: number,
  measure: (text: string) => number,
): string {
  const text = normalizeSingleLine(rawText);
  if (text.length === 0 || measure(text) <= maxWidthPx) {
    return text;
  }
  const ellipsis = "…";
  if (measure(ellipsis) > maxWidthPx) {
    return ellipsis;
  }
  let lo = 1;
  let hi = text.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const prefix = text.slice(0, mid).trimEnd();
    const candidate = `${prefix.length > 0 ? prefix : text.slice(0, mid)}${ellipsis}`;
    if (measure(candidate) <= maxWidthPx) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best <= 0) {
    return `${text.slice(0, 1)}${ellipsis}`;
  }
  const prefix = text.slice(0, best).trimEnd();
  return `${prefix.length > 0 ? prefix : text.slice(0, best)}${ellipsis}`;
}

type TwoLineWrapResult = {
  text: string;
  wrapped: boolean;
  truncated: boolean;
  visibleChars: number;
  secondLineChars: number;
};

function formatTwoLineFlatLabel(
  rawText: string,
  maxWidthPx: number,
  measure: (text: string) => number,
): TwoLineWrapResult {
  const text = normalizeSingleLine(rawText);
  if (text.length === 0 || measure(text) <= maxWidthPx) {
    return {
      text,
      wrapped: false,
      truncated: false,
      visibleChars: text.length,
      secondLineChars: 0,
    };
  }

  const words = text.split(" ").filter((w) => w.length > 0);
  if (words.length >= 2 && measure(words[0]!) <= maxWidthPx) {
    let bestSplit: { line1: string; line2: string; score: number } | null = null;
    for (let split = 1; split < words.length; split++) {
      const line1 = words.slice(0, split).join(" ");
      const w1 = measure(line1);
      if (w1 > maxWidthPx) break;
      const line2 = words.slice(split).join(" ");
      const w2 = measure(line2);
      if (w2 <= maxWidthPx) {
        const score = Math.abs(w1 - w2) + Math.max(w1, w2) * 0.25;
        if (!bestSplit || score < bestSplit.score) {
          bestSplit = { line1, line2, score };
        }
      }
    }
    if (bestSplit) {
      return {
        text: `${bestSplit.line1}\n${bestSplit.line2}`,
        wrapped: true,
        truncated: false,
        visibleChars: bestSplit.line1.length + bestSplit.line2.length,
        secondLineChars: bestSplit.line2.length,
      };
    }

    let split = 1;
    while (split + 1 < words.length) {
      const nextLine1 = words.slice(0, split + 1).join(" ");
      if (measure(nextLine1) > maxWidthPx) break;
      split++;
    }
    const line1 = words.slice(0, split).join(" ");
    const rest = words.slice(split).join(" ");
    const line2 = truncateLabelToWidth(rest, maxWidthPx, measure);
    if (line2.length >= 4) {
      return {
        text: `${line1}\n${line2}`,
        wrapped: true,
        truncated: true,
        visibleChars: line1.length + line2.length,
        secondLineChars: line2.length,
      };
    }
  }

  const truncated = truncateLabelToWidth(text, maxWidthPx, measure);
  return {
    text: truncated,
    wrapped: false,
    truncated: true,
    visibleChars: truncated.length,
    secondLineChars: 0,
  };
}

// Vertical bars try, in order: flat labels, a flat 2-line wrap or truncation, 45° rotation capped at ~35% of the chart
// height, then showing every Nth label so text never overlaps. Horizontal bars give y-axis labels ~35% of the chart
// width, truncated and never wrapped.
export function computeBarCategoryAxisLayout(
  params: BarCategoryAxisLayoutParams,
): BarCategoryAxisLayout {
  const {
    labels,
    width,
    height,
    horizontal,
    fontFamily,
    fontSize = BAR_AXIS_FONT_SIZE,
    yAxisLabelWidth = 44,
    showLegend = false,
  } = params;

  const safeW = Math.max(80, width);
  const safeH = Math.max(80, height);
  const categoryCount = labels.length;
  const font = `400 ${fontSize}px ${fontFamily}`;
  const measure = (text: string) =>
    measureTextWidth(text, font, fontSize) * BAR_MEASURE_SAFETY_FACTOR;

  if (horizontal) {
    const labelWidth = Math.max(40, Math.floor(safeW * BAR_HORIZONTAL_LABEL_WIDTH_RATIO));
    const topReserved = showLegend ? 36 : 16;
    const bottomReserved = 36;
    const plotHeight = Math.max(40, safeH - topReserved - bottomReserved);
    const bandHeight = categoryCount > 0 ? plotHeight / categoryCount : plotHeight;
    const step =
      categoryCount > 1 && bandHeight < BAR_HORIZONTAL_MIN_BAND_HEIGHT
        ? Math.max(1, Math.ceil(BAR_HORIZONTAL_MIN_BAND_HEIGHT / Math.max(bandHeight, 1)))
        : 1;
    return {
      mode: "horizontal-truncate",
      rotate: 0,
      interval: step - 1,
      labelWidth,
      overflow: "truncate",
      bandWidth: bandHeight,
      gridBottom: 12,
      formatLabel: (value: string) => truncateLabelToWidth(value, labelWidth, measure),
    };
  }

  const leftReserved = BAR_GRID_LEFT + Math.max(20, yAxisLabelWidth) + BAR_AXIS_MARGIN;
  const plotWidth = Math.max(40, safeW - leftReserved - BAR_GRID_RIGHT_VERTICAL);
  const bandWidth = categoryCount > 0 ? plotWidth / categoryCount : plotWidth;
  const bandPadding = Math.min(BAR_BAND_PADDING_PX, Math.max(2, bandWidth * 0.1));
  const flatMaxWidth = Math.max(0, bandWidth - bandPadding);

  if (categoryCount === 0) {
    return {
      mode: "flat",
      rotate: 0,
      interval: 0,
      labelWidth: Math.floor(flatMaxWidth),
      overflow: "none",
      bandWidth,
      gridBottom: 12,
      formatLabel: (value: string) => value,
    };
  }

  const allFitFlat = labels.every((label) => measure(normalizeSingleLine(label)) <= flatMaxWidth);
  if (allFitFlat) {
    return {
      mode: "flat",
      rotate: 0,
      interval: 0,
      labelWidth: Math.ceil(flatMaxWidth),
      overflow: "none",
      bandWidth,
      gridBottom: 12,
      formatLabel: (value: string) => normalizeSingleLine(value),
    };
  }

  if (flatMaxWidth >= 24) {
    let allFitUnrotated = true;
    let anyWrapped = false;
    for (let i = 0; i < labels.length; i++) {
      const normalized = normalizeSingleLine(labels[i]!);
      if (measure(normalized) <= flatMaxWidth) continue;
      const res = formatTwoLineFlatLabel(normalized, flatMaxWidth, measure);
      if (res.wrapped) anyWrapped = true;
      const acceptable =
        !res.truncated ||
        (res.wrapped
          ? res.visibleChars >= BAR_MIN_FLAT_TRUNC_CHARS && res.secondLineChars >= 4
          : res.text.length >= BAR_MIN_FLAT_TRUNC_CHARS);
      if (!acceptable) {
        allFitUnrotated = false;
        break;
      }
    }
    if (allFitUnrotated) {
      if (anyWrapped) {
        return {
          mode: "flat-wrap",
          rotate: 0,
          interval: 0,
          labelWidth: Math.ceil(flatMaxWidth),
          overflow: "break",
          lineHeight: BAR_AXIS_LINE_HEIGHT,
          bandWidth,
          gridBottom: 12,
          formatLabel: (value: string) =>
            formatTwoLineFlatLabel(value, flatMaxWidth, measure).text,
        };
      }
      return {
        mode: "flat-truncate",
        rotate: 0,
        interval: 0,
        labelWidth: Math.ceil(flatMaxWidth),
        overflow: "truncate",
        bandWidth,
        gridBottom: 12,
        formatLabel: (value: string) => truncateLabelToWidth(value, flatMaxWidth, measure),
      };
    }
  }

  const sin45 = Math.SQRT1_2;
  const maxRotatedBlockH = Math.max(36, safeH * BAR_ROTATE_MAX_HEIGHT_RATIO);
  const availableProjection = Math.max(
    24,
    maxRotatedBlockH - BAR_AXIS_MARGIN - fontSize * sin45,
  );
  const maxRotatedLabelPx = Math.max(36, Math.floor(availableProjection / sin45));

  // Account for any extra left shift ECharts outerBounds adds for the first rotated label.
  const firstFormatted = truncateLabelToWidth(labels[0]!, maxRotatedLabelPx, measure);
  const firstLeftProjection = measure(firstFormatted) * sin45;
  const extraLeftShift = Math.max(
    0,
    firstLeftProjection - bandWidth / 2 - (Math.max(20, yAxisLabelWidth) + BAR_AXIS_MARGIN),
  );
  const effectivePlotWidth = Math.max(40, plotWidth - extraLeftShift);
  const effectiveBandWidth = effectivePlotWidth / categoryCount;
  const minRotatedPitch = BAR_MIN_ROTATED_PERP_PITCH / sin45;
  const step =
    categoryCount > 1
      ? Math.max(1, Math.ceil(minRotatedPitch / Math.max(effectiveBandWidth, 1)))
      : 1;

  return {
    mode: "rotate-45",
    rotate: BAR_ROTATE_DEG,
    interval: step - 1,
    labelWidth: maxRotatedLabelPx,
    overflow: "truncate",
    bandWidth: effectiveBandWidth,
    gridBottom: 14,
    formatLabel: (value: string) => truncateLabelToWidth(value, maxRotatedLabelPx, measure),
  };
}

export function buildBarOption(props: ChartRendererProps): ChartOption {
  return buildBarModel(modelProps(props)).option;
}

export function buildBarModel(props: CartesianModelProps): CartesianChartModel {
  const { widget, result, dimensionFields, metricFields, theme, selectedValues, width, height } =
    props;
  const { style, query } = widget;
  const horizontal = Boolean(style.horizontal);
  const { pivot, policy, rawCategories, remap, blanks } = cartesianData("bar", props);
  const stacked = isBarStacked(style, pivot !== null, query.metrics.length);
  const showLabels = Boolean(style.showLabels);
  const dimCount = query.dimensions.length;
  const clickable = props.clickable && dimCount > 0;
  const d0Field = dimensionFields[0] ?? null;
  const d0Granularity = query.dimensions[0]?.granularity;
  const labels = resolveMetricLabels(props);
  const palette = resolvePalette(theme, style.color);
  const hasSelection = selectedValues.length > 0;
  const gridColor = gridLineColor(theme);
  const darkSurface = isDarkColor(theme.surface);
  const selectedBorderColor = withAlpha(theme.text, darkSurface ? 0.85 : 0.72);

  const fullCategoryLabels = rawCategories.map((raw) =>
    formatDimensionValue(raw, d0Field, d0Granularity, props.calendar?.fiscalYearStartMonth),
  );

  type BarSeriesDef = BreakdownSeriesDef & { stack: string | undefined };
  const currentDefs: BarSeriesDef[] = pivot
    ? breakdownSeriesDefs(pivot, props, palette).map((def) => ({ ...def, values: remap(def.values, def.mIdx), blank: blanks(def.values, def.mIdx), stack: stacked ? `m${def.mIdx}` : undefined }))
    : query.metrics.map((_, mIdx) => {
        const mCol = resolveColumnIndex(result.columns, `m${mIdx}`, dimCount + mIdx);
        return {
          name: labels[mIdx] ?? `Metric ${mIdx + 1}`,
          color: palette[mIdx % palette.length] ?? theme.accent,
          mIdx,
          stack: stacked ? "total" : undefined,
          values: remap(result.rows.map((row) => toNumericValue(row[mCol])), mIdx),
          key: seriesKey(null, false),
        };
      });
  // Comparison bars sit next to the current ones: their own stacks when Stacked, their own bars otherwise.
  const comparisonDefs: BarSeriesDef[] = comparisonSeriesDefs(props, currentDefs, rawCategories, pivot !== null).map((def) => ({
    ...def,
    values: fillMissing(def.values, query.metrics[def.mIdx], policy),
    blank: pivot ? def.values.map((v) => v === null) : undefined,
    stack: stacked ? `cmp:${pivot ? `m${def.mIdx}` : "total"}` : undefined,
  }));
  const seriesDefs = [...currentDefs, ...comparisonDefs];
  const axisCategoryLabels = rawCategories.map((raw) =>
    formatDimensionAxisValue(raw, d0Field, d0Granularity, props.calendar?.fiscalYearStartMonth),
  );

  const showLegend = shouldShowLegend(style.showLegend, seriesDefs.length, width, height);
  const primaryMetricField = metricFields[0] ?? null;
  const primaryMetricFormat = resolveMetricFormat(query.metrics[0], primaryMetricField, style);

  let maxRowTotal = 0;
  let minVal = 0;
  let maxVal = 0;
  for (let r = 0; r < rawCategories.length; r++) {
    const posSums = new Map<string, number>();
    const negSums = new Map<string, number>();
    for (const def of seriesDefs) {
      const v = def.values[r] ?? null;
      if (v === null) continue;
      const key = def.stack ?? "_";
      if (v > 0) posSums.set(key, (posSums.get(key) ?? 0) + v);
      if (v < 0) negSums.set(key, (negSums.get(key) ?? 0) + v);
      if (!stacked) {
        if (v > maxVal) maxVal = v;
        if (v < minVal) minVal = v;
      }
    }
    for (const sum of posSums.values()) {
      if (sum > maxRowTotal) maxRowTotal = sum;
      if (stacked && sum > maxVal) maxVal = sum;
    }
    if (stacked) for (const sum of negSums.values()) if (sum < minVal) minVal = sum;
  }

  const axisFont = `400 ${BAR_AXIS_FONT_SIZE}px ${theme.fontFamily}`;
  const yAxisSampleLabels = [
    formatAxisValue(0, primaryMetricField, primaryMetricFormat),
    formatAxisValue(maxVal, primaryMetricField, primaryMetricFormat),
    minVal < 0 ? formatAxisValue(minVal, primaryMetricField, primaryMetricFormat) : "",
  ];
  const estimatedYAxisLabelWidth = Math.max(
    24,
    Math.ceil(
      yAxisSampleLabels.reduce(
        (max, sample) => Math.max(max, measureTextWidth(sample, axisFont, BAR_AXIS_FONT_SIZE)),
        0,
      ),
    ) + 4,
  );

  // A legend on the left or right takes its column from the plot (`placeLegend`), so the labels get the width left over;
  // it gives back the top band a legend otherwise takes.
  const legendColumn = showLegend ? legendColumnWidth(style.legendPosition, seriesDefs.map((d) => d.name), theme, width) : 0;
  const categoryLayout = computeBarCategoryAxisLayout({
    labels: axisCategoryLabels,
    width: width - legendColumn,
    height,
    horizontal,
    fontFamily: theme.fontFamily,
    fontSize: BAR_AXIS_FONT_SIZE,
    yAxisLabelWidth: estimatedYAxisLabelWidth,
    showLegend: showLegend && legendColumn === 0,
  });

  const gridRight = horizontal ? (showLabels ? 48 : 24) : BAR_GRID_RIGHT_VERTICAL;

  const categoryAxis = {
    type: "category" as const,
    data: axisCategoryLabels,
    inverse: horizontal,
    axisLine: { show: true, lineStyle: { color: gridColor } },
    axisTick: { show: false },
    splitLine: { show: false },
    axisLabel: {
      color: theme.mutedText,
      fontFamily: theme.fontFamily,
      fontSize: BAR_AXIS_FONT_SIZE,
      interval: categoryLayout.interval,
      rotate: categoryLayout.rotate,
      width: categoryLayout.overflow === "none" ? undefined : categoryLayout.labelWidth,
      overflow: categoryLayout.overflow,
      ellipsis: "…",
      lineHeight: categoryLayout.lineHeight,
      hideOverlap: true,
      margin: BAR_AXIS_MARGIN,
      formatter: (value: string) => categoryLayout.formatLabel(String(value)),
    },
  };

  const valueAxis = {
    type: "value" as const,
    axisLine: { show: false },
    axisTick: { show: false },
    splitNumber: height < 200 ? 3 : 4,
    splitLine: {
      show: true,
      lineStyle: { color: gridColor, type: "solid" as const },
    },
    axisLabel: {
      color: theme.mutedText,
      fontFamily: theme.fontFamily,
      fontSize: 11,
      hideOverlap: true,
      alignMaxLabel: horizontal ? ("right" as const) : undefined,
      margin: 10,
      formatter: (val: number) => formatAxisValue(val, primaryMetricField, primaryMetricFormat),
    },
  };

  const lastInStack = new Map<string, number>();
  seriesDefs.forEach((def, i) => lastInStack.set(def.stack ?? "_", i));

  const series: BarSeriesOption[] = seriesDefs.map((def, sIdx) => {
    const mField = metricFields[def.mIdx] ?? null;
    const format = resolveMetricFormat(query.metrics[def.mIdx], mField, style);
    const color = def.color;
    const compared = def.periodLabels !== undefined;
    const isOuterStack = !stacked || lastInStack.get(def.stack ?? "_") === sIdx;
    const radius = isOuterStack
      ? horizontal
        ? ([0, 4, 4, 0] as [number, number, number, number])
        : ([4, 4, 0, 0] as [number, number, number, number])
      : 0;

    const data = rawCategories.map((_, rowIdx) => {
      const val = def.values[rowIdx] ?? null;
      const rawCat = rawCategories[rowIdx] ?? null;
      const selected = isValueSelected(rawCat, selectedValues);
      const opacity = (hasSelection ? (selected ? 1 : DIMMED_OPACITY) : 1) * (compared ? COMPARISON_OPACITY : 1);
      const tooNarrowForInsideLabel =
        stacked &&
        showLabels &&
        maxRowTotal > 0 &&
        (val === null || Math.abs(val) / maxRowTotal < (horizontal ? 0.14 : 0.16));
      return {
        value: val,
        label: tooNarrowForInsideLabel ? { show: false } : undefined,
        itemStyle: {
          color,
          opacity,
          borderRadius: radius,
          borderColor: hasSelection && selected ? selectedBorderColor : undefined,
          borderWidth: hasSelection && selected ? 1.5 : 0,
        },
      };
    });

    return {
      name: def.name,
      type: "bar",
      stack: def.stack,
      barMaxWidth: 42,
      barCategoryGap: "28%",
      cursor: clickable ? "pointer" : "default",
      itemStyle: {
        color,
        opacity: compared ? COMPARISON_OPACITY : 1,
      },
      emphasis: {
        focus: "none",
        // A comparison bar keeps its fade on hover, so it stays distinct from the current period's bar.
        itemStyle: { opacity: compared ? COMPARISON_OPACITY : 1 },
      },
      labelLayout: showLabels ? { hideOverlap: true } : undefined,
      label: showLabels && !compared
        ? {
            show: true,
            position: stacked ? "inside" : horizontal ? "right" : "top",
            color: stacked ? theme.surface : theme.mutedText,
            fontFamily: theme.fontFamily,
            fontSize: 11,
            fontWeight: stacked ? 600 : 500,
            formatter: (params: { value?: unknown }) => {
              const num = toNumericValue(params.value);
              if (num === null || num === 0) return "";
              return formatAxisValue(num, mField, format);
            },
          }
        : { show: false },
      data,
    };
  });

  const option: ChartOption = {
    animationDuration: 280,
    animationDurationUpdate: 200,
    color: palette,
    textStyle: { fontFamily: theme.fontFamily, color: theme.text },
    grid: {
      top: showLegend ? 36 : 16,
      right: gridRight,
      bottom: categoryLayout.gridBottom,
      left: BAR_GRID_LEFT,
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
          icon: "roundRect",
          textStyle: {
            color: theme.mutedText,
            fontFamily: theme.fontFamily,
            fontSize: 11,
          },
          pageTextStyle: { color: theme.mutedText },
          pageIconColor: theme.mutedText,
          pageIconInactiveColor: gridColor,
        }
      : { show: false },
    tooltip: {
      ...baseTooltipStyle(theme),
      trigger: "axis",
      axisPointer: {
        type: "shadow",
        shadowStyle: {
          color: withAlpha(theme.accent, isDarkColor(theme.surface) ? 0.1 : 0.06),
        },
      },
      formatter: (params: unknown) => {
        const items = Array.isArray(params) ? params : [params];
        const first = items[0] as { dataIndex?: number } | undefined;
        const rowIdx = typeof first?.dataIndex === "number" ? first.dataIndex : -1;
        const header =
          rowIdx >= 0 ? (fullCategoryLabels[rowIdx] ?? "") : "";
        const rowsHtml = (pivot ? items.filter((item) => hasTooltipValue(item, seriesDefs, rowIdx)) : items)
          .map((item) => {
            const p = item as {
              seriesIndex?: number;
              seriesName?: string;
              value?: unknown;
              color?: string;
            };
            const sIdx = typeof p.seriesIndex === "number" ? p.seriesIndex : 0;
            const mIdx = seriesDefs[sIdx]?.mIdx ?? sIdx;
            const mField = metricFields[mIdx] ?? null;
            const formatted = formatMetricValue(p.value, mField, resolveMetricFormat(query.metrics[mIdx], mField, style));
            const solid = typeof p.color === "string" ? p.color : (seriesDefs[sIdx]?.color ?? theme.accent);
            // The comparison period's dot is faded like its bar, so the two rows read apart.
            const dotColor = seriesDefs[sIdx]?.periodLabels ? withAlpha(solid, COMPARISON_OPACITY) : solid;
            return renderTooltipRow(
              dotColor,
              tooltipSeriesLabel(seriesDefs[sIdx], p.seriesName, rowIdx),
              formatted,
              theme,
            );
          })
          .join("");
        return renderTooltipHeader(header, theme) + rowsHtml;
      },
    },
    xAxis: horizontal ? valueAxis : categoryAxis,
    yAxis: horizontal ? categoryAxis : valueAxis,
    series,
  };
  const note = applyChartOptions(option, props, {
    stacked,
    valueAxis: horizontal ? "xAxis" : "yAxis",
    currentDefs,
    seriesNames: seriesDefs.map((d) => d.name),
    breakdown: pivot !== null,
    categoryLabels: fullCategoryLabels,
    rawCategories,
  });
  return cartesianModel({ option, categoryAxis: horizontal ? "y" : "x", rawCategories, hasDimension: dimCount > 0, currentDefs, note });
}

export function buildLineOption(props: ChartRendererProps): ChartOption {
  return buildLineModel(modelProps(props)).option;
}

export function buildLineModel(props: CartesianModelProps): CartesianChartModel {
  const { widget, result, dimensionFields, metricFields, theme, selectedValues, width, height } =
    props;
  const { style, query } = widget;
  const smooth = Boolean(style.smooth);
  const isArea = widget.type === "area";
  const area = isArea || Boolean(style.area);
  const percent = isPercentStacked(widget.type, style);
  // Lines and areas stack only with more than one series (`isLineStacked`); a 100% stacked area always does.
  const stacked = isChartStacked(widget);
  const showLabels = Boolean(style.showLabels);
  const dimCount = query.dimensions.length;
  const clickable = props.clickable && dimCount > 0;
  const metricCount = Math.max(query.metrics.length, 0);
  const d0Field = dimensionFields[0] ?? null;
  const d0Granularity = query.dimensions[0]?.granularity;
  const labels = resolveMetricLabels(props);
  const palette = resolvePalette(theme, style.color);
  const hasSelection = selectedValues.length > 0;
  const gridColor = gridLineColor(theme);

  const { pivot, policy, rawCategories, remap, blanks } = cartesianData(isArea ? "area" : "line", props);
  const fullCategoryLabels = rawCategories.map((raw) =>
    formatDimensionValue(raw, d0Field, d0Granularity, props.calendar?.fiscalYearStartMonth),
  );
  const axisCategoryLabels = rawCategories.map((raw) =>
    formatDimensionAxisValue(raw, d0Field, d0Granularity, props.calendar?.fiscalYearStartMonth),
  );

  const rowCount = rawCategories.length;
  const showSymbols = rowCount <= 16 || hasSelection || Boolean(pivot && props.contextMenuEnabled);

  type LineSeriesDef = BreakdownSeriesDef & { stack: string | undefined; dash: "solid" | "dashed" | "dotted" | number[] | undefined };
  const currentDefs: LineSeriesDef[] = pivot
    ? breakdownSeriesDefs(pivot, props, palette).map((def) => ({
        ...def,
        values: remap(def.values, def.mIdx),
        blank: blanks(def.values, def.mIdx),
        stack: stacked ? `m${def.mIdx}` : undefined,
        dash: metricCount > 1 ? METRIC_DASHES[def.mIdx % METRIC_DASHES.length] : undefined,
      }))
    : query.metrics.map((_, mIdx) => {
        const mCol = resolveColumnIndex(result.columns, `m${mIdx}`, dimCount + mIdx);
        return {
          name: labels[mIdx] ?? `Metric ${mIdx + 1}`,
          color: palette[mIdx % palette.length] ?? theme.accent,
          mIdx,
          stack: stacked ? "total" : undefined,
          dash: undefined,
          values: remap(result.rows.map((row) => toNumericValue(row[mCol])), mIdx),
          key: seriesKey(null, false),
        };
      });
  // Comparison lines are dashed copies of the current ones, stacked among themselves.
  const comparisonDefs: LineSeriesDef[] = comparisonSeriesDefs(props, currentDefs, rawCategories, pivot !== null).map((def) => ({
    ...def,
    values: fillMissing(def.values, query.metrics[def.mIdx], policy),
    blank: pivot ? def.values.map((v) => v === null) : undefined,
    stack: stacked ? `cmp:${pivot ? `m${def.mIdx}` : "total"}` : undefined,
    dash: "dashed" as const,
  }));
  const seriesDefs = [...currentDefs, ...comparisonDefs];
  // 100% stacked: each stack (the current period's, and the comparison's) is drawn as shares; the values stay for tooltips.
  const rawValues = new Map<LineSeriesDef, (number | null)[]>();
  if (percent) {
    const stacks = new Map<string, LineSeriesDef[]>();
    for (const def of seriesDefs) stacks.set(def.stack ?? "_", [...(stacks.get(def.stack ?? "_") ?? []), def]);
    for (const defs of stacks.values()) {
      const shares = percentStack(defs.map((d) => d.values));
      defs.forEach((def, i) => {
        rawValues.set(def, def.values);
        def.values = shares[i]!;
      });
    }
  }
  const showLegend = shouldShowLegend(style.showLegend, seriesDefs.length, width, height);
  const primaryMetricField = metricFields[0] ?? null;
  const primaryMetricFormat = resolveMetricFormat(query.metrics[0], primaryMetricField, style);
  const valueAxisFormat = (val: number) => (percent ? formatAxisValue(val, null, PERCENT_FORMAT) : formatAxisValue(val, primaryMetricField, primaryMetricFormat));

  // `outerBoundsMode` contains axis labels, not series data labels; with `boundaryGap: false` the last point sits on
  // the right grid edge, so its centered data label overhangs by half its width.
  let lineGridRight = 16;
  if (showLabels && rowCount > 1) {
    const labelFont = `400 10px ${theme.fontFamily}`;
    let maxLastLabelW = 0;
    for (const def of currentDefs) {
      const val = def.values[rowCount - 1] ?? null;
      if (val === null) continue;
      const mField = metricFields[def.mIdx] ?? null;
      const format = resolveMetricFormat(query.metrics[def.mIdx], mField, style);
      const text = percent ? formatAxisValue(val, null, PERCENT_FORMAT) : formatAxisValue(val, mField, format);
      maxLastLabelW = Math.max(maxLastLabelW, measureTextWidth(text, labelFont, 10));
    }
    if (maxLastLabelW > 0) lineGridRight = Math.max(16, Math.min(60, Math.ceil(maxLastLabelW / 2) + 6));
  }

  const series: LineSeriesOption[] = seriesDefs.map((def) => {
    const mField = metricFields[def.mIdx] ?? null;
    const format = resolveMetricFormat(query.metrics[def.mIdx], mField, style);
    const color = def.color;
    const compared = def.periodLabels !== undefined;

    const data = rawCategories.map((_, rowIdx) => {
      const val = def.values[rowIdx] ?? null;
      const rawCat = rawCategories[rowIdx] ?? null;
      const selected = isValueSelected(rawCat, selectedValues);
      if (!hasSelection) {
        return {
          value: val,
          symbolSize: showSymbols ? 6 : 7,
          itemStyle: { color, opacity: compared ? COMPARISON_LINE_OPACITY : 1 },
        };
      }
      return {
        value: val,
        symbolSize: selected ? 10 : rowCount > 16 ? 4 : 5,
        itemStyle: {
          color,
          opacity: selected ? 1 : DIMMED_OPACITY,
          borderColor: selected ? theme.text : undefined,
          borderWidth: selected ? 2 : 0,
        },
      };
    });

    return {
      name: def.name,
      type: "line",
      smooth: smooth ? 0.3 : false,
      connectNulls: policy === "connect",
      stack: def.stack,
      showSymbol: showSymbols,
      symbol: "circle",
      symbolSize: 6,
      cursor: clickable ? "pointer" : "default",
      lineStyle: {
        width: 2.25,
        color,
        type: def.dash,
        opacity: hasSelection ? 0.35 : compared ? COMPARISON_LINE_OPACITY : 1,
      },
      itemStyle: {
        color,
        opacity: compared ? COMPARISON_LINE_OPACITY : 1,
        borderColor: theme.surface,
        borderWidth: 1.5,
      },
      areaStyle: area && !compared
        ? {
            color: {
              type: "linear",
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              // An area chart's stacked layers are near-solid bands, so each one reads apart from the layer below it.
              colorStops: isArea && stacked
                ? [
                    { offset: 0, color: withAlpha(color, 0.62) },
                    { offset: 1, color: withAlpha(color, 0.42) },
                  ]
                : [
                    { offset: 0, color: withAlpha(color, stacked ? 0.35 : isArea ? 0.3 : 0.24) },
                    { offset: 1, color: withAlpha(color, isArea ? 0.04 : 0.02) },
                  ],
            },
            opacity: hasSelection ? 0.3 : 1,
          }
        : undefined,
      emphasis: {
        scale: 1.35,
      },
      label: showLabels && !compared
        ? {
            show: true,
            position: "top",
            color: theme.mutedText,
            fontFamily: theme.fontFamily,
            fontSize: 10,
            formatter: (params: { value?: unknown }) => {
              const num = toNumericValue(params.value);
              if (num === null) return "";
              return percent ? formatAxisValue(num, null, PERCENT_FORMAT) : formatAxisValue(num, mField, format);
            },
          }
        : { show: false },
      data,
    };
  });

  const option: ChartOption = {
    animationDuration: 300,
    animationDurationUpdate: 200,
    color: palette,
    textStyle: { fontFamily: theme.fontFamily, color: theme.text },
    grid: {
      top: showLegend ? 36 : 16,
      right: lineGridRight,
      bottom: 12,
      left: 12,
      outerBoundsMode: "same",
    },
    legend: showLegend
      ? {
          show: true,
          type: "scroll",
          top: 2,
          left: 8,
          itemWidth: 20,
          itemHeight: 10,
          itemGap: 14,
          // Hide the centre symbol so ECharts' line legend icon renders a clean line inheriting
          // each series' colour, opacity, and dash style (solid, dashed, dotted).
          itemStyle: { opacity: 0 },
          textStyle: {
            color: theme.mutedText,
            fontFamily: theme.fontFamily,
            fontSize: 11,
          },
          pageTextStyle: { color: theme.mutedText },
          pageIconColor: theme.mutedText,
          pageIconInactiveColor: gridColor,
        }
      : { show: false },
    tooltip: {
      ...baseTooltipStyle(theme),
      trigger: "axis",
      axisPointer: {
        type: "line",
        lineStyle: {
          color: withAlpha(theme.mutedText, 0.45),
          width: 1,
          type: "dashed",
        },
      },
      formatter: (params: unknown) => {
        const items = Array.isArray(params) ? params : [params];
        const first = items[0] as { dataIndex?: number } | undefined;
        const rowIdx = typeof first?.dataIndex === "number" ? first.dataIndex : -1;
        const header = rowIdx >= 0 ? (fullCategoryLabels[rowIdx] ?? "") : "";
        const rowsHtml = (pivot ? items.filter((item) => hasTooltipValue(item, seriesDefs, rowIdx)) : items)
          .map((item) => {
            const p = item as {
              seriesIndex?: number;
              seriesName?: string;
              value?: unknown;
              color?: string;
            };
            const sIdx = typeof p.seriesIndex === "number" ? p.seriesIndex : 0;
            const mIdx = seriesDefs[sIdx]?.mIdx ?? sIdx;
            const mField = metricFields[mIdx] ?? null;
            const metricFormat = resolveMetricFormat(query.metrics[mIdx], mField, style);
            const def = seriesDefs[sIdx];
            // 100% stacked: the share, then the value it is a share of ("42% · 1,234").
            const formatted = percent && def
              ? [formatMetricValue(p.value, null, PERCENT_FORMAT), formatMetricValue(rawValues.get(def)?.[rowIdx], mField, metricFormat)].filter(Boolean).join(" · ")
              : formatMetricValue(p.value, mField, metricFormat);
            const solid = typeof p.color === "string" ? p.color : (seriesDefs[sIdx]?.color ?? theme.accent);
            // The comparison period's dot is faded like its line, so the two rows read apart.
            const dotColor = seriesDefs[sIdx]?.periodLabels ? withAlpha(solid, COMPARISON_LINE_OPACITY) : solid;
            return renderTooltipRow(
              dotColor,
              tooltipSeriesLabel(seriesDefs[sIdx], p.seriesName, rowIdx),
              formatted,
              theme,
            );
          })
          .join("");
        return renderTooltipHeader(header, theme) + rowsHtml;
      },
    },
    xAxis: {
      type: "category",
      boundaryGap: rowCount <= 1,
      data: axisCategoryLabels,
      axisLine: { show: true, lineStyle: { color: gridColor } },
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: {
        color: theme.mutedText,
        fontFamily: theme.fontFamily,
        fontSize: 11,
        hideOverlap: true,
        margin: 10,
        formatter: (value: string) => truncateLabel(String(value), 16),
      },
    },
    yAxis: {
      type: "value",
      axisLine: { show: false },
      axisTick: { show: false },
      splitNumber: height < 200 ? 3 : 4,
      ...(percent ? { min: 0, max: 1, interval: height < 200 ? 0.5 : 0.25 } : {}),
      splitLine: {
        show: true,
        lineStyle: { color: gridColor, type: "solid" },
      },
      axisLabel: {
        color: theme.mutedText,
        fontFamily: theme.fontFamily,
        fontSize: 11,
        hideOverlap: true,
        margin: 10,
        formatter: valueAxisFormat,
      },
    },
    series,
  };
  const note = applyChartOptions(option, props, {
    stacked,
    percent,
    valueAxis: "yAxis",
    currentDefs,
    seriesNames: seriesDefs.map((d) => d.name),
    breakdown: pivot !== null,
    categoryLabels: fullCategoryLabels,
    rawCategories,
  });
  return cartesianModel({ option, categoryAxis: "x", rawCategories, hasDimension: dimCount > 0, currentDefs, note });
}

export type PieSlice = {
  name: string;
  rawValue: ScalarValue;
  value: number;
  isOther: boolean;
};

export function preparePieSlices(props: Pick<ChartRendererProps, "widget" | "result" | "dimensionFields" | "calendar">): PieSlice[] {
  const { widget, result, dimensionFields } = props;
  const dimCount = widget.query.dimensions.length;
  const d0Field = dimensionFields[0] ?? null;
  const d0Granularity = widget.query.dimensions[0]?.granularity;
  const d0Col = resolveColumnIndex(result.columns, "d0", 0);
  const m0Col = resolveColumnIndex(result.columns, "m0", dimCount);
  // The pie query already sums the slices past Max slices into one row flagged `other`.
  const otherCol = result.columns.indexOf(PIE_OTHER_COLUMN);

  const items: PieSlice[] = [];
  let otherSum = 0;
  for (let i = 0; i < result.rows.length; i++) {
    const row = result.rows[i]!;
    const num = toNumericValue(row[m0Col]);
    if (num === null || num <= 0) continue;
    if (otherCol >= 0 && row[otherCol] === true) {
      otherSum += num;
      continue;
    }
    const rawValue = dimCount > 0 ? (row[d0Col] as ScalarValue) : null;
    items.push({
      name: formatDimensionValue(rawValue, d0Field, d0Granularity, props.calendar?.fiscalYearStartMonth),
      rawValue,
      value: num,
      isOther: false,
    });
  }

  const maxSlices = pieMaxSlices(widget.query.limit);
  const otherSlice = (value: number): PieSlice => ({ name: "Other", rawValue: null, value, isOther: true });
  if (items.length <= maxSlices) {
    return otherSum > 0 ? [...items, otherSlice(otherSum)] : items;
  }

  // A result with every category (from a query that didn't cap the slices itself).
  const sorted = [...items].sort((a, b) => b.value - a.value);
  const top = sorted.slice(0, maxSlices);
  for (let i = maxSlices; i < sorted.length; i++) {
    otherSum += sorted[i]!.value;
  }

  if (otherSum > 0) top.push(otherSlice(otherSum));

  return top;
}

export type PieLegendPosition = "right" | "left" | "bottom" | "top" | "none";

export type PieLayout = {
  legendPosition: PieLegendPosition;
  legendScroll: boolean;
  legendRows: number;
  legendWidth: number;
  legendItemGap: number;
  legendTextWidth: number;
  cx: number;
  cy: number;
  outerRadius: number;
  innerRadius: number;
  showDonutTotal: boolean;
  donutValueFontSize: number;
  donutSubFontSize: number;
  donutItemGap: number;
  donutTitleLeft: number;
  donutTitleTop: number;
  // ECharts keeps outside labels inside the series box (truncating them), so this box stops labels running into the
  // legend.
  plotBox: { left: number; top: number; width: number; height: number };
  legendTable?: { nameWidth: number; valueWidth: number; shareWidth: number; names: string[] };
};

export function computePieLayout(params: {
  width: number;
  height: number;
  sliceNames: string[];
  showLegendOption: boolean | undefined;
  donut: boolean;
  showLabels: boolean;
  totalText: string;
  hasPositiveTotal: boolean;
  fontFamily: string;
  /** The author's legend position; omitted = fit it beside the pie when wide enough, else below. */
  preferred?: LegendPosition;
  labelsInside?: boolean;
  legendTable?: { values: string[]; shares: string[] };
}): PieLayout {
  const {
    width,
    height,
    sliceNames,
    showLegendOption,
    donut,
    totalText,
    hasPositiveTotal,
    fontFamily,
    preferred,
    labelsInside,
    legendTable,
  } = params;
  const showLabels = params.showLabels && !labelsInside;

  const safeW = Math.max(100, width);
  const safeH = Math.max(100, height);
  const legendFont = `400 11px ${fontFamily}`;
  const truncatedNames = sliceNames.map((n) => truncateLabel(n, PIE_LEGEND_MAX_CHARS));

  const wantsLegend =
    showLegendOption === false
      ? false
      : sliceNames.length > 0 && safeW >= 190 && safeH >= 130;

  let legendPosition: PieLegendPosition = "none";
  let legendScroll = false;
  let legendRows = 0;
  let legendWidth = 0;
  let legendItemGap = 8;
  let legendTextWidth = 0;
  let cx = Math.round(safeW / 2);
  let cy = Math.round(safeH / 2);
  let outerRadius = Math.max(
    24,
    Math.floor(Math.min(safeW - 12, safeH - 12) * (showLabels ? 0.35 : 0.44)),
  );
  let plotBox = { left: 0, top: 0, width: safeW, height: safeH };
  let legendTableLayout: PieLayout["legendTable"];

  if (wantsLegend) {
    const maxLabelW = truncatedNames.reduce(
      (max, name) => Math.max(max, Math.ceil(measureTextWidth(name, legendFont, 11) * 1.04)),
      0,
    );
    // A table legend: value and share columns at their widest, the name column taking what is left (up to 55% of the
    // card for the whole table), names cut to fit it.
    let table: PieLayout["legendTable"];
    if (legendTable) {
      const tableFont = `400 ${PIE_TABLE_FONT_SIZE}px ${fontFamily}`;
      const shareFont = `600 ${PIE_TABLE_FONT_SIZE}px ${fontFamily}`;
      const widest = (texts: string[], font: string) =>
        Math.ceil(texts.reduce((max, t) => Math.max(max, measureTextWidth(t, font, PIE_TABLE_FONT_SIZE)), 0) * 1.04);
      const valueWidth = widest(legendTable.values, tableFont);
      const shareWidth = Math.max(widest(legendTable.shares, shareFont), widest(["100%"], shareFont));
      const fixed = PIE_TABLE_ICON + 2 * PIE_TABLE_COLUMN_GAP + valueWidth + shareWidth;
      const nameWidth = Math.max(60, Math.min(Math.ceil(widest(sliceNames, tableFont) * PIE_TABLE_NAME_SAFETY), Math.floor(safeW * 0.55) - fixed));
      // Names are cut against a measure with a safety margin, so a font a little wider than measured still never reaches
      // the value column.
      const measure = (t: string) => measureTextWidth(t, tableFont, PIE_TABLE_FONT_SIZE) * 1.04 * PIE_TABLE_NAME_SAFETY;
      table = { nameWidth, valueWidth, shareWidth, names: sliceNames.map((n) => truncateLabelToWidth(n, nameWidth, measure)) };
    }
    const sideColW = table
      ? PIE_TABLE_ICON + table.nameWidth + 2 * PIE_TABLE_COLUMN_GAP + table.valueWidth + table.shareWidth
      : Math.ceil(Math.min(safeW * 0.4, Math.max(76, maxLabelW + 22)));
    const sidePieAreaW = safeW - sideColW - 16;
    const side = preferred === "left" || preferred === "right";
    // An explicit side position only needs room for the pie; automatic placement also wants a wide card.
    const canSideLegend = side
      ? sidePieAreaW >= 120
      : preferred === undefined && safeW >= safeH * 1.25 && safeW >= 300 && sidePieAreaW >= 120;

    if (canSideLegend) {
      legendPosition = preferred === "left" ? "left" : "right";
      legendWidth = sideColW;
      legendItemGap = sliceNames.length > 8 ? 6 : 8;
      if (table) {
        legendTableLayout = table;
        legendItemGap = 8;
      }
      const rowH = table ? PIE_TABLE_FONT_SIZE + 2 : 12;
      const neededH = sliceNames.length * rowH + Math.max(0, sliceNames.length - 1) * legendItemGap;
      legendScroll = neededH > safeH - 16;
      legendRows = sliceNames.length;
      cx = legendPosition === "left" ? Math.round(safeW - (sidePieAreaW / 2 + 6)) : Math.round(sidePieAreaW / 2 + 6);
      cy = Math.round(safeH / 2);
      // The legend column sits 8px from the edge and is `sideColW` wide; leave a 4px gap before it.
      plotBox = legendPosition === "left"
        ? { left: sideColW + 12, top: 0, width: safeW - sideColW - 12, height: safeH }
        : { left: 0, top: 0, width: safeW - sideColW - 12, height: safeH };
      outerRadius = Math.max(
        24,
        Math.floor(Math.min(sidePieAreaW, safeH - 12) * (showLabels ? 0.34 : 0.44)),
      );
    } else {
      const availLegendW = Math.max(120, safeW - 12);
      const bottomItemGap = 10;
      const iconPlusGap = 15; // 8px circle + 5px gap + 2px rounding buffer
      // Every item takes the widest label's width, so wrapped rows line up in columns.
      const textW = truncatedNames.reduce(
        (max, name) => Math.max(max, Math.ceil(measureTextWidth(name, legendFont, 11) * 1.05)),
        0,
      );
      const itemW = iconPlusGap + textW;
      const perRow = Math.max(1, Math.min(truncatedNames.length, Math.floor((availLegendW + bottomItemGap) / (itemW + bottomItemGap))));
      const rows = Math.ceil(truncatedNames.length / perRow);
      // ECharts horizontal plain legend uses `itemGap` between wrapped rows as well.
      const legendH = rows * 13 + Math.max(0, rows - 1) * bottomItemGap + 10;
      const pieAreaH = safeH - legendH - 6;

      if (pieAreaH >= 76 || showLegendOption === true) {
        legendPosition = preferred === "top" ? "top" : "bottom";
        legendScroll = false;
        legendRows = rows;
        legendWidth = perRow * itemW + (perRow - 1) * bottomItemGap;
        legendTextWidth = textW;
        legendItemGap = bottomItemGap;
        const clampedPieH = Math.max(56, pieAreaH);
        cx = Math.round(safeW / 2);
        cy = legendPosition === "top" ? Math.round(safeH - (clampedPieH / 2 + 4)) : Math.round(clampedPieH / 2 + 4);
        const bandH = Math.min(safeH - 56, legendH + 4);
        plotBox = legendPosition === "top"
          ? { left: 0, top: bandH, width: safeW, height: safeH - bandH }
          : { left: 0, top: 0, width: safeW, height: safeH - bandH };
        outerRadius = Math.max(
          24,
          Math.floor(Math.min(safeW - 12, clampedPieH) * (showLabels ? 0.34 : 0.45)),
        );
      }
    }
  }

  if (showLabels && sliceNames.length > 0) {
    // Shrink the pie so the widest outside label fits beside it inside the plot box. Below a floor, keep the pie
    // readable and let ECharts truncate the labels to the box instead.
    const labelFont = `400 11px ${fontFamily}`;
    const widestLabel = sliceNames.reduce(
      (max, name) => Math.max(max, measureTextWidth(pieLabelText(name, "100%"), labelFont, 11)),
      0,
    );
    const labelRoom = PIE_LABEL_LINE_LENGTH + PIE_LABEL_LINE_LENGTH2 + PIE_LABEL_TEXT_GAP + PIE_LABEL_BLEED + Math.ceil(widestLabel * 1.04);
    const halfW = Math.min(cx - plotBox.left, plotBox.left + plotBox.width - cx);
    const fits = Math.floor(halfW - labelRoom);
    const floor = Math.floor(Math.min(plotBox.width, plotBox.height) * 0.22);
    outerRadius = Math.max(24, Math.min(outerRadius, Math.max(fits, floor)));
  }

  const innerRadius = donut ? Math.round(outerRadius * (showLabels ? 0.64 : 0.63)) : 0;
  const showDonutTotal = donut && hasPositiveTotal && innerRadius >= 30;

  let donutValueFontSize = Math.round(Math.max(12, Math.min(24, innerRadius * 0.36)));
  if (showDonutTotal && totalText.length > 0) {
    const holeAvailW = innerRadius * 1.62;
    const measured = measureTextWidth(
      totalText,
      `700 ${donutValueFontSize}px ${fontFamily}`,
      donutValueFontSize,
      { bold: true, tabularNums: true },
    );
    if (measured > holeAvailW && measured > 0) {
      donutValueFontSize = Math.max(11, Math.floor(donutValueFontSize * (holeAvailW / measured)));
    }
  }
  const donutSubFontSize = Math.round(Math.max(9, Math.min(13, innerRadius * 0.21)));
  const donutItemGap = Math.round(Math.max(6, Math.min(11, innerRadius * 0.16)));
  const titleBlockH = donutValueFontSize + donutItemGap + donutSubFontSize;

  return {
    legendPosition,
    legendScroll,
    legendRows,
    legendWidth,
    legendItemGap,
    legendTextWidth,
    cx,
    cy,
    outerRadius,
    innerRadius,
    showDonutTotal,
    donutValueFontSize,
    donutSubFontSize,
    donutItemGap,
    donutTitleLeft: cx,
    donutTitleTop: Math.round(cy - titleBlockH / 2),
    plotBox,
    ...(legendTableLayout && { legendTable: legendTableLayout }),
  };
}

export function buildPieOption(props: ChartRendererProps): ChartOption {
  const { widget, metricFields, theme, selectedValues, width, height } = props;
  const { style } = widget;
  const donut = Boolean(style.donut);
  const showLabels = Boolean(style.showLabels);
  const labelsInside = showLabels && style.pieLabelPosition === "inside";
  const clickable = Boolean(props.onElementClick) && widget.query.dimensions.length > 0;

  const m0Field = metricFields[0] ?? null;
  const format = resolveMetricFormat(widget.query.metrics[0], m0Field, style);
  const labels = resolveMetricLabels(props);
  const m0Label = labels[0] ?? "Value";
  const palette = resolvePalette(theme, style.color);
  const hasSelection = selectedValues.length > 0;
  const darkSurface = isDarkColor(theme.surface);
  const selectedBorderColor = withAlpha(theme.text, darkSurface ? 0.9 : 0.8);
  const slices = preparePieSlices(props);
  const total = slices.reduce((acc, s) => acc + s.value, 0);
  const totalText = total > 0 ? formatAxisValue(total, m0Field, format) : "";

  const layout = computePieLayout({
    width,
    height,
    sliceNames: slices.map((s) => s.name),
    showLegendOption: style.showLegend,
    donut,
    showLabels,
    totalText,
    hasPositiveTotal: total > 0,
    fontFamily: theme.fontFamily,
    preferred: style.legendPosition,
    labelsInside,
    ...(style.pieLegendTable && {
      legendTable: {
        values: slices.map((s) => formatAxisValue(s.value, m0Field, format)),
        shares: slices.map((s) => pieShareText(s.value, total)),
      },
    }),
  });
  const table = layout.legendTable;
  const sliceIndex = new Map<string, number>();
  slices.forEach((s, i) => {
    if (!sliceIndex.has(s.name)) sliceIndex.set(s.name, i);
  });

  // Inside labels: a slice shows its share only where the ring is thick enough and its arc (at mid-ring) is longer
  // than the text.
  const insideFont = `700 11px ${theme.fontFamily}`;
  const midRadius = (layout.innerRadius + layout.outerRadius) / 2;
  const ringThick = layout.outerRadius - layout.innerRadius >= PIE_INSIDE_MIN_THICKNESS;
  const fitsInside = (value: number) => {
    if (!ringThick || !(total > 0)) return false;
    const arc = 2 * Math.PI * midRadius * (value / total);
    return arc >= measureTextWidth(pieShareText(value, total), insideFont, 11) + PIE_INSIDE_ARC_PADDING;
  };

  const otherColor = withAlpha(theme.mutedText, 0.45);
  // White on the slice when it reads well (3:1 suits short bold text), else near-black; "Other" is see-through grey, so
  // it takes the theme's text colour.
  const insideLabelColor = (sliceColor: string | null) =>
    sliceColor === null ? theme.text : (contrastRatio("#ffffff", sliceColor) ?? 0) >= 3 ? "#ffffff" : "#111827";
  const gridColor = gridLineColor(theme);

  const data = slices.map((slice, idx) => {
    const selected = !slice.isOther && isValueSelected(slice.rawValue, selectedValues);
    const opacity = hasSelection ? (selected ? 1 : DIMMED_OPACITY) : 1;
    const color = slice.isOther ? otherColor : (palette[idx % palette.length] ?? theme.accent);
    return {
      name: slice.name,
      value: slice.value,
      ...(labelsInside && {
        label: fitsInside(slice.value) ? { show: true, color: insideLabelColor(slice.isOther ? null : color) } : { show: false },
      }),
      selected,
      cursor: clickable && !slice.isOther ? "pointer" : "default",
      itemStyle: {
        color,
        opacity,
        borderColor: hasSelection && selected ? selectedBorderColor : theme.surface,
        borderWidth: hasSelection && selected ? 2.5 : 2,
        borderRadius: donut ? 4 : 2,
        shadowBlur: hasSelection && selected ? 10 : 0,
        shadowColor:
          hasSelection && selected
            ? withAlpha(theme.text, darkSurface ? 0.35 : 0.2)
            : "transparent",
      },
    };
  });

  const series: PieSeriesOption = {
    name: m0Label,
    type: "pie",
    // The series box excludes the legend, so ECharts keeps (and truncates) outside labels clear of it. A pixel
    // `center` is measured from the box's corner.
    left: layout.plotBox.left,
    top: layout.plotBox.top,
    width: layout.plotBox.width,
    height: layout.plotBox.height,
    radius: [layout.innerRadius, layout.outerRadius],
    center: [layout.cx - layout.plotBox.left, layout.cy - layout.plotBox.top],
    cursor: clickable ? "pointer" : "default",
    selectedMode: false, // selection is controlled exclusively via props.selectedValues
    selectedOffset: 8,
    avoidLabelOverlap: true,
    label: labelsInside
      ? {
          show: true,
          position: "inside",
          fontFamily: theme.fontFamily,
          fontSize: 11,
          fontWeight: 700,
          formatter: (params: { value?: unknown }) => (typeof params.value === "number" ? pieShareText(params.value, total) : ""),
        }
      : showLabels
      ? {
          show: true,
          color: theme.text,
          fontFamily: theme.fontFamily,
          fontSize: 11,
          formatter: (params: { name?: string; percent?: number }) => {
            const pct = typeof params.percent === "number" ? `${Math.round(params.percent)}%` : "";
            return pieLabelText(params.name ?? "", pct);
          },
        }
      : { show: false },
    labelLine: showLabels && !labelsInside
      ? {
          show: true,
          length: PIE_LABEL_LINE_LENGTH,
          length2: PIE_LABEL_LINE_LENGTH2,
          lineStyle: { color: withAlpha(theme.mutedText, 0.5) },
        }
      : { show: false },
    emphasis: {
      scale: true,
      scaleSize: 4,
    },
    data,
  };

  return {
    animationDuration: 300,
    animationDurationUpdate: 200,
    color: palette,
    textStyle: { fontFamily: theme.fontFamily, color: theme.text },
    title: layout.showDonutTotal
      ? {
          text: totalText,
          subtext: "Total",
          left: layout.donutTitleLeft,
          top: layout.donutTitleTop,
          padding: 0,
          textAlign: "center",
          textVerticalAlign: "top",
          itemGap: layout.donutItemGap,
          textStyle: {
            color: theme.text,
            fontFamily: theme.fontFamily,
            fontSize: layout.donutValueFontSize,
            lineHeight: layout.donutValueFontSize,
            fontWeight: 700,
          },
          subtextStyle: {
            color: theme.mutedText,
            fontFamily: theme.fontFamily,
            fontSize: layout.donutSubFontSize,
            lineHeight: layout.donutSubFontSize,
            fontWeight: 500,
          },
        }
      : undefined,
    legend:
      layout.legendPosition === "right" || layout.legendPosition === "left"
        ? {
            show: true,
            type: layout.legendScroll ? "scroll" : "plain",
            orient: "vertical",
            [layout.legendPosition]: 8,
            top: "middle",
            itemWidth: 8,
            itemHeight: 8,
            itemGap: layout.legendItemGap,
            icon: "circle",
            ...(table
              ? {
                  textStyle: {
                    fontFamily: theme.fontFamily,
                    rich: {
                      n: { width: table.nameWidth, fontSize: PIE_TABLE_FONT_SIZE, color: theme.text },
                      v: { width: table.valueWidth + PIE_TABLE_COLUMN_GAP, align: "right", fontSize: PIE_TABLE_FONT_SIZE, color: theme.mutedText },
                      p: { width: table.shareWidth + PIE_TABLE_COLUMN_GAP, align: "right", fontSize: PIE_TABLE_FONT_SIZE, fontWeight: 600, color: theme.text },
                    },
                  },
                  // One row per slice: name, value and share in fixed-width columns. Braces would end a rich-text run.
                  formatter: (name: string) => {
                    const i = sliceIndex.get(name);
                    if (i === undefined) return name;
                    const slice = slices[i]!;
                    const cell = (text: string) => text.replace(/[{}|]/g, "");
                    return `{n|${cell(table.names[i] ?? name)}}{v|${cell(formatAxisValue(slice.value, m0Field, format))}}{p|${pieShareText(slice.value, total)}}`;
                  },
                }
              : {
                  textStyle: {
                    color: theme.mutedText,
                    fontFamily: theme.fontFamily,
                    fontSize: 11,
                  },
                  formatter: (name: string) => truncateLabel(name, PIE_LEGEND_MAX_CHARS),
                }),
            pageTextStyle: { color: theme.mutedText },
            pageIconColor: theme.mutedText,
            pageIconInactiveColor: gridColor,
          }
        : layout.legendPosition === "bottom" || layout.legendPosition === "top"
          ? {
              show: true,
              type: "plain",
              orient: "horizontal",
              [layout.legendPosition]: 4,
              left: "center",
              width: layout.legendWidth,
              itemWidth: 8,
              itemHeight: 8,
              itemGap: layout.legendItemGap,
              icon: "circle",
              textStyle: {
                color: theme.mutedText,
                fontFamily: theme.fontFamily,
                fontSize: 11,
                // ECharts sizes a legend item by its drawn text, so `width` only counts once a background box is drawn.
                // Equal items make wrapped rows line up in columns.
                width: layout.legendTextWidth,
                backgroundColor: "transparent",
              },
              formatter: (name: string) => truncateLabel(name, PIE_LEGEND_MAX_CHARS),
            }
          : { show: false },
    tooltip: {
      ...baseTooltipStyle(theme),
      trigger: "item",
      formatter: (params: unknown) => {
        const p = params as {
          dataIndex?: number;
          name?: string;
          value?: unknown;
          percent?: number;
          color?: string;
        };
        const formattedVal = formatMetricValue(p.value, m0Field, format);
        const pct = typeof p.percent === "number" ? `${p.percent.toFixed(1)}%` : "";
        const dotColor = typeof p.color === "string" ? p.color : theme.accent;
        return (
          `<div style="font-weight:600;margin-bottom:4px;color:${escapeHtml(theme.text)};">${escapeHtml(p.name ?? "")}</div>` +
          renderTooltipRow(dotColor, m0Label, `${formattedVal} (${pct})`, theme)
        );
      },
    },
    series: [series],
  };
}
