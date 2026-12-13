import { resolveColor } from "../../document/colors";
import type { ColumnHeatmap, QuerySpec, Theme } from "../../document/types";
import { contrastRatio, mixColor, parseHex, readableTextOn } from "./color";
import { metricColumnId, type CellPaint } from "./conditionalFormatting";
import { toNumericValue } from "./options";

type Scale = {
  colIdx: number;
  low: string;
  mid?: string;
  high: string;
  min: number;
  max: number;
  midValue: number;
};

// A stop that is not a hex colour (e.g. "transparent") stands in for the whole blend (`mixColor`'s nearer end).
function colorAt(scale: Scale, value: number): string {
  const { low, mid, high, min, max, midValue } = scale;
  if (max === min) return mid ?? mixColor(low, high, 0.5);
  if (mid === undefined) return mixColor(low, high, (value - min) / (max - min));
  if (value <= midValue) return midValue === min ? mid : mixColor(low, mid, (value - min) / (midValue - min));
  return midValue === max ? mid : mixColor(mid, high, (value - midValue) / (max - midValue));
}

// WCAG's minimum for large text.
const MIN_TEXT_CONTRAST = 3;

// On a background too close to the rule's text colour, the scale's own black or white is used instead.
export function paintOverHeat(heat: CellPaint, rule: CellPaint | undefined): CellPaint {
  const color = rule?.color;
  if (color === undefined) return heat;
  const contrast = heat.background === undefined ? null : contrastRatio(color, heat.background);
  return { background: heat.background, color: contrast !== null && contrast < MIN_TEXT_CONTRAST ? heat.color : color };
}

// Scale bounds come from `rows` only, so a totals row (kept outside `rows`) never stretches the scale.
export function compileHeatmaps(
  heatmaps: readonly ColumnHeatmap[] | undefined,
  query: QuerySpec,
  columns: readonly { id: string; colIdx: number }[],
  rows: readonly unknown[][],
  theme: Theme,
) {
  const scales = new Map<string, Scale>();
  for (const heatmap of heatmaps ?? []) {
    const id = metricColumnId(heatmap.field, heatmap.occurrence, query);
    const column = id === undefined ? undefined : columns.find((col) => col.id === id);
    if (!id || !column || scales.has(id)) continue;
    let min = Infinity;
    let max = -Infinity;
    for (const row of rows) {
      const value = toNumericValue(row[column.colIdx]);
      if (value === null) continue;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    if (min === Infinity) { min = 0; max = 0; }
    scales.set(id, {
      colIdx: column.colIdx,
      low: resolveColor(heatmap.low, theme),
      mid: heatmap.mid === undefined ? undefined : resolveColor(heatmap.mid, theme),
      high: resolveColor(heatmap.high, theme),
      min,
      max,
      midValue: Math.min(max, Math.max(min, heatmap.midValue ?? (min + max) / 2)),
    });
  }
  if (scales.size === 0) return undefined;

  return {
    hasColumn: (id: string) => scales.has(id),
    paint(id: string, row: readonly unknown[]): CellPaint | undefined {
      const scale = scales.get(id);
      if (!scale) return undefined;
      const value = toNumericValue(row[scale.colIdx]);
      if (value === null) return undefined;
      const background = colorAt(scale, value);
      if (!parseHex(background)) return { background };
      return { background, color: readableTextOn(background) };
    },
  };
}
