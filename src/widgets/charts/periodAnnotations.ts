import type { CalendarSettings, Granularity, NamedPeriod, PeriodAnnotations, ScalarValue, Theme } from "../../document/types";
import { addDays, bucketStart, isIsoDate, toIsoDate } from "../../query/calendar";
import { isDarkColor, withAlpha } from "./color";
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
  /** Current (non-comparison) series come first in `option.series`. */
  currentSeriesCount: number;
  /** True when data labels can extend past the plot edge (top on vertical charts, right on horizontal bars). */
  hasOuterDataLabels?: boolean;
  theme: Theme;
  width: number;
  height: number;
};

const LABEL_FONT_SIZE = 10;
const LABEL_HEADER_BAND = 20;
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

function annotationPalette(theme: Theme): string[] {
  const candidates = [theme.accent, theme.warning, theme.positive, theme.mutedText];
  const seen = new Set<string>();
  const colors: string[] = [];
  for (const c of candidates) {
    if (!c) continue;
    const key = c.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      colors.push(c);
    }
  }
  return colors.length > 0 ? colors : [theme.accent];
}

function pickSelectedPeriods(
  setting: PeriodAnnotations | undefined,
  namedPeriods: readonly NamedPeriod[] | undefined,
): { period: NamedPeriod; reportIndex: number }[] {
  if (!setting || !namedPeriods || namedPeriods.length === 0) return [];
  const allowed = setting === "all" ? null : new Set(setting);
  if (allowed && allowed.size === 0) return [];
  const out: { period: NamedPeriod; reportIndex: number }[] = [];
  for (let i = 0; i < namedPeriods.length; i++) {
    const p = namedPeriods[i]!;
    if (allowed && !allowed.has(p.id)) continue;
    if (!isIsoDate(p.from) || !isIsoDate(p.to) || p.from > p.to) continue;
    out.push({ period: p, reportIndex: i });
  }
  return out;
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
  for (const raw of rawCategories) {
    const iso = toIsoDate(raw);
    if (!iso || !isIsoDate(iso)) {
      spans.push(null);
      continue;
    }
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
  barBands,
  theme,
}: {
  setting: PeriodAnnotations | undefined;
  namedPeriods: readonly NamedPeriod[] | undefined;
  rawCategories: readonly ScalarValue[];
  isDateDimension: boolean;
  granularity: Granularity | undefined;
  calendar: Partial<CalendarSettings> | undefined;
  /** True when the target series is a bar series, whose markArea spans full bar slots even on a single category. */
  barBands: boolean;
  theme: Theme;
}): ResolvedPeriodAnnotation[] {
  if (!isDateDimension || rawCategories.length === 0) return [];
  const chosen = pickSelectedPeriods(setting, namedPeriods);
  if (chosen.length === 0) return [];
  const spans = categoryDateSpans(rawCategories, granularity, calendar);
  if (!spans) return [];

  const palette = annotationPalette(theme);
  const resolved: ResolvedPeriodAnnotation[] = [];
  for (const { period, reportIndex } of chosen) {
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
    // On a line/area axis, a markArea with startIdx === endIdx has zero width; fall back to a marker line.
    const kind: "band" | "line" = isSingleDay || (startIdx === endIdx && !barBands) ? "line" : "band";
    const color = palette[reportIndex % palette.length]!;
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
    formatter: text,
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
          : `<span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${escapeHtml(withAlpha(h.color, 0.25))};border:1px solid ${escapeHtml(h.color)};margin-right:7px;flex-shrink:0;"></span>`;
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

type SeriesObj = Record<string, unknown> & {
  type?: string;
  markArea?: { data?: unknown[] } & Record<string, unknown>;
  markLine?: { data?: unknown[] } & Record<string, unknown>;
};

type AxisObj = Record<string, unknown> & {
  boundaryGap?: boolean;
  axisTick?: Record<string, unknown>;
};

export function addPeriodAnnotations(input: PeriodAnnotationInput): ResolvedPeriodAnnotation[] {
  const {
    option,
    setting,
    namedPeriods,
    rawCategories,
    isDateDimension,
    granularity,
    calendar,
    categoryAxis,
    currentSeriesCount,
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
  if (!series || series.length === 0 || currentSeriesCount <= 0) return [];

  // Attach only to a current series (never a comparison series); prefer a bar series so bands cover full bar slots.
  const currentLimit = Math.min(currentSeriesCount, series.length);
  let targetIdx = 0;
  for (let i = 0; i < currentLimit; i++) {
    if (series[i]?.type === "bar") {
      targetIdx = i;
      break;
    }
  }
  const targetIsBar = series[targetIdx]?.type === "bar";

  const annotations = resolvePeriodAnnotations({
    setting,
    namedPeriods,
    rawCategories,
    isDateDimension,
    granularity,
    calendar,
    barBands: targetIsBar,
    theme,
  });
  if (annotations.length === 0) return [];

  const horizontal = categoryAxis === "yAxis";
  const darkSurface = isDarkColor(theme.surface);
  const n = rawCategories.length;
  const grid = { ...(o.grid ?? {}) };
  const labelFont = `600 ${LABEL_FONT_SIZE}px ${theme.fontFamily}`;
  const measure = (text: string) => measureTextWidth(text, labelFont, LABEL_FONT_SIZE) * 1.05;

  const catAxisRaw = o[categoryAxis];
  const catAxis: AxisObj | undefined = Array.isArray(catAxisRaw) ? (catAxisRaw[0] as AxisObj | undefined) : (catAxisRaw as AxisObj | undefined);
  const boundaryGap = targetIsBar || catAxis?.boundaryGap !== false;

  const areaEntries: unknown[] = [];
  const lineEntries: unknown[] = [];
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
          borderColor: withAlpha(ann.color, darkSurface ? 0.34 : 0.24),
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
      const endPoint: Record<string, unknown> = { [categoryAxis]: horizontal ? ann.endIdx + 1 : ann.endIdx };
      areaEntries.push([startPoint, endPoint]);
    } else {
      lineEntries.push({
        name: ann.period.name,
        [categoryAxis]: horizontal ? ann.startIdx + 0.5 : ann.startIdx,
        lineStyle: {
          color: withAlpha(ann.color, darkSurface ? 0.85 : 0.78),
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

  const nextSeries = [...series];
  if (horizontal) {
    // ECharts' BaseBarSeries shifts markArea ticks by one slot on an inverted category yAxis; a hidden 0..n value axis
    // aligns bands cleanly with every bar slot [i, i + 1] and markers with bar centres (i + 0.5).
    const existingAxes = Array.isArray(catAxisRaw) ? [...catAxisRaw] : catAxis ? [catAxis] : [];
    const helperAxisIndex = existingAxes.length;
    existingAxes.push({ type: "value", show: false, inverse: true, min: 0, max: n });
    o[categoryAxis] = existingAxes;

    if (o.legend && o.legend.show !== false && o.legend.data === undefined) {
      const names = series.map((s) => (s as { name?: unknown }).name).filter((name): name is string => typeof name === "string");
      o.legend = { ...o.legend, data: [...new Set(names)] };
    }
    nextSeries.push({
      id: "period-annotations",
      type: "line",
      yAxisIndex: helperAxisIndex,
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
    });
    o.series = nextSeries;
  } else {
    const target = { ...nextSeries[targetIdx]! };
    if (areaEntries.length > 0) {
      target.markArea = {
        silent: true,
        animation: false,
        z: 1,
        emphasis: { disabled: true },
        ...(target.markArea ?? {}),
        data: [...(target.markArea?.data ?? []), ...areaEntries],
      };
    }
    if (lineEntries.length > 0) {
      target.markLine = {
        silent: true,
        symbol: ["none", "none"],
        animation: false,
        emphasis: { disabled: true },
        ...(target.markLine ?? {}),
        data: [...(target.markLine?.data ?? []), ...lineEntries],
      };
    }
    nextSeries[targetIdx] = target;
    o.series = nextSeries;

    // Bar markArea uses category tick coordinates; keeping tick interval at 0 ensures exact slot edges even when labels thin out.
    if (areaEntries.length > 0 && targetIsBar && catAxis) {
      const updatedAxis: AxisObj = { ...catAxis, axisTick: { ...(catAxis.axisTick ?? {}), show: false, interval: 0 } };
      o[categoryAxis] = Array.isArray(catAxisRaw) ? [updatedAxis, ...catAxisRaw.slice(1)] : updatedAxis;
    }
  }

  if (anyTopLabelShown) {
    o.grid = { ...grid, top: (grid.top ?? 16) + topHeaderBand };
  } else if (maxRightLabelW > 0) {
    const hasRightLegend = o.legend && o.legend.show !== false && o.legend.right !== undefined;
    const rightStrip = rightLabelDistance + maxRightLabelW + 10;
    o.grid = {
      ...grid,
      right: hasRightLegend ? (grid.right ?? 24) + rightStrip : Math.max(grid.right ?? 24, rightStrip),
    };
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

  return annotations;
}
