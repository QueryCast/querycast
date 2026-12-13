import type { FunnelSeriesOption } from "echarts/charts";
import type { ScalarValue, Theme } from "../../document/types";
import { formatAxisValue, formatDimensionValue, formatMetricValue, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { isDarkColor, readableTextOn, resolvePalette, withAlpha } from "./color";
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

/** Each value as a share of the first stage (1 = 100%). All null when the first stage is 0 or missing. */
export function percentOfFirst(values: readonly (number | null)[]): (number | null)[] {
  const first = values[0] ?? null;
  if (first === null || first === 0) return values.map(() => null);
  return values.map((v) => (v === null ? null : v / first));
}

/** Each value as a share of the stage before it; null for the first stage and after a 0 or missing stage. */
export function percentOfPrevious(values: readonly (number | null)[]): (number | null)[] {
  return values.map((v, i) => {
    const prev = i > 0 ? (values[i - 1] ?? null) : null;
    return v === null || prev === null || prev === 0 ? null : v / prev;
  });
}

// One decimal under 10%, so small conversion rates do not round to 0%.
export function formatShare(ratio: number): string {
  const pct = ratio * 100;
  const abs = Math.abs(pct);
  if (abs > 0 && abs < 10) return `${pct.toFixed(1).replace(/\.0$/, "")}%`;
  return `${Math.round(pct)}%`;
}

export function labelColorOn(fill: string, theme: Theme): string {
  const light = isDarkColor(theme.surface) ? theme.text : theme.surface;
  const dark = isDarkColor(theme.surface) ? theme.surface : theme.text;
  return readableTextOn(fill, [light, dark]);
}

const PAD = 8;
const STAGE_GAP = 2;
const MIN_SIZE = 0.22;
/** Below this stage height labels would overlap, so none are drawn. */
const MIN_LABEL_STAGE_HEIGHT = 13;
/** From this stage height a label has room for a second line (value and share). */
const TWO_LINE_STAGE_HEIGHT = 30;

export function buildFunnelModel(props: ChartRendererProps): ChartModel {
  const { widget, result, dimensionFields, metricFields, theme, selectedValues, width, height } = props;
  const { query, style } = widget;
  if (query.dimensions.length === 0 || result.rows.length === 0) return { option: {}, empty: true };

  const d0Col = resolveColumnIndex(result.columns, "d0", 0);
  const m0Col = resolveColumnIndex(result.columns, "m0", query.dimensions.length);
  const d0Field = dimensionFields[0] ?? null;
  const m0Field = metricFields[0] ?? null;
  const format = resolveMetricFormat(query.metrics[0], m0Field, style);
  const metricName = resolveMetricLabels(props)[0] ?? "Value";
  const fiscal = props.calendar?.fiscalYearStartMonth;

  const raws = result.rows.map((row) => row[d0Col] as ScalarValue);
  const names = raws.map((raw) => formatDimensionValue(raw, d0Field, query.dimensions[0]?.granularity, fiscal));
  const values = result.rows.map((row) => toNumericValue(row[m0Col]));
  const ofFirst = percentOfFirst(values);
  const ofPrevious = percentOfPrevious(values);
  const sizes = values.map((v) => Math.max(0, v ?? 0));
  const maxSize = Math.max(...sizes);

  const palette = resolvePalette(theme, style.color);
  const hasSelection = selectedValues.length > 0;
  const clickable = Boolean(props.onElementClick);
  const showValues = Boolean(style.showLabels);

  const plotWidth = Math.max(0, width - PAD * 2);
  const stageHeight = (height - PAD * 2 - STAGE_GAP * (values.length - 1)) / values.length;
  const showLabels = stageHeight >= MIN_LABEL_STAGE_HEIGHT && plotWidth >= 80;
  const twoLines = showValues && stageHeight >= TWO_LINE_STAGE_HEIGHT;
  // A stage's label is centred between its top width and the next stage's (the trapezoid's narrow side).
  const widthAt = (size: number) => plotWidth * (MIN_SIZE + (1 - MIN_SIZE) * (maxSize > 0 ? size / maxSize : 0));

  const valueText = (i: number) => {
    const share = ofFirst[i] ?? null;
    const v = values[i] ?? null;
    const value = v === null ? "" : formatAxisValue(v, m0Field, format);
    return [value, share === null ? "" : formatShare(share)].filter(Boolean).join(" · ");
  };

  const data = sizes.map((size, i) => {
    const color = palette[i % palette.length] ?? theme.accent;
    const selected = isValueSelected(raws[i], selectedValues);
    const opacity = hasSelection && !selected ? DIMMED_OPACITY : 1;
    const textColor = hasSelection && !selected ? withAlpha(theme.text, 0.7) : labelColorOn(color, theme);
    const next = i + 1 < sizes.length ? sizes[i + 1]! : 0;
    const room = Math.max(24, Math.min(widthAt(size), (widthAt(size) + widthAt(next)) / 2) - 12);
    return {
      name: names[i]!,
      value: size,
      itemStyle: { color, opacity, borderColor: theme.surface, borderWidth: 1 },
      label: {
        show: showLabels,
        width: room,
        overflow: "truncate" as const,
        ellipsis: "…",
        color: textColor,
        rich: { name: { color: textColor } },
      },
    };
  });

  const series: FunnelSeriesOption = {
    name: metricName,
    type: "funnel",
    sort: "none",
    left: PAD,
    right: PAD,
    top: PAD,
    bottom: PAD,
    min: 0,
    max: maxSize > 0 ? maxSize : 1,
    minSize: `${MIN_SIZE * 100}%`,
    maxSize: "100%",
    gap: STAGE_GAP,
    funnelAlign: "center",
    cursor: clickable ? "pointer" : "default",
    selectedMode: false,
    label: {
      show: showLabels,
      position: "inside",
      fontFamily: theme.fontFamily,
      fontSize: 11,
      lineHeight: 14,
      formatter: (params: { dataIndex?: number; name?: string }) => {
        const i = params.dataIndex ?? 0;
        if (!showValues) return params.name ?? "";
        const extra = valueText(i);
        if (!extra) return params.name ?? "";
        return twoLines ? `{name|${params.name ?? ""}}\n${extra}` : `${params.name ?? ""} · ${extra}`;
      },
      rich: { name: { fontWeight: 600, fontSize: 11, lineHeight: 14, fontFamily: theme.fontFamily } },
    },
    labelLine: { show: false },
    emphasis: { label: { show: showLabels } },
    data,
  };

  return {
    option: {
      animationDuration: 300,
      animationDurationUpdate: 200,
      color: palette,
      textStyle: { fontFamily: theme.fontFamily, color: theme.text },
      tooltip: {
        ...baseTooltipStyle(theme),
        trigger: "item",
        formatter: (params: unknown) => {
          const p = params as { dataIndex?: number; color?: string };
          const i = p.dataIndex ?? 0;
          const dot = typeof p.color === "string" ? p.color : theme.accent;
          const share = ofFirst[i] ?? null;
          const prev = ofPrevious[i] ?? null;
          return (
            `<div style="font-weight:600;margin-bottom:4px;color:${escapeHtml(theme.text)};">${escapeHtml(names[i] ?? "")}</div>` +
            renderTooltipRow(dot, metricName, formatMetricValue(values[i] ?? null, m0Field, format), theme) +
            (i > 0 && share !== null ? renderTooltipRow(dot, "% of first", formatShare(share), theme) : "") +
            (prev !== null ? renderTooltipRow(dot, "% of previous", formatShare(prev), theme) : "")
          );
        },
      },
      series: [series],
    },
    hitTest: ({ dataIndex }) => (dataIndex >= 0 && dataIndex < raws.length ? { category: raws[dataIndex]! } : null),
  };
}
