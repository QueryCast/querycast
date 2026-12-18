import type { TreemapSeriesOption } from "echarts/charts";
import type { Field, ScalarValue } from "../../document/types";
import { formatAxisValue, formatDimensionValue, formatMetricValue, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { mixColor, resolvePalette } from "./color";
import { formatShare, labelColorOn } from "./funnel";
import type { ChartHit, ChartModel } from "./ModelRenderer";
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

export type TreemapGroup = {
  raw: ScalarValue;
  value: number;
  children: TreemapLeaf[];
};

export type TreemapLeaf = {
  raw: ScalarValue;
  value: number;
  other: boolean;
};

export type TreemapData = {
  groups: TreemapGroup[];
  skipped: number;
};

/** A tile's area is its value, so a missing, zero or negative value draws nothing. */
export const drawsTreemapValue = (value: number | null): value is number => value !== null && value > 0;

export function prepareTreemapData(result: ChartRendererProps["result"], dimensionCount: number): TreemapData {
  const twoLevels = dimensionCount >= 2;
  const d0 = resolveColumnIndex(result.columns, "d0", 0);
  const d1 = resolveColumnIndex(result.columns, "d1", 1);
  const m0 = resolveColumnIndex(result.columns, "m0", twoLevels ? 2 : 1);
  const otherCol = result.columns.indexOf("other");
  const groups: TreemapGroup[] = [];
  const byRaw = new Map<ScalarValue, TreemapGroup>();
  let skipped = 0;
  for (const row of result.rows) {
    const value = toNumericValue(row[m0]);
    if (!drawsTreemapValue(value)) {
      skipped++;
      continue;
    }
    const raw = row[d0] as ScalarValue;
    let group = byRaw.get(raw);
    if (!group) {
      group = { raw, value: 0, children: [] };
      byRaw.set(raw, group);
      groups.push(group);
    }
    group.value += value;
    if (twoLevels) {
      const other = otherCol >= 0 && row[otherCol] === true;
      group.children.push({ raw: other ? null : (row[d1] as ScalarValue), value, other });
    }
  }
  for (const g of groups) g.children.sort((a, b) => Number(a.other) - Number(b.other) || b.value - a.value);
  return { groups, skipped };
}

// A non-hex colour keeps `a`, so a tile never fades into the surface.
const tint = (a: string, b: string, t: number): string => mixColor(a, b, t, a);

const HIT = "__hit";
type NodeHit = ChartHit & { label: string; parentLabel?: string; other?: boolean };
type TreemapNode = {
  name: string;
  value: number;
  children?: TreemapNode[];
  itemStyle?: Record<string, unknown>;
  label?: Record<string, unknown>;
  upperLabel?: Record<string, unknown>;
  [HIT]: NodeHit;
};

const UPPER_LABEL_HEIGHT = 18;
const TILE_GAP = 2;

export function buildTreemapModel(props: ChartRendererProps): ChartModel {
  const { widget, result, dimensionFields, metricFields, theme, selectedValues, width, height } = props;
  const { query, style } = widget;
  const dimCount = query.dimensions.length;
  if (dimCount === 0 || result.rows.length === 0) return { option: {}, empty: true };
  const { groups, skipped } = prepareTreemapData(result, dimCount);
  const note = skipped > 0 ? `${skipped} ${skipped === 1 ? "tile" : "tiles"} with a zero, negative or empty size not shown` : null;
  if (groups.length === 0) return { option: {}, empty: true, note };

  const twoLevels = dimCount >= 2;
  const fiscal = props.calendar?.fiscalYearStartMonth;
  const nameOf = (raw: ScalarValue, field: Field | null, dimIdx: number) =>
    formatDimensionValue(raw, field, query.dimensions[dimIdx]?.granularity, fiscal);
  const m0Field = metricFields[0] ?? null;
  const format = resolveMetricFormat(query.metrics[0], m0Field, style);
  const metricName = resolveMetricLabels(props)[0] ?? "Value";
  const total = groups.reduce((sum, g) => sum + g.value, 0);

  const palette = resolvePalette(theme, style.color);
  const hasSelection = selectedValues.length > 0;
  const clickable = Boolean(props.onElementClick);
  const showValues = Boolean(style.showLabels);
  const roomForLabels = width >= 120 && height >= 80;
  const otherColor = tint(theme.mutedText, theme.surface, 0.45);
  // Dimming blends with the card surface rather than using opacity, which treemap parents and children would compound.
  const dim = (color: string, selected: boolean) => (hasSelection && !selected ? tint(color, theme.surface, 1 - DIMMED_OPACITY) : color);

  const leafLabel = (fill: string) => ({
    show: roomForLabels,
    color: labelColorOn(fill, theme),
    fontFamily: theme.fontFamily,
    fontSize: 11,
    lineHeight: 14,
    overflow: "truncate",
    ellipsis: "…",
  });

  const data: TreemapNode[] = groups.map((group, gIdx) => {
    const selected = isValueSelected(group.raw, selectedValues);
    const base = palette[gIdx % palette.length] ?? theme.accent;
    const color = dim(base, selected);
    const groupName = nameOf(group.raw, dimensionFields[0] ?? null, 0);
    const node: TreemapNode = {
      name: groupName,
      value: group.value,
      itemStyle: { color, borderColor: color },
      label: leafLabel(color),
      [HIT]: { category: group.raw, label: groupName },
    };
    if (twoLevels) {
      node.upperLabel = { show: roomForLabels, color: labelColorOn(color, theme) };
      node.children = group.children.map((child, cIdx) => {
        // Children share their group's hue, lightened a little per child so neighbours read apart.
        const fill = child.other ? dim(otherColor, selected) : dim(tint(base, theme.surface, Math.min(0.4, cIdx * 0.08)), selected);
        const childName = child.other ? "Others" : nameOf(child.raw, dimensionFields[1] ?? null, 1);
        return {
          name: childName,
          value: child.value,
          itemStyle: { color: fill, borderColor: fill },
          label: leafLabel(fill),
          [HIT]: child.other
            ? { category: group.raw, label: childName, parentLabel: groupName, other: true }
            : { category: group.raw, breakdown: child.raw, label: childName, parentLabel: groupName },
        };
      });
    }
    return node;
  });

  const series: TreemapSeriesOption = {
    name: metricName,
    type: "treemap",
    left: 0,
    top: 0,
    width: "100%",
    height: "100%",
    // A click cross-filters; it never zooms or drills into a tile.
    nodeClick: false,
    roam: false,
    breadcrumb: { show: false },
    animationDurationUpdate: 300,
    cursor: clickable ? "pointer" : "default",
    label: {
      show: roomForLabels,
      position: "insideTopLeft",
      padding: [5, 6],
      formatter: (params: { name?: string; value?: unknown }) => {
        const name = params.name ?? "";
        if (!showValues) return name;
        const num = toNumericValue(params.value);
        return num === null ? name : `${name}\n{value|${formatAxisValue(num, m0Field, format)}}`;
      },
      rich: { value: { fontSize: 11, lineHeight: 14, fontWeight: 600, fontFamily: theme.fontFamily } },
    },
    upperLabel: {
      show: twoLevels && roomForLabels,
      height: UPPER_LABEL_HEIGHT,
      fontFamily: theme.fontFamily,
      fontSize: 11,
      fontWeight: 600,
      padding: [0, 6],
      overflow: "truncate",
      ellipsis: "…",
    },
    itemStyle: { borderColor: theme.surface, borderWidth: 0, gapWidth: TILE_GAP },
    levels: twoLevels
      ? [
          { itemStyle: { borderWidth: 0, gapWidth: TILE_GAP }, upperLabel: { show: false } },
          { itemStyle: { borderWidth: 2, gapWidth: 1 }, upperLabel: { show: roomForLabels } },
          { itemStyle: { borderWidth: 0 } },
        ]
      : [{ itemStyle: { borderWidth: 0, gapWidth: TILE_GAP } }],
    emphasis: { focus: "none", itemStyle: { borderColor: theme.text }, upperLabel: { show: twoLevels && roomForLabels } },
    data: data as TreemapSeriesOption["data"],
  };

  return {
    option: {
      animationDuration: 300,
      color: palette,
      textStyle: { fontFamily: theme.fontFamily, color: theme.text },
      tooltip: {
        ...baseTooltipStyle(theme),
        trigger: "item",
        formatter: (params: unknown) => {
          const p = params as { data?: TreemapNode; color?: string; value?: unknown };
          const hit = p.data?.[HIT];
          if (!hit) return "";
          const value = toNumericValue(p.data?.value);
          const dot = typeof p.color === "string" ? p.color : theme.accent;
          const parent = hit.parentLabel !== undefined ? groups.find((g) => g.raw === hit.category) : undefined;
          const header = hit.parentLabel !== undefined ? `${hit.parentLabel} › ${hit.label}` : hit.label;
          return (
            `<div style="font-weight:600;margin-bottom:4px;color:${escapeHtml(theme.text)};">${escapeHtml(header)}</div>` +
            renderTooltipRow(dot, metricName, formatMetricValue(value, m0Field, format), theme) +
            (parent && value !== null && parent.value > 0 ? renderTooltipRow(dot, `% of ${hit.parentLabel}`, formatShare(value / parent.value), theme) : "") +
            (value !== null && total > 0 ? renderTooltipRow(dot, "% of total", formatShare(value / total), theme) : "")
          );
        },
      },
      series: [series],
    },
    note,
    hitTest: (event) => {
      const hit = (event.data as TreemapNode | undefined)?.[HIT];
      if (!hit) return null;
      return hit.breakdown !== undefined ? { category: hit.category, breakdown: hit.breakdown } : { category: hit.category };
    },
  };
}
