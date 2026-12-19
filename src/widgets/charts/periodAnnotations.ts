import type { CalendarSettings, Granularity, NamedPeriod, PeriodAnnotations, ScalarValue, Theme } from "../../document/types";
import { addDays, bucketStart, isIsoDate, toIsoDate } from "../../query/calendar";
import { isDarkColor, withAlpha } from "./color";
import type { ECharts } from "echarts/core";
import type { ChartOption } from "./EChart";
import { measureTextWidth } from "./measure";
import { nextBucket } from "./missingData";
import { escapeHtml } from "./options";

export type ResolvedPeriodAnnotation = {
  period: NamedPeriod;
  kind: "band" | "line";
  startIdx: number;
  endIdx: number;
  color: string;
};

export type PeriodAnnotationInput = {
  option: ChartOption;
  setting: PeriodAnnotations | undefined;
  namedPeriods: readonly NamedPeriod[] | undefined;
  rawCategories: readonly ScalarValue[];
  isDateDimension: boolean;
  granularity: Granularity | undefined;
  calendar: Partial<CalendarSettings> | undefined;
  categoryAxis: "xAxis" | "yAxis";
  /** True when data labels can extend past the plot edge (top on vertical charts, right on horizontal bars). */
  hasOuterDataLabels?: boolean;
  theme: Theme;
  width: number;
  height: number;
};

const LABEL_FONT_SIZE = 10;
const LABEL_HEADER_BAND = 20;
const MIN_PLOT_AFTER_LABELS = 80;
const HORIZONTAL_LABEL_GAP = 8;
const VERTICAL_LABEL_HEIGHT = 16;
const VERTICAL_LABEL_GAP = 4;

const DATE_FMT_WITH_YEAR = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const DATE_FMT_NO_YEAR = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

export function formatPeriodDates(from: string, to: string): string {
  const start = new Date(`${from}T00:00:00Z`);
  if (from === to) return DATE_FMT_WITH_YEAR.format(start);
  const end = new Date(`${to}T00:00:00Z`);
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  if (sameYear) {
    return `${DATE_FMT_NO_YEAR.format(start)} – ${DATE_FMT_WITH_YEAR.format(end)}`;
  }
  return `${DATE_FMT_WITH_YEAR.format(start)} – ${DATE_FMT_WITH_YEAR.format(end)}`;
}

function pickSelectedPeriods(
  setting: PeriodAnnotations | undefined,
  namedPeriods: readonly NamedPeriod[] | undefined,
): NamedPeriod[] {
  if (!setting || !namedPeriods || namedPeriods.length === 0) return [];
  const allowed = setting === "all" ? null : new Set(setting);
  if (allowed && allowed.size === 0) return [];
  return namedPeriods.filter((p) => (!allowed || allowed.has(p.id)) && isIsoDate(p.from) && isIsoDate(p.to) && p.from <= p.to);
}

type DateSpan = { from: string; to: string };

function categoryDateSpans(
  rawCategories: readonly ScalarValue[],
  granularity: Granularity | undefined,
  calendar: Partial<CalendarSettings> | undefined,
): (DateSpan | null)[] | null {
  const g: Granularity = granularity ?? "day";
  const spans: (DateSpan | null)[] = [];
  const datedStarts: string[] = [];
  let sawBlank = false;
  for (const raw of rawCategories) {
    const iso = toIsoDate(raw);
    if (!iso || !isIsoDate(iso)) {
      spans.push(null);
      sawBlank = true;
      continue;
    }
    // A blank between dates means the axis isn't a timeline (sorted by a metric), as in fillDateGaps.
    if (sawBlank) return null;
    const from = bucketStart(iso, g, calendar);
    const to = g === "day" ? from : addDays(nextBucket(from, g), -1);
    spans.push({ from, to });
    datedStarts.push(from);
  }
  if (datedStarts.length === 0) return null;
  let ascending = true;
  let descending = true;
  for (let i = 1; i < datedStarts.length; i++) {
    if (datedStarts[i]! < datedStarts[i - 1]!) ascending = false;
    if (datedStarts[i]! > datedStarts[i - 1]!) descending = false;
  }
  if (!ascending && !descending) return null;
  return spans;
}

export function resolvePeriodAnnotations({
  setting,
  namedPeriods,
  rawCategories,
  isDateDimension,
  granularity,
  calendar,
  slotBands,
  theme,
}: {
  setting: PeriodAnnotations | undefined;
  namedPeriods: readonly NamedPeriod[] | undefined;
  rawCategories: readonly ScalarValue[];
  isDateDimension: boolean;
  granularity: Granularity | undefined;
  calendar: Partial<CalendarSettings> | undefined;
  /** True on boundaryGap axes (bar, combo, single-point line), where each category occupies a full [i, i + 1] slot. */
  slotBands: boolean;
  theme: Theme;
}): ResolvedPeriodAnnotation[] {
  if (!isDateDimension || rawCategories.length === 0) return [];
  const chosen = pickSelectedPeriods(setting, namedPeriods);
  if (chosen.length === 0) return [];
  const spans = categoryDateSpans(rawCategories, granularity, calendar);
  if (!spans) return [];

  const color = theme.mutedText;
  const resolved: ResolvedPeriodAnnotation[] = [];
  for (const period of chosen) {
    let startIdx = -1;
    let endIdx = -1;
    for (let i = 0; i < spans.length; i++) {
      const span = spans[i];
      if (!span) continue;
      if (span.from <= period.to && span.to >= period.from) {
        if (startIdx === -1) startIdx = i;
        endIdx = i;
      }
    }
    if (startIdx === -1) continue;
    const isSingleDay = period.from === period.to;
    // On a point axis (no boundaryGap), a band with startIdx === endIdx has zero width; fall back to a marker line.
    const kind: "band" | "line" = isSingleDay || (startIdx === endIdx && !slotBands) ? "line" : "band";
    resolved.push({ period, kind, startIdx, endIdx, color });
  }
  return resolved;
}

function fitLabel(text: string, maxWidthPx: number, measure: (s: string) => number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length === 0 || measure(clean) <= maxWidthPx) return clean;
  const ellipsis = "…";
  if (measure(ellipsis) > maxWidthPx) return ellipsis;
  let lo = 1;
  let hi = clean.length - 1;
  let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = `${clean.slice(0, mid).trimEnd() || clean.slice(0, mid)}${ellipsis}`;
    if (measure(candidate) <= maxWidthPx) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return `${clean.slice(0, best).trimEnd() || clean.slice(0, best)}${ellipsis}`;
}

function overlaps(intervals: readonly [number, number][], lo: number, hi: number, gap: number): boolean {
  return intervals.some(([a, b]) => lo < b + gap && hi > a - gap);
}

function annotationLabel({
  show,
  horizontal,
  position,
  distance,
  align,
  text,
  color,
  theme,
}: {
  show: boolean;
  horizontal: boolean;
  position: "top" | "end" | "right";
  distance: number;
  align: "left" | "center" | "right";
  text: string;
  color: string;
  theme: Theme;
}): Record<string, unknown> {
  if (!show) return { show: false };
  return {
    show: true,
    position,
    distance,
    align: horizontal ? "left" : align,
    // A string formatter is an ECharts template: "{c}" in a period name would be substituted.
    formatter: () => text,
    color,
    fontFamily: theme.fontFamily,
    fontSize: LABEL_FONT_SIZE,
    fontWeight: 600,
    ...(!horizontal && { textBorderColor: theme.surface, textBorderWidth: 2 }),
  };
}

function renderAnnotationTooltip(hits: readonly ResolvedPeriodAnnotation[], theme: Theme): string {
  const rows = hits
    .map((h) => {
      const swatch =
        h.kind === "line"
          ? `<span style="display:inline-block;width:2px;height:10px;border-radius:1px;background:${escapeHtml(h.color)};margin-right:7px;flex-shrink:0;"></span>`
          : `<span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${escapeHtml(withAlpha(h.color, 0.2))};border:1px solid ${escapeHtml(withAlpha(h.color, 0.65))};margin-right:7px;flex-shrink:0;"></span>`;
      return (
        `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:11px;">` +
        `<span style="display:flex;align-items:center;font-weight:500;color:${escapeHtml(theme.text)};">${swatch}${escapeHtml(h.period.name)}</span>` +
        `<span style="color:${escapeHtml(theme.mutedText)};font-variant-numeric:tabular-nums;white-space:nowrap;">${escapeHtml(formatPeriodDates(h.period.from, h.period.to))}</span>` +
        `</div>`
      );
    })
    .join("");
  return `<div style="margin-top:6px;padding-top:5px;border-top:1px solid ${escapeHtml(theme.border)};display:flex;flex-direction:column;gap:2px;">${rows}</div>`;
}

type LabelFallback = { crossAxis: "xAxis" | "yAxis"; crossAxisIndex: number; patch: Record<string, unknown> };
const labelFallbacks = new WeakMap<object, LabelFallback>();

/**
 * Hides the canvas period labels and gives their strip back to the plot when, as ECharts laid it out, the plot left over
 * is too small to read. Call after every setOption and resize; returns whether the labels were hidden.
 */
export function fitPeriodLabels(chart: Pick<ECharts, "convertToPixel" | "setOption">, option: object): boolean {
  const fallback = labelFallbacks.get(option);
  if (!fallback) return false;
  const finder = { [`${fallback.crossAxis}Index`]: fallback.crossAxisIndex };
  const plotSize = Math.abs(chart.convertToPixel(finder, 1) - chart.convertToPixel(finder, 0));
  if (!(plotSize < MIN_PLOT_AFTER_LABELS)) return false;
  chart.setOption(fallback.patch);
  return true;
}

type SeriesObj = Record<string, unknown> & {
  type?: string;
  name?: unknown;
  yAxisIndex?: unknown;
};

type AxisObj = Record<string, unknown> & {
  boundaryGap?: boolean;
};

export function addPeriodAnnotations(input: PeriodAnnotationInput): void {
  const {
    option,
    setting,
    namedPeriods,
    rawCategories,
    isDateDimension,
    granularity,
    calendar,
    categoryAxis,
    hasOuterDataLabels = false,
    theme,
    width,
    height,
  } = input;

  const o = option as Record<string, unknown> & {
    series?: SeriesObj[];
    grid?: { top?: number; right?: number; bottom?: number; left?: number };
    legend?: Record<string, unknown>;
    tooltip?: { formatter?: (params: unknown) => string } & Record<string, unknown>;
  };
  const series = o.series;
  if (!series || series.length === 0) return;

  const horizontal = categoryAxis === "yAxis";
  const catAxisRaw = o[categoryAxis];
  const catAxis: AxisObj | undefined = Array.isArray(catAxisRaw) ? (catAxisRaw[0] as AxisObj | undefined) : (catAxisRaw as AxisObj | undefined);
  const boundaryGap = catAxis?.boundaryGap !== false;

  const annotations = resolvePeriodAnnotations({
    setting,
    namedPeriods,
    rawCategories,
    isDateDimension,
    granularity,
    calendar,
    slotBands: boundaryGap,
    theme,
  });
  if (annotations.length === 0) return;

  const darkSurface = isDarkColor(theme.surface);
  const n = rawCategories.length;
  const grid = { ...(o.grid ?? {}) };
  const labelFont = `600 ${LABEL_FONT_SIZE}px ${theme.fontFamily}`;
  const measure = (text: string) => measureTextWidth(text, labelFont, LABEL_FONT_SIZE) * 1.05;

  const areaEntries: [Record<string, unknown>, Record<string, unknown>][] = [];
  const lineEntries: Record<string, unknown>[] = [];
  const placedLabels: [number, number][] = [];
  let anyTopLabelShown = false;
  let maxRightLabelW = 0;

  const estPlotW = Math.max(80, width - ((grid.left ?? 12) + 44) - (grid.right ?? 16));
  const estPlotH = Math.max(60, height - (grid.top ?? 16) - (grid.bottom ?? 12) - 24);
  const canShowCanvasLabels = horizontal ? height >= 100 && width >= 300 : height >= 110;
  const topLabelDistance = hasOuterDataLabels ? 14 : 5;
  const topHeaderBand = hasOuterDataLabels ? 28 : LABEL_HEADER_BAND;
  const rightLabelDistance = hasOuterDataLabels ? 38 : 8;

  for (const ann of annotations) {
    let showLabel = false;
    let labelText = "";
    let align: "left" | "center" | "right" = "center";

    if (canShowCanvasLabels) {
      if (!horizontal) {
        const spanRatio = boundaryGap
          ? (ann.endIdx - ann.startIdx + 1) / n
          : n > 1
            ? (ann.endIdx - ann.startIdx) / (n - 1)
            : 1;
        const centerRatio = boundaryGap
          ? (ann.startIdx + ann.endIdx + 1) / (2 * n)
          : n > 1
            ? (ann.startIdx + ann.endIdx) / (2 * (n - 1))
            : 0.5;
        const cx = centerRatio * estPlotW;
        const maxW = Math.min(148, Math.max(96, Math.max(spanRatio * estPlotW, estPlotW * 0.28)));
        labelText = fitLabel(ann.period.name, maxW, measure);
        const labelW = measure(labelText);
        let lo = cx - labelW / 2;
        let hi = cx + labelW / 2;
        if (lo < 0) {
          align = "left";
          lo = cx;
          hi = cx + labelW;
        } else if (hi > estPlotW) {
          align = "right";
          lo = cx - labelW;
          hi = cx;
        }
        if (!overlaps(placedLabels, lo, hi, HORIZONTAL_LABEL_GAP)) {
          showLabel = true;
          anyTopLabelShown = true;
          placedLabels.push([lo, hi]);
        }
      } else {
        const yCenter =
          ann.kind === "band"
            ? ((ann.startIdx + ann.endIdx + 1) / (2 * n)) * estPlotH
            : ((ann.startIdx + 0.5) / n) * estPlotH;
        const maxW = Math.min(112, Math.max(56, width * 0.24));
        labelText = fitLabel(ann.period.name, maxW, measure);
        const lo = yCenter - VERTICAL_LABEL_HEIGHT / 2;
        const hi = yCenter + VERTICAL_LABEL_HEIGHT / 2;
        if (!overlaps(placedLabels, lo, hi, VERTICAL_LABEL_GAP)) {
          showLabel = true;
          maxRightLabelW = Math.max(maxRightLabelW, Math.ceil(measure(labelText)));
          placedLabels.push([lo, hi]);
        }
      }
    }

    if (ann.kind === "band") {
      const startPoint: Record<string, unknown> = {
        name: ann.period.name,
        [categoryAxis]: ann.startIdx,
        itemStyle: {
          color: withAlpha(ann.color, darkSurface ? 0.14 : 0.08),
          borderColor: withAlpha(ann.color, darkSurface ? 0.36 : 0.28),
          borderWidth: 1,
          borderType: "dashed",
        },
        label: annotationLabel({
          show: showLabel,
          horizontal,
          position: horizontal ? "right" : "top",
          distance: horizontal ? rightLabelDistance : topLabelDistance,
          align,
          text: labelText,
          color: ann.color,
          theme,
        }),
      };
      const endPoint: Record<string, unknown> = { [categoryAxis]: boundaryGap ? ann.endIdx + 1 : ann.endIdx };
      areaEntries.push([startPoint, endPoint]);
    } else {
      lineEntries.push({
        name: ann.period.name,
        [categoryAxis]: boundaryGap ? ann.startIdx + 0.5 : ann.startIdx,
        lineStyle: {
          color: withAlpha(ann.color, darkSurface ? 0.8 : 0.72),
          width: 1.5,
          type: "dashed",
        },
        label: annotationLabel({
          show: showLabel,
          horizontal,
          position: "end",
          distance: horizontal ? rightLabelDistance : topLabelDistance,
          align,
          text: labelText,
          color: ann.color,
          theme,
        }),
      });
    }
  }

  // Place annotations on a silent, nameless helper series backed by a hidden value axis along the category direction:
  // toggling any real series in the legend never hides annotations, and bands align exactly with bar slots [i, i + 1]
  // (including inverted horizontal bars) or line points [0..n-1].
  const existingAxes = Array.isArray(catAxisRaw) ? [...catAxisRaw] : catAxis ? [catAxis] : [];
  const helperAxisIndex = existingAxes.length;
  existingAxes.push({
    type: "value",
    show: false,
    axisPointer: { show: false },
    ...(horizontal && { inverse: true }),
    min: 0,
    max: boundaryGap ? n : Math.max(1, n - 1),
  });
  o[categoryAxis] = existingAxes;
  // A second hidden axis across the first, from 0 to 1, lets fitPeriodLabels read the plot's real size from ECharts.
  const crossAxis = horizontal ? "xAxis" : "yAxis";
  const crossAxes = (Array.isArray(o[crossAxis]) ? [...(o[crossAxis] as AxisObj[])] : o[crossAxis] ? [o[crossAxis] as AxisObj] : []);
  const crossAxisIndex = crossAxes.length;
  crossAxes.push({ type: "value", show: false, axisPointer: { show: false }, min: 0, max: 1 });
  o[crossAxis] = crossAxes;
  // ECharts pairs every x axis with every y axis; paired with the helper, the real value x axis of a horizontal bar would
  // become a tooltip trigger and add the bar nearest by value. Its own pointer is never used otherwise.
  if (horizontal) {
    o.xAxis = crossAxes.map((axis, i) => (i === crossAxisIndex ? axis : { ...axis, axisPointer: { show: false } }));
  }

  if (o.legend && o.legend.show !== false && o.legend.data === undefined) {
    const names = series.map((s) => s.name).filter((name): name is string => typeof name === "string");
    o.legend = { ...o.legend, data: [...new Set(names)] };
  }

  o.series = [
    ...series,
    {
      id: "period-annotations",
      type: "line",
      ...(horizontal ? { yAxisIndex: helperAxisIndex, xAxisIndex: crossAxisIndex } : { xAxisIndex: helperAxisIndex, yAxisIndex: crossAxisIndex }),
      silent: true,
      animation: false,
      legendHoverLink: false,
      tooltip: { show: false },
      data: [],
      ...(areaEntries.length > 0 && {
        markArea: {
          silent: true,
          animation: false,
          z: 1,
          emphasis: { disabled: true },
          data: areaEntries,
        },
      }),
      ...(lineEntries.length > 0 && {
        markLine: {
          silent: true,
          symbol: ["none", "none"],
          animation: false,
          emphasis: { disabled: true },
          data: lineEntries,
        },
      }),
    },
  ];

  // The label strip comes out of the plot. Whether what is left is big enough depends on ECharts' own layout of the
  // axes, so fitPeriodLabels checks it after rendering and falls back to this grid with the canvas labels hidden.
  if (anyTopLabelShown || maxRightLabelW > 0) {
    const hasRightLegend = o.legend && o.legend.show !== false && o.legend.right !== undefined;
    const rightStrip = rightLabelDistance + maxRightLabelW + 10;
    o.grid = anyTopLabelShown
      ? { ...grid, top: (grid.top ?? 16) + topHeaderBand }
      : { ...grid, right: hasRightLegend ? (grid.right ?? 24) + rightStrip : Math.max(grid.right ?? 24, rightStrip) };
    labelFallbacks.set(option, {
      crossAxis,
      crossAxisIndex,
      patch: {
        grid: { top: grid.top ?? 16, right: grid.right ?? 24 },
        series: [
          {
            id: "period-annotations",
            ...(areaEntries.length > 0 && { markArea: { data: areaEntries.map(([start, end]) => [{ ...start, label: { show: false } }, end]) } }),
            ...(lineEntries.length > 0 && { markLine: { data: lineEntries.map((entry) => ({ ...entry, label: { show: false } })) } }),
          },
        ],
      },
    });
  }

  const periodsByCategory = new Map<number, ResolvedPeriodAnnotation[]>();
  for (const ann of annotations) {
    for (let i = ann.startIdx; i <= ann.endIdx; i++) {
      const list = periodsByCategory.get(i);
      if (list) list.push(ann);
      else periodsByCategory.set(i, [ann]);
    }
  }
  const tooltip = o.tooltip;
  const prevFormatter = tooltip?.formatter;
  if (tooltip && prevFormatter) {
    o.tooltip = {
      ...tooltip,
      formatter: (params: unknown) => {
        const base = prevFormatter(params);
        const items = Array.isArray(params) ? params : [params];
        const first = items[0] as { dataIndex?: number } | undefined;
        const rowIdx = typeof first?.dataIndex === "number" ? first.dataIndex : -1;
        const hits = periodsByCategory.get(rowIdx);
        if (!hits || hits.length === 0) return base;
        return base + renderAnnotationTooltip(hits, theme);
      },
    };
  }
}
