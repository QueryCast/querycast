import { useEffect, useId, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode, type RefObject, type UIEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { CellPaint } from "./conditionalFormatting";
import { compilePivotFormatting } from "./pivotFormatting";
import type { Field, NumberFormatSettings, QuerySpec, ScalarValue, SortSpec } from "../../document/types";
import { dimensionLabel, formatDimensionValue, formatMetricValue, resolveMetricFormat } from "../format";
import type { ChartRendererProps } from "../types";
import { gridLineColor, isDarkColor, withAlpha } from "./color";
import { EmptyState } from "./EmptyState";
import { measureTextWidth } from "./measure";
import { isValueSelected, labelMetrics } from "./options";
import { buildPivotRowSpans, clippedPivotRowSpan, openPivotRows, pivotGroupKey, pivotTable, pivotVirtualSegments, stickyRowTotalsLayout, type PivotTable, type PivotValues } from "./pivot";
import { useElementSize } from "../../hooks/useElementSize";
import { pivotColumnCount } from "../../query/pivotQuery";

const ROW_H = 30;
const NOTE_H = 24;
const PAD_X = 10;
const MIN_COL_W = 56;
const MAX_COL_W = 220;
const MAX_ROW_HEADER_W = 200;
const VSCROLL_RESERVE = 16;
const INDENT = 14;
// The expand/collapse button sits in the padding and one indent, so a group's children line up under its label.
const TOGGLE_W = INDENT + 4;
const SORT_ICON_W = 14;
const SORT_PRIORITY_W = 10;
// Past this share of the width, the row headers fold into one indented column so values stay in view.
const COMPACT_AT = 0.5;
const COMPACT_MAX_SHARE = 0.45;
const OVERSCAN = 10;

/** A number whose text is at least as wide as that of every number with the same sign and whole digits as `n`. */
function widestLike(n: number): number {
  const abs = Math.abs(n);
  const whole = Number.isInteger(n);
  if (whole && abs < 10) return n;
  const digits = abs < 1 ? -1 : Math.floor(Math.log10(abs));
  // 999.6 may round to one more digit, so it only stands for itself.
  if (!whole && abs >= 1 && abs + 0.5 >= 10 ** (digits + 1)) return n;
  const widest = (80 / 9) * 10 ** digits;
  return Math.sign(n) * (whole ? Math.floor(widest) : widest);
}

type Span = { start: number; size: number; rows: number[] };

/**
 * Runs of consecutive tuples that share their first `depth + 1` values (the merged header cells at that level). `index`
 * names each tuple's position in the table when only some of its rows are shown.
 */
function spans(tuples: ScalarValue[][], depth: number, index: (n: number) => number = (n) => n): Span[] {
  const out: Span[] = [];
  let prevTuple: ScalarValue[] | undefined;
  for (let n = 0; n < tuples.length; n++) {
    const prev = out[out.length - 1];
    const same = prev !== undefined && tuples[n]!.slice(0, depth + 1).every((v, k) => v === prevTuple![k]);
    if (same) {
      prev.size++;
      prev.rows.push(index(n));
    } else {
      out.push({ start: index(n), size: 1, rows: [index(n)] });
      prevTuple = tuples[n];
    }
  }
  return out;
}

const clampW = (w: number, max = MAX_COL_W) => Math.ceil(Math.max(MIN_COL_W, Math.min(max, w)));

function growToFit(widths: number[], raw: readonly number[], budget: number): number {
  const deficits = widths.map((w, k) => Math.max(0, raw[k]! - w));
  const totalDeficit = deficits.reduce((a, b) => a + b, 0);
  const give = Math.min(budget, totalDeficit);
  if (give <= 0) return 0;
  let spent = 0;
  for (let k = 0; k < widths.length; k++) {
    const add = Math.min(deficits[k]!, Math.floor((give * deficits[k]!) / totalDeficit));
    widths[k] = widths[k]! + add;
    spent += add;
  }
  for (let k = 0; k < widths.length && spent < give; k++) {
    if (widths[k]! < raw[k]!) {
      widths[k] = widths[k]! + 1;
      spent++;
    }
  }
  return spent;
}
// Sticky cells need an opaque surface under their tint.
const tint = (bg: string, surface: string) => ({ backgroundColor: surface, backgroundImage: `linear-gradient(${bg}, ${bg})` });
const paintStyle = (paint: CellPaint | undefined, surface: string, sticky = false): CSSProperties => {
  if (!paint) return {};
  const out: CSSProperties = {};
  if (paint.background && paint.background !== "transparent") {
    if (sticky) Object.assign(out, { backgroundColor: surface, backgroundImage: `linear-gradient(${paint.background}, ${paint.background})` });
    else out.backgroundColor = paint.background;
  }
  if (paint.color) out.color = paint.color;
  return out;
};

type PivotLayoutInput = {
  table: PivotTable;
  fontFamily: string;
  /** Row and column dimension counts. */
  r: number;
  c: number;
  metricLabels: string[];
  metricFields: (Field | null)[];
  formats: NumberFormatSettings[];
  showMetricRow: boolean;
  showRowTotals: boolean;
  showColumnTotals: boolean;
  showGrand: boolean;
  sortable: boolean;
  multiSort: boolean;
  /** Width to stretch the columns to when they need less. */
  available: number;
  /** Optional width when compact mode changes scrollbar overflow, avoiding a second full measurement pass. */
  compactAvailable?: number;
  /** Indexes of the most detailed rows, the ones that are not a group's subtotal. */
  leafRows: number[];
  dimName: (i: number) => string;
  dimLabel: (value: ScalarValue, dimIndex: number) => string;
};

/** Column widths that fit each header and value, stretched to fill the available width. */
export function pivotLayout({ table, fontFamily, r, c, metricLabels, metricFields, formats, showMetricRow, showRowTotals, showColumnTotals, showGrand, sortable, multiSort, available: initialAvailable, compactAvailable, leafRows, dimName, dimLabel: formatDim }: PivotLayoutInput) {
  // Dimension values repeat down the rows.
  const dimLabels = new Map<number, Map<ScalarValue, string>>();
  const dimLabel = (value: ScalarValue, dimIndex: number) => {
    const known = dimLabels.get(dimIndex) ?? new Map<ScalarValue, string>();
    dimLabels.set(dimIndex, known);
    const label = known.get(value) ?? formatDim(value, dimIndex);
    known.set(value, label);
    return label;
  };
  const metricCount = formats.length;
  const headerFont = `600 11px ${fontFamily}`;
  const cellFont = `400 12px ${fontFamily}`;
  const boldFont = `600 12px ${fontFamily}`;
  const textCache = new Map<string, number>();
  // Headers are bold with letter spacing, which canvas measuring leaves out.
  const text = (s: string, font: string) => {
    const key = `${font}\0${s}`;
    const hit = textCache.get(key);
    if (hit !== undefined) return hit;
    const w = measureTextWidth(s, font, 12) * (font === headerFont ? 1.08 : 1) + PAD_X * 2 + 4;
    textCache.set(key, w);
    return w;
  };
  const sortPad = sortable ? SORT_ICON_W + (multiSort ? SORT_PRIORITY_W : 0) : 0;
  let rawRowHeaderWidths = Array.from({ length: Math.max(1, r) }, (_, k) => {
    if (r === 0) return MIN_COL_W;
    let w = text(dimName(k), headerFont) + sortPad;
    for (const i of leafRows) w = Math.max(w, text(dimLabel(table.rowHeaders[i]![k] ?? null, k), cellFont));
    table.rowHeaders.forEach((tuple, i) => {
      if (table.rowLevels[i] === k + 1 && k + 1 < r) w = Math.max(w, INDENT + text(dimLabel(tuple[k] ?? null, k), boldFont));
    });
    if (k === 0 && showColumnTotals) w = Math.max(w, text("Total", boldFont));
    return Math.ceil(Math.max(MIN_COL_W, w));
  });
  let rowHeaderWidths = rawRowHeaderWidths.map((w) => clampW(w, MAX_ROW_HEADER_W));
  const rowHeaderSum = rowHeaderWidths.reduce((a, b) => a + b, 0);
  const compact = r > 0 && rowHeaderSum > initialAvailable * COMPACT_AT;
  const available =
    compact && compactAvailable !== undefined && compactAvailable !== initialAvailable && rowHeaderSum > compactAvailable * COMPACT_AT
      ? compactAvailable
      : initialAvailable;
  if (compact) {
    const levels = new Set(table.rowLevels);
    const dimsByLevel = new Map<number, number[]>();
    const dimsForLevel = (level: number) => {
      let dims = dimsByLevel.get(level);
      if (!dims) {
        dims = compactRowDims(level, levels);
        dimsByLevel.set(level, dims);
      }
      return dims;
    };
    let w = Math.max(text(compactHeader(r, dimName), headerFont) + sortPad, showColumnTotals ? text("Total", boldFont) : 0);
    for (let i = 0; i < table.rowHeaders.length; i++) {
      const tuple = table.rowHeaders[i]!;
      const level = table.rowLevels[i] ?? r;
      const dims = dimsForLevel(level);
      const label = dims.length === 1 ? dimLabel(tuple[dims[0]!] ?? null, dims[0]!) : dims.map((d) => dimLabel(tuple[d] ?? null, d)).join(" › ");
      w = Math.max(w, (level < r ? level : level - 1) * INDENT + text(label, level < r ? boldFont : cellFont));
    }
    rawRowHeaderWidths = [Math.ceil(Math.max(MIN_COL_W, w))];
    rowHeaderWidths = [Math.ceil(Math.max(MIN_COL_W, Math.min(w, available * COMPACT_MAX_SHARE)))];
  }
  const rowHeaderCols = rowHeaderWidths.length;
  // The corner above the row headers names the column dimensions; cap its growth so narrow widgets keep room for values.
  const cornerDimCount = Math.max(0, showMetricRow ? c : c - 1);
  const cornerRawNeed = Math.max(0, ...Array.from({ length: cornerDimCount }, (_, l) => text(dimName(r + l), headerFont)));
  const cornerHave = rowHeaderWidths.reduce((a, b) => a + b, 0);
  const cornerMax = compact ? rowHeaderWidths[0]! : Math.min(MAX_ROW_HEADER_W * rowHeaderCols, Math.max(cornerHave, Math.floor(available * COMPACT_MAX_SHARE)));
  const cornerNeed = Math.min(cornerMax, cornerRawNeed);
  if (cornerNeed > cornerHave) rowHeaderWidths[rowHeaderCols - 1] = rowHeaderWidths[rowHeaderCols - 1]! + Math.ceil(cornerNeed - cornerHave);
  const rawCornerHave = rawRowHeaderWidths.reduce((a, b) => a + b, 0);
  if (cornerRawNeed > rawCornerHave) rawRowHeaderWidths[rowHeaderCols - 1] = rawRowHeaderWidths[rowHeaderCols - 1]! + Math.ceil(cornerRawNeed - rawCornerHave);
  // Measure numeric values at bold (600) weight so selected rows never clip; digits share width under tabular-nums.
  const measureNumber = (n: number | null | undefined, m: number, seen: Set<number>, currentMax: number) => {
    if (n === null || n === undefined || Number.isNaN(n)) return currentMax;
    const widest = widestLike(n);
    if (seen.has(widest)) return currentMax;
    seen.add(widest);
    return Math.max(currentMax, text(formatMetricValue(widest, metricFields[m] ?? null, formats[m]!).replace(/\d/g, "0"), boldFont));
  };
  const metricHeaderWidth = (m: number, withSort: boolean) => (showMetricRow ? text(metricLabels[m] ?? "", headerFont) + (withSort ? sortPad : 0) : 0);
  const dataWidths: number[] = [];
  const valueOnlyWidths: number[] = [];
  const colCount = table.columnHeaders.length;
  const rowCount = table.cells.length;
  for (let j = 0; j < colCount; j++) {
    for (let m = 0; m < metricCount; m++) {
      const seen = new Set<number>();
      let vw = 0;
      for (let i = 0; i < rowCount; i++) {
        vw = measureNumber(table.cells[i]?.[j]?.[m], m, seen, vw);
      }
      if (showColumnTotals) vw = measureNumber(table.columnTotals?.[j]?.[m], m, seen, vw);
      valueOnlyWidths.push(vw);
      dataWidths.push(Math.max(vw, metricHeaderWidth(m, c === 0)));
    }
  }
  let fixed = rowHeaderWidths.reduce((a, b) => a + b, 0);
  // On narrow viewports, cap header-driven column widths to the visible value area so right-aligned numbers stay in view.
  const colCap = available > 0 ? Math.min(MAX_COL_W, Math.max(MIN_COL_W, available - fixed)) : MAX_COL_W;
  const capOf = (vw: number) => Math.max(colCap, Math.min(MAX_COL_W, vw));
  // Column headers span their child columns, so widen those columns when a header is wider than their sum.
  // Redistribute growth past a child's cap to siblings still under theirs so wide headers aren't clipped unnecessarily.
  for (let level = c - 1; level >= 0; level--) {
    for (const span of spans(table.columnHeaders, level)) {
      const label = text(dimLabel(table.columnHeaders[span.start]![level] ?? null, r + level), headerFont);
      const from = span.start * metricCount;
      const count = span.size * metricCount;
      const caps = Array.from({ length: count }, (_, idx) => capOf(valueOnlyWidths[from + idx]!));
      const cur = Array.from({ length: count }, (_, idx) => clampW(dataWidths[from + idx]!, caps[idx]));
      let rem = label - cur.reduce((a, b) => a + b, 0);
      if (rem <= 0) continue;
      while (rem > 1e-6) {
        const open: number[] = [];
        for (let idx = 0; idx < count; idx++) if (cur[idx]! < caps[idx]!) open.push(idx);
        if (open.length === 0) break;
        const share = rem / open.length;
        for (const idx of open) {
          const give = Math.min(caps[idx]! - cur[idx]!, share);
          cur[idx] = cur[idx]! + give;
          rem -= give;
        }
      }
      const overflow = rem > 0 ? rem / count : 0;
      for (let idx = 0; idx < count; idx++) {
        dataWidths[from + idx] = Math.max(dataWidths[from + idx]!, cur[idx]! + overflow);
      }
    }
  }
  const totalValueWidths = showRowTotals
    ? Array.from({ length: metricCount }, (_, m) => {
        const seen = new Set<number>();
        let vw = 0;
        const totals = table.rowTotals;
        if (totals) {
          for (let i = 0; i < totals.length; i++) vw = measureNumber(totals[i]?.[m], m, seen, vw);
        }
        if (showGrand) vw = measureNumber(table.grandTotal?.[m], m, seen, vw);
        return vw;
      })
    : [];
  const totalWidths = showRowTotals
    ? totalValueWidths.map((vw, m) =>
        Math.max(
          vw,
          metricHeaderWidth(m, true),
          (text("Total", headerFont) + (!showMetricRow ? sortPad : 0)) / metricCount,
        ),
      )
    : [];
  const allData = [...dataWidths, ...totalWidths];
  const allValueWidths = [...valueOnlyWidths, ...totalValueWidths];
  const rawDataWidths = allData.map((w) => Math.ceil(Math.max(MIN_COL_W, w)));
  let data = allData.map((w, k) => clampW(w, capOf(allValueWidths[k]!)));
  let surplus = available - (fixed + data.reduce((a, b) => a + b, 0));
  if (surplus > 0) {
    const rowSpent = growToFit(rowHeaderWidths, rawRowHeaderWidths, Math.max(0, Math.min(surplus, Math.floor(available * COMPACT_AT) - fixed)));
    fixed += rowSpent;
    surplus -= rowSpent;
    surplus -= growToFit(data, rawDataWidths, surplus);
    if (surplus > 0 && data.length > 0) {
      const each = Math.floor(surplus / data.length);
      let rem = surplus - each * data.length;
      data = data.map((w) => {
        const extra = each + (rem > 0 ? 1 : 0);
        if (rem > 0) rem--;
        return w + extra;
      });
    }
  }
  const lefts = rowHeaderWidths.map((_, k) => rowHeaderWidths.slice(0, k).reduce((a, b) => a + b, 0));
  const valueCols = data.slice(0, dataWidths.length);
  const totalCols = showRowTotals ? data.slice(dataWidths.length) : [];
  const { sticky: stickyRowTotals, rights: totalRights } = stickyRowTotalsLayout(available, fixed, valueCols, totalCols);
  const total = fixed + data.reduce((a, b) => a + b, 0);
  return { compact, rowHeaderWidths, data, lefts, totalRights, stickyRowTotals, overflowsX: total > available, total };
}

const compactHeader = (r: number, dimName: (i: number) => string) => Array.from({ length: r }, (_, k) => dimName(k)).join(" › ");

function compactRowDims(level: number, levels: ReadonlySet<number>): number[] {
  let start = level - 1;
  while (start > 0 && !levels.has(start)) start--;
  return Array.from({ length: level - start }, (_, off) => start + off);
}

function PivotSortIcon({ dir, priority, accent, muted }: { dir: "asc" | "desc" | null; priority: number | null; accent: string; muted: string }) {
  if (!dir) {
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" style={{ flexShrink: 0, opacity: 0.35 }}>
        <path d="M5 1.5L7.8 4.3H2.2L5 1.5Z" fill={muted} />
        <path d="M5 8.5L2.2 5.7H7.8L5 8.5Z" fill={muted} />
      </svg>
    );
  }
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        {dir === "asc" ? <path d="M5 2L8.2 6.5H1.8L5 2Z" fill={accent} /> : <path d="M5 8L1.8 3.5H8.2L5 8Z" fill={accent} />}
      </svg>
      {priority !== null && (
        <span data-sort-priority={priority} style={{ fontSize: 9, fontWeight: 700, lineHeight: 1, color: accent }}>
          {priority}
        </span>
      )}
    </span>
  );
}
type P = ChartRendererProps;

// Apart from the model, so a style edit doesn't read a big result again.
function usePivotTable(result: P["result"], dimensions: QuerySpec["dimensions"], metrics: QuerySpec["metrics"], pivotColumns: QuerySpec["pivotColumns"]) {
  "use memo";
  return pivotTable(result, { dimensions, metrics, pivotColumns });
}

// Its own hook so React Compiler caches it on the data and style alone: a selection change or scroll then restyles rows
// without re-pivoting, re-formatting or re-measuring.
function usePivotModel(
  table: PivotTable,
  query: P["widget"]["query"],
  style: P["widget"]["style"],
  result: P["result"],
  dimensionFields: P["dimensionFields"],
  metricFields: P["metricFields"],
  propMetricLabels: P["metricLabels"],
  theme: P["theme"],
  calendar: P["calendar"],
) {
  "use memo";
  const c = pivotColumnCount(query);
  const r = query.dimensions.length - c;
  const metricCount = query.metrics.length;
  const metricLabels = labelMetrics(query.metrics, metricFields, propMetricLabels);
  const formats: NumberFormatSettings[] = query.metrics.map((m, i) => resolveMetricFormat(m, metricFields[i] ?? null, style));
  const fiscal = calendar?.fiscalYearStartMonth;
  const dimLabel = (value: ScalarValue, dimIndex: number) =>
    formatDimensionValue(value, dimensionFields[dimIndex] ?? null, query.dimensions[dimIndex]?.granularity, fiscal);
  const dimName = (i: number) => dimensionLabel(query.dimensions[i], dimensionFields[i] ?? null);

  const showRowTotals = style.pivotRowTotals !== false && c > 0 && table.rowTotals !== null;
  const showColumnTotals = style.pivotColumnTotals !== false && r > 0 && table.columnTotals !== null;
  const showGrand = showRowTotals && showColumnTotals && table.grandTotal !== null;
  const showMetricRow = c === 0 || metricCount > 1;
  const subtotals = style.pivotSubtotals !== false;
  const isGroup = (i: number) => (table.rowLevels[i] ?? r) < r;
  const leafRows = table.rowHeaders.flatMap((_, i) => (isGroup(i) ? [] : [i]));
  const levels = new Set(table.rowLevels);
  const hasGroups = leafRows.length < table.rowHeaders.length;
  const hasAllGroupLevels = r > 1 && Array.from({ length: r - 1 }, (_, k) => k + 1).every((l) => levels.has(l));
  const minLevel = levels.size > 0 ? Math.min(...levels) : r;
  const noteParts: string[] = [];
  if (table.truncatedRows) noteParts.push(`Showing the first ${leafRows.length} rows`);
  if (table.truncatedColumns) noteParts.push(`top ${table.columnHeaders.length} columns`);
  // A source's own row cap cuts rows off the bottom, like the row limit; the totals are still over every row.
  const cut = noteParts.length === 1 && table.truncatedColumns ? `Showing the ${noteParts[0]}` : noteParts.join(" · ");
  const note = result.truncated && table.truncatedRows ? `${cut} · the most this data source can return` : cut || null;

  const value = (v: PivotValues | null | undefined, m: number) => formatMetricValue(v?.[m] ?? null, metricFields[m] ?? null, formats[m]!);

  const formatting = compilePivotFormatting(style.conditionalFormatting, style.heatmaps, query, table, theme);

  // Merged header spans per leaf position, for the outline layout that shows no subtotal rows.
  const levelSpans = buildPivotRowSpans(table.rowHeaders, leafRows, r);
  return { table, c, r, metricCount, metricLabels, formats, dimLabel, dimName, showRowTotals, showColumnTotals, showGrand, showMetricRow, note, value, formatting, levelSpans, subtotals, leafRows, levels, hasGroups, hasAllGroupLevels, minLevel };
}

// The virtualizer mutates in place, so memoized reads would go stale. Only this hook opts out of React Compiler.
function usePivotVirtualizer(
  count: number,
  scrollRef: RefObject<HTMLDivElement | null>,
  width: number,
  bodyHeight: number,
  headerHeight: number,
) {
  "use no memo";
  // oxlint-disable-next-line react/incompatible-library -- @tanstack/react-virtual returns unmemoizable functions
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: OVERSCAN,
    scrollMargin: headerHeight,
    initialRect: { width: Math.max(0, width), height: Math.max(0, bodyHeight) },
  });
  if (count === 0) return { start: 0, end: -1 };
  const items = virtualizer.getVirtualItems();
  if (items.length === 0) {
    return { start: 0, end: Math.min(count - 1, Math.ceil(bodyHeight / ROW_H) + OVERSCAN) };
  }
  return {
    start: items[0]!.index,
    end: Math.min(count - 1, items[items.length - 1]!.index),
  };
}

type PivotModel = ReturnType<typeof usePivotModel>;

function usePivotLayout(model: PivotModel, metricFields: P["metricFields"], fontFamily: string, available: number, compactAvailable: number, sortable: boolean, multiSort: boolean) {
  "use memo";
  const { table, r, c, metricLabels, formats, showMetricRow, showRowTotals, showColumnTotals, showGrand, dimName, dimLabel, leafRows } = model;
  return pivotLayout({
    table,
    fontFamily,
    r,
    c,
    metricLabels,
    metricFields,
    formats,
    showMetricRow,
    showRowTotals,
    showColumnTotals,
    showGrand,
    sortable,
    multiSort,
    available,
    compactAvailable,
    leafRows,
    dimName,
    dimLabel,
  });
}

export function PivotRenderer(props: ChartRendererProps) {
  const { widget, result, dimensionFields, metricFields, metricLabels: propMetricLabels, theme, calendar, selectedValues, onElementClick, onElementContextMenu, sort, onHeaderSort, pivotToggled, onPivotToggle, width, height } = props;
  const scopeId = `qc-pivot-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollSizeRef, scrollBox] = useElementSize<HTMLDivElement>();
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const [scrollEdge, setScrollEdge] = useState<"start" | "mid" | "end">("start");
  const [focused, setFocused] = useState<{ table: PivotTable; row: number } | null>(null);

  const pivoted = usePivotTable(result, widget.query.dimensions, widget.query.metrics, widget.query.pivotColumns);
  const model = usePivotModel(pivoted, widget.query, widget.style, result, dimensionFields, metricFields, propMetricLabels, theme, calendar);
  const { table, c, r, metricCount, metricLabels, dimLabel, dimName, showRowTotals, showColumnTotals, showGrand, showMetricRow, note, value, formatting, levelSpans, subtotals, levels, hasGroups, hasAllGroupLevels, minLevel } =
    model;

  const activeSort: SortSpec[] = [];
  if (sort) {
    const seen = new Set<string>();
    for (const s of sort) {
      if (seen.has(s.column)) continue;
      const d = /^d(\d+)$/.exec(s.column);
      const m = /^m(\d+)$/.exec(s.column);
      if ((d && Number(d[1]) < r) || (m && Number(m[1]) < metricCount)) {
        seen.add(s.column);
        activeSort.push(s);
      }
    }
  }

  const headerRowCount = c + (showMetricRow ? 1 : 0);
  const footerRowCount = showColumnTotals ? 1 : 0;
  const bodyHeight = Math.max(0, height - (note ? NOTE_H : 0));
  const openAll = hasGroups ? openPivotRows(table, r, widget.style.pivotExpandLevels ?? r, new Set(pivotToggled)) : null;
  const openCount = openAll ? openAll.rows.length : model.leafRows.length;
  const availableFor = (rows: number) =>
    Math.max(0, width - ((headerRowCount + rows + footerRowCount) * ROW_H > bodyHeight ? VSCROLL_RESERVE : 0));
  // Room for a classic vertical scrollbar when the rows overflow, so stretching never forces a horizontal one.
  const available = availableFor(subtotals && hasAllGroupLevels ? openCount : model.leafRows.length);
  const compactAvailable = availableFor(openCount);

  const canSort = Boolean(onHeaderSort) && r > 0;
  const layout = usePivotLayout(model, metricFields, theme.fontFamily, available, compactAvailable, canSort, canSort && activeSort.length > 1);
  const { compact, stickyRowTotals } = layout;
  const scrolled = layout.overflowsX && scrollEdge !== "start";
  const scrolledRight = layout.overflowsX && scrollEdge !== "end";
  const rowHeaderCols = layout.rowHeaderWidths.length;
  // Outline rows need a group row per parent level; repeated adjacent dimensions omit those, so fall back to merged headers.
  const showGroups = compact ? hasGroups : subtotals && hasAllGroupLevels;
  const open = showGroups ? openAll : null;
  const shownRows = open ? open.rows : model.leafRows;
  const { start: visStart, end: visEnd } = usePivotVirtualizer(shownRows.length, scrollRef, width, bodyHeight, headerRowCount * ROW_H);
  const focusedRow = focused?.table === table ? focused.row : null;
  const focusedPos = focusedRow !== null ? shownRows.indexOf(focusedRow) : -1;

  // Drop stale focus tracking if a DOM update removes the focused control from <tbody> without firing blur.
  useEffect(() => {
    const tbody = tbodyRef.current;
    if (focusedRow === null || !tbody) return;
    const syncFocus = () => {
      const active = document.activeElement;
      if (!(active instanceof Element) || !tbody.contains(active)) {
        setFocused(null);
        return;
      }
      const row = Number(active.closest<HTMLTableRowElement>("tr[data-pivot-row]")?.dataset.pivotRow);
      if (row !== focusedRow) setFocused(Number.isFinite(row) ? { table, row } : null);
    };
    const observer = new MutationObserver(syncFocus);
    observer.observe(tbody, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [focusedRow, table]);
  const totalCols = rowHeaderCols + layout.data.length;

  const dark = isDarkColor(theme.surface);
  const line = gridLineColor(theme);
  const headerBg = dark ? withAlpha(theme.border, 0.35) : withAlpha(theme.background, 0.9);
  const hoverBg = withAlpha(theme.accent, dark ? 0.14 : 0.06);
  const selectedBg = withAlpha(theme.accent, dark ? 0.28 : 0.15);
  const stickyShadow = dark ? "4px 0 8px -2px rgba(0, 0, 0, 0.45)" : "4px 0 8px -2px rgba(15, 23, 42, 0.12)";
  const rightStickyShadow = dark ? "-4px 0 8px -2px rgba(0, 0, 0, 0.45)" : "-4px 0 8px -2px rgba(15, 23, 42, 0.12)";
  const totalTint = withAlpha(theme.mutedText, dark ? 0.08 : 0.04);
  const hasSelection = selectedValues.length > 0;
  const clickable = Boolean(onElementClick) && r > 0;

  const syncScrollEdge = (el: HTMLElement) => {
    const next = el.scrollLeft <= 0 ? "start" : el.scrollLeft + el.clientWidth >= el.scrollWidth - 1 ? "end" : "mid";
    setScrollEdge((prev) => (prev === next ? prev : next));
  };
  const onScroll = (e: UIEvent<HTMLDivElement>) => syncScrollEdge(e.currentTarget);

  const empty = table.rowHeaders.length === 0 || table.columnHeaders.length === 0 || metricCount === 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) syncScrollEdge(el);
  }, [scrollBox.width, scrollBox.height, width, bodyHeight, layout.total, empty]);

  const renderRow = (i: number, pos: number, segStart: number, segEnd: number) => {
    const tuple = table.rowHeaders[i]!;
    const level = table.rowLevels[i] ?? r;
    const group = level < r;
    const closed = open?.closed.has(i) ?? false;
    const first = r > 0 ? (tuple[0] ?? null) : null;
    const selected = r > 0 && isValueSelected(first, selectedValues);
    const dimmed = hasSelection && !selected;
    const click = (e: MouseEvent) => onElementClick?.(first, e.ctrlKey || e.metaKey || e.shiftKey);
    const contextMenu = onElementContextMenu && r > 0
      ? (e: MouseEvent) => {
        e.preventDefault();
        onElementContextMenu(first, e.clientX, e.clientY);
      }
      : undefined;
    const headers: ReactNode[] = [];
    if (r === 0) {
      headers.push(
        <th key="h" scope="row" className="qc-pv-rh" style={{ left: 0, fontWeight: 500, ...paintStyle(formatting?.rowHeader(i, 0), theme.surface, true) }}>
          All
        </th>,
      );
    }
    // One header cell per row dimension, merged down over its group without subtotal rows; one indented cell when compact.
    const cells: { col: number; dim: number | null; rowSpan: number; rows: readonly number[] }[] = compact
      ? [{ col: 0, dim: level - 1, rowSpan: 1, rows: [i] }]
      : Array.from({ length: r }, (_, k) => {
          if (!showGroups) {
            const clipped = clippedPivotRowSpan(levelSpans[k]!, pos, segStart, segEnd);
            return clipped ? { col: k, dim: k, rowSpan: clipped.rowSpan, rows: clipped.rows } : null;
          }
          return { col: k, dim: k === level - 1 ? k : null, rowSpan: 1, rows: [i] };
        }).filter((cell) => cell !== null);
    for (const { col: k, dim, rowSpan: span, rows } of r > 0 ? cells : []) {
      const last = k === rowHeaderCols - 1;
      const compactDims = compact && dim !== null ? compactRowDims(level, levels) : null;
      const raw = dim === null ? null : (tuple[dim] ?? null);
      const headerPaint = dim === null ? undefined : formatting?.rowHeader(i, dim, rows);
      // A muted blank label, unless a rule sets the text colour (muted grey on a rule's background can be unreadable).
      const isNull = compactDims ? compactDims.every((d) => (tuple[d] ?? null) === null) : dim !== null && raw === null;
      const nullColor = isNull && !headerPaint?.color ? theme.mutedText : undefined;
      const label = dim === null ? "" : compactDims ? compactDims.map((d) => dimLabel(tuple[d] ?? null, d)).join(" › ") : dimLabel(raw, dim);
      const boxShadow = [selected && k === 0 ? `inset 3px 0 0 ${theme.accent}` : "", last && scrolled ? stickyShadow : ""].filter(Boolean).join(", ");
      const indent = compact ? (level - minLevel) * INDENT : 0;
      const toggles = group && dim === level - 1 && onPivotToggle !== undefined;
      const textStyle = { color: nullColor ?? "inherit", fontStyle: isNull ? "italic" : undefined, paddingLeft: toggles ? 0 : PAD_X + indent };
      const labelEl =
        dim === null ? null : clickable ? (
          <button
            type="button"
            className="qc-pv-btn qc-nodrag"
            // One tab stop per first-dimension group; inner levels repeat the same filter for the pointer.
            tabIndex={dim === (compact ? minLevel - 1 : 0) ? 0 : -1}
            // Every level filters by the row's first value, so the tooltip names that value.
            title={`Filter by ${dimLabel(first, 0)}`}
            aria-pressed={selected}
            onClick={click}
            onContextMenu={contextMenu}
            style={textStyle}
          >
            {label}
          </button>
        ) : (
          <span className="qc-pv-txt" title={label} style={{ ...textStyle, color: nullColor }}>
            {label}
          </span>
        );
      headers.push(
        <th
          key={k}
          scope={group ? "rowgroup" : span > 1 ? "rowgroup" : "row"}
          rowSpan={span > 1 ? span : undefined}
          className="qc-pv-rh"
          style={{
            left: layout.lefts[k],
            verticalAlign: span > 1 ? "top" : "middle",
            borderRight: last ? `1px solid ${line}` : undefined,
            boxShadow: boxShadow || undefined,
            fontWeight: group ? 600 : undefined,
            ...(selected ? tint(selectedBg, theme.surface) : {}),
            // A formatting rule's colours show over the selection tint; the selection keeps its accent edge.
            ...paintStyle(headerPaint, theme.surface, true),
          }}
        >
          {toggles ? (
            <div className="qc-pv-cell" style={{ paddingLeft: indent + PAD_X - 4 }}>
              <button
                type="button"
                data-no-shortcuts
                className="qc-pv-tog qc-nodrag"
                aria-expanded={!closed}
                aria-label={`${closed ? "Expand" : "Collapse"} ${label}`}
                title={closed ? "Expand" : "Collapse"}
                onClick={(e) => {
                  e.stopPropagation();
                  onPivotToggle(pivotGroupKey(tuple, level));
                }}
              >
                <svg width="10" height="10" viewBox="0 0 20 20" aria-hidden="true" style={{ transform: closed ? undefined : "rotate(90deg)" }}>
                  <path d="m7 5 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              {labelEl}
            </div>
          ) : (
            labelEl
          )}
        </th>,
      );
    }
    const showValues = !group || subtotals || closed;
    const rowCells = table.cells[i]!;
    const valueCells: ReactNode[] = [];
    for (let j = 0; j < rowCells.length; j++) {
      const cell = rowCells[j];
      for (let m = 0; m < metricCount; m++) {
        // An open group heading when Subtotals is off carries no values; a closed group still shows its values.
        const text = showValues ? value(cell, m) : "";
        valueCells.push(
          <td
            key={`${j}:${m}`}
            className={`qc-pv-num${m === 0 && j > 0 && c > 0 ? " qc-pv-group" : ""}${group && showValues ? " qc-pv-total" : ""}`}
            title={text || undefined}
            style={paintStyle(formatting?.cell(i, j, m), theme.surface)}
          >
            {text}
          </td>,
        );
      }
    }
    const rowTotalCells = showRowTotals
      ? Array.from({ length: metricCount }, (_, m) => {
          const text = showValues ? value(table.rowTotals![i], m) : "";
          return (
            <td
              key={`t:${m}`}
              className={`${m === 0 ? "qc-pv-num qc-pv-total qc-pv-group" : "qc-pv-num qc-pv-total"}${stickyRowTotals ? " qc-pv-rt" : ""}`}
              title={text || undefined}
              style={
                stickyRowTotals
                  ? {
                      right: layout.totalRights[m] ?? 0,
                      boxShadow: m === 0 && scrolledRight ? rightStickyShadow : undefined,
                    }
                  : undefined
              }
            >
              {text}
            </td>
          );
        })
      : null;
    return (
      <tr
        key={i}
        data-pivot-row={i}
        aria-rowindex={headerRowCount + pos + 1}
        className={group ? "qc-pv-sub" : undefined}
        aria-selected={selected || undefined}
        style={{ opacity: dimmed ? 0.4 : 1, fontWeight: selected ? 600 : undefined, backgroundColor: selected ? selectedBg : undefined }}
      >
        {headers}
        {valueCells}
        {rowTotalCells}
      </tr>
    );
  };
  // Keep the focused row and neighbouring group tab stops mounted across virtual scroll so keyboard navigation stays inside the table.
  const extraStops: number[] = [];
  if (visEnd >= visStart && r > 0) {
    if (!showGroups) {
      if (clickable) {
        const startSpan = levelSpans[0]?.[visStart];
        const prev = startSpan && startSpan.firstPos > 0 ? levelSpans[0]![startSpan.firstPos - 1]!.firstPos : -1;
        const endSpan = levelSpans[0]?.[visEnd];
        const next = endSpan && endSpan.lastPos + 1 < shownRows.length ? endSpan.lastPos + 1 : -1;
        if (prev >= 0) extraStops.push(prev);
        if (next >= 0) extraStops.push(next);
      }
    } else {
      const hasTabStop = (pos: number) => {
        const level = table.rowLevels[shownRows[pos]!] ?? r;
        return (level < r && onPivotToggle !== undefined) || (clickable && level === (compact ? minLevel : 1));
      };
      for (let pos = visStart - 1; pos >= 0; pos--) {
        if (hasTabStop(pos)) {
          extraStops.push(pos);
          break;
        }
      }
      for (let pos = visEnd + 1; pos < shownRows.length; pos++) {
        if (hasTabStop(pos)) {
          extraStops.push(pos);
          break;
        }
      }
    }
  }
  const segments = pivotVirtualSegments(visStart, visEnd, focusedPos, !showGroups, extraStops);
  const body: ReactNode[] = [];
  let cursor = 0;
  for (const [segStart, segEnd] of segments) {
    if (segStart > cursor) {
      body.push(
        <tr key={`spacer-${cursor}`} aria-hidden="true" className="qc-pv-spacer">
          <td colSpan={totalCols} style={{ height: (segStart - cursor) * ROW_H }} />
        </tr>,
      );
    }
    for (let pos = segStart; pos <= segEnd; pos++) {
      body.push(renderRow(shownRows[pos]!, pos, segStart, segEnd));
    }
    cursor = segEnd + 1;
  }
  if (cursor < shownRows.length) {
    body.push(
      <tr key="spacer-bottom" aria-hidden="true" className="qc-pv-spacer">
        <td colSpan={totalCols} style={{ height: (shownRows.length - cursor) * ROW_H }} />
      </tr>,
    );
  }

  if (empty) {
    return <EmptyState width={width} height={height} theme={theme} />;
  }

  const sortInfo = (column: string) => {
    const idx = activeSort.findIndex((s) => s.column === column);
    if (idx < 0) return null;
    return { dir: activeSort[idx]!.dir, priority: activeSort.length > 1 ? idx + 1 : null };
  };
  const ariaSortOf = (column: string): "ascending" | "descending" | "none" | undefined => {
    if (!canSort) return undefined;
    const info = sortInfo(column);
    return info?.dir === "asc" ? "ascending" : info?.dir === "desc" ? "descending" : "none";
  };
  const sortButton = (column: string, label: string, align: "left" | "right", sortName = label) => {
    const info = sortInfo(column);
    return (
      <button
        type="button"
        className="qc-pv-hbtn qc-nodrag"
        title={`Sort by ${sortName} (Shift+click for secondary sort)`}
        onClick={(e) => onHeaderSort!(column, e.shiftKey)}
        style={{ justifyContent: align === "right" ? "flex-end" : "flex-start", color: info ? theme.text : undefined }}
      >
        <span className="qc-pv-txt">{label}</span>
        <PivotSortIcon dir={info?.dir ?? null} priority={info?.priority ?? null} accent={theme.accent} muted={theme.mutedText} />
      </button>
    );
  };

  const stickyTotalStyle = (right: number, first: boolean, zIndex: number): CSSProperties => ({
    right,
    zIndex,
    boxShadow: first && scrolledRight ? rightStickyShadow : undefined,
  });

  const stickyCorner = (k: number, last: boolean) => ({
    left: layout.lefts[k] ?? 0,
    zIndex: 3,
    borderRight: last ? `1px solid ${line}` : undefined,
    boxShadow: last && scrolled ? stickyShadow : undefined,
  });
  const rowDimCorner = () =>
    Array.from({ length: rowHeaderCols }, (_, k) => {
      const label = r === 0 ? "" : compact ? compactHeader(r, dimName) : dimName(k);
      const col = `d${compact ? 0 : k}`;
      return (
        <th
          key={`rh-${k}`}
          scope="col"
          aria-sort={ariaSortOf(col)}
          className={canSort ? "qc-pv-corner qc-pv-sort-th" : "qc-pv-corner"}
          style={{ ...stickyCorner(k, k === rowHeaderCols - 1), textAlign: "left" }}
        >
          {canSort ? (
            sortButton(col, label, "left", dimName(compact ? 0 : k))
          ) : (
            <span className="qc-pv-txt" title={label || undefined}>
              {label}
            </span>
          )}
        </th>
      );
    });
  const head: ReactNode[] = Array.from({ length: c }, (_, level) => {
    const lastHeaderRow = level === headerRowCount - 1;
    const cornerCells: ReactNode[] = lastHeaderRow
      ? rowDimCorner()
      : [
          <th key="corner" colSpan={rowHeaderCols} className="qc-pv-corner" title={dimName(r + level)} style={{ ...stickyCorner(0, true), textAlign: "right", fontWeight: 500 }}>
            <span className="qc-pv-txt">{dimName(r + level)}</span>
          </th>,
        ];
    const spanCells = spans(table.columnHeaders, level).map((span) => {
      const raw = table.columnHeaders[span.start]![level] ?? null;
      const label = dimLabel(raw, r + level);
      return (
        <th
          key={span.start}
          scope="colgroup"
          colSpan={span.size * metricCount}
          className={span.start > 0 ? "qc-pv-ch qc-pv-group" : "qc-pv-ch"}
          title={`${dimName(r + level)}: ${label}`}
          style={{
            textAlign: level === c - 1 && metricCount === 1 ? "right" : "left",
            color: raw === null ? theme.mutedText : undefined,
            fontStyle: raw === null ? "italic" : undefined,
            ...paintStyle(formatting?.columnHeader(span.start, span.size), theme.surface, true),
          }}
        >
          <span className="qc-pv-txt">{label}</span>
        </th>
      );
    });
    const totalSortable = canSort && !showMetricRow;
    const totalCell =
      level === 0 && showRowTotals ? (
        <th
          key="total"
          scope={showMetricRow ? "colgroup" : "col"}
          aria-sort={totalSortable ? ariaSortOf("m0") : undefined}
          colSpan={metricCount}
          rowSpan={c}
          className={`qc-pv-ch qc-pv-group${totalSortable ? " qc-pv-sort-th" : ""}${stickyRowTotals ? " qc-pv-rt" : ""}`}
          style={{
            textAlign: metricCount === 1 ? "right" : "left",
            verticalAlign: c > 1 ? "bottom" : "middle",
            ...(stickyRowTotals ? stickyTotalStyle(0, true, 2) : {}),
          }}
        >
          {totalSortable ? sortButton("m0", "Total", "right", metricLabels[0] ?? "Total") : "Total"}
        </th>
      ) : null;
    return (
      <tr key={`level-${level}`} aria-rowindex={level + 1}>
        {cornerCells}
        {spanCells}
        {totalCell}
      </tr>
    );
  });
  if (showMetricRow) {
    const cells: ReactNode[] = rowDimCorner();
    const groups = table.columnHeaders.length + (showRowTotals ? 1 : 0);
    for (let j = 0; j < groups; j++) {
      // A column rule paints the metric names under its column too; the Total group (j past the columns) never is.
      const isTotalGroup = j === table.columnHeaders.length;
      const paint = !isTotalGroup ? formatting?.columnHeader(j) : undefined;
      const metricSortable = canSort && (c === 0 || isTotalGroup);
      for (let m = 0; m < metricCount; m++) {
        const col = `m${m}`;
        cells.push(
          <th
            key={`${j}:${m}`}
            scope="col"
            aria-sort={metricSortable ? ariaSortOf(col) : undefined}
            className={`${m === 0 && j > 0 ? "qc-pv-ch qc-pv-group" : "qc-pv-ch"}${metricSortable ? " qc-pv-sort-th" : ""}${isTotalGroup && stickyRowTotals ? " qc-pv-rt" : ""}`}
            title={metricSortable ? undefined : metricLabels[m]}
            style={{
              textAlign: "right",
              ...paintStyle(paint, theme.surface, true),
              ...(isTotalGroup && stickyRowTotals ? stickyTotalStyle(layout.totalRights[m] ?? 0, m === 0, 2) : {}),
            }}
          >
            {metricSortable ? sortButton(col, metricLabels[m] ?? "", "right") : <span className="qc-pv-txt">{metricLabels[m]}</span>}
          </th>,
        );
      }
    }
    head.push(<tr key="metrics" aria-rowindex={c + 1}>{cells}</tr>);
  }

  const footer = showColumnTotals ? (
    <tfoot>
      <tr data-pivot-totals="true" aria-rowindex={headerRowCount + shownRows.length + 1}>
        <th scope="row" colSpan={rowHeaderCols} className="qc-pv-rh qc-pv-foot" style={{ left: 0, zIndex: 3, borderRight: `1px solid ${line}`, boxShadow: scrolled ? stickyShadow : undefined }}>
          <span className="qc-pv-txt">Total</span>
        </th>
        {table.columnHeaders.flatMap((_, j) =>
          Array.from({ length: metricCount }, (_, m) => {
            const text = value(table.columnTotals![j], m);
            return (
              <td key={`${j}:${m}`} className={m === 0 && j > 0 && c > 0 ? "qc-pv-num qc-pv-foot qc-pv-group" : "qc-pv-num qc-pv-foot"} title={text || undefined}>
                {text}
              </td>
            );
          }),
        )}
        {showRowTotals &&
          Array.from({ length: metricCount }, (_, m) => {
            const text = showGrand ? value(table.grandTotal, m) : "";
            return (
              <td
                key={`g:${m}`}
                className={`${m === 0 ? "qc-pv-num qc-pv-foot qc-pv-group" : "qc-pv-num qc-pv-foot"}${stickyRowTotals ? " qc-pv-rt" : ""}`}
                title={text || undefined}
                style={stickyRowTotals ? stickyTotalStyle(layout.totalRights[m] ?? 0, m === 0, 2) : undefined}
              >
                {text}
              </td>
            );
          })}
      </tr>
    </tfoot>
  ) : null;

  const s = `.${scopeId}`;
  const css = `
${s} table{border-collapse:separate;border-spacing:0;table-layout:fixed;font-size:12px;color:${theme.text}}
${s} th,${s} td{height:${ROW_H}px;box-sizing:border-box;padding:0 ${PAD_X}px;border-bottom:1px solid ${line};white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
${s} thead{position:sticky;top:0;z-index:4}
${s} thead th{font-size:11px;font-weight:600;letter-spacing:0.02em;color:${theme.mutedText};background-color:${theme.surface};background-image:linear-gradient(${headerBg},${headerBg});border-bottom-color:${theme.border}}
${s} thead .qc-pv-ch{color:${theme.text}}
${s} thead th.qc-pv-sort-th{padding:0}
${s} .qc-pv-hbtn{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:4px;width:100%;min-height:${ROW_H - 1}px;padding:0 ${PAD_X}px;cursor:pointer;user-select:none}
${s} .qc-pv-hbtn:hover{color:${theme.text}}
${s} .qc-pv-hbtn:focus-visible{outline:2px solid ${theme.accent};outline-offset:-2px}
${s} .qc-pv-corner{position:sticky}
${s} .qc-pv-rt{position:sticky}
${s} .qc-pv-rh{position:sticky;z-index:1;background-color:${theme.surface};text-align:left;font-weight:400;padding:0}
${s} .qc-pv-rh>.qc-pv-txt{display:block;padding:0 ${PAD_X}px;line-height:${ROW_H - 1}px}
${s} .qc-pv-btn{all:unset;box-sizing:border-box;display:block;width:100%;min-height:${ROW_H - 1}px;line-height:${ROW_H - 1}px;padding:0 ${PAD_X}px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}
${s} .qc-pv-btn:focus-visible{outline:2px solid ${theme.accent};outline-offset:-2px}
${s} .qc-pv-txt{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${s} .qc-pv-cell{display:flex;align-items:center;min-height:${ROW_H - 1}px}
${s} .qc-pv-cell>.qc-pv-txt,${s} .qc-pv-cell>.qc-pv-btn{flex:1;min-width:0}
${s} .qc-pv-cell>.qc-pv-txt{padding-right:${PAD_X}px}
${s} .qc-pv-tog{all:unset;box-sizing:border-box;flex:none;width:${TOGGLE_W}px;height:${ROW_H - 1}px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${theme.mutedText};border-radius:4px}
${s} .qc-pv-tog:hover{color:${theme.text}}
${s} .qc-pv-tog:focus-visible{outline:2px solid ${theme.accent};outline-offset:-2px}
${s} .qc-pv-num{text-align:right;font-variant-numeric:tabular-nums}
${s} .qc-pv-group{border-left:1px solid ${line}}
${s} tbody .qc-pv-total{background-color:${totalTint};font-weight:600}
${s} tbody .qc-pv-rt{z-index:1;background-color:${theme.surface};background-image:linear-gradient(${totalTint},${totalTint})}
${s} tbody .qc-pv-sub>th{background-image:linear-gradient(${totalTint},${totalTint})}
${s} tbody tr:not(.qc-pv-spacer):hover>td{background-image:linear-gradient(${hoverBg},${hoverBg})}
${s} tbody tr:not(.qc-pv-spacer):hover>th{background-image:linear-gradient(${hoverBg},${hoverBg})}
${s} tbody tr:not(.qc-pv-spacer):hover>td.qc-pv-rt{background-image:linear-gradient(${hoverBg},${hoverBg}),linear-gradient(${totalTint},${totalTint})}
${s} tbody tr[aria-selected="true"]>td.qc-pv-rt{background-image:linear-gradient(${totalTint},${totalTint}),linear-gradient(${selectedBg},${selectedBg})}
${s} tbody tr[aria-selected="true"]:hover>td.qc-pv-rt{background-image:linear-gradient(${hoverBg},${hoverBg}),linear-gradient(${totalTint},${totalTint}),linear-gradient(${selectedBg},${selectedBg})}
${s} tbody .qc-pv-spacer>td{height:0;padding:0;border:none;background:transparent;pointer-events:none}
${s} tfoot{position:sticky;bottom:0;z-index:4}
${s} tfoot th,${s} tfoot td{font-weight:600;background-color:${theme.surface};background-image:linear-gradient(${headerBg},${headerBg});border-top:1px solid ${theme.border};border-bottom:none}
${s} tfoot .qc-pv-rh{padding:0}
`;

  return (
    <div className={scopeId} style={{ width: Math.max(0, width), height: Math.max(0, height), display: "flex", flexDirection: "column", fontFamily: theme.fontFamily }}>
      <style>{css}</style>
      <div
        ref={(el) => {
          scrollRef.current = el;
          const cleanup = scrollSizeRef(el);
          return () => {
            scrollRef.current = null;
            if (typeof cleanup === "function") cleanup();
          };
        }}
        onScroll={onScroll}
        data-pivot-scroll="true"
        style={{
          width: Math.max(0, width),
          height: bodyHeight,
          overflow: "auto",
          position: "relative",
          scrollPaddingTop: headerRowCount * ROW_H,
          scrollPaddingBottom: showColumnTotals ? ROW_H : 0,
        }}
      >
        <table aria-rowcount={headerRowCount + shownRows.length + (showColumnTotals ? 1 : 0)} style={{ width: layout.total }}>
          <colgroup>
            {layout.rowHeaderWidths.map((w, k) => (
              <col key={`r${k}`} style={{ width: w }} />
            ))}
            {layout.data.map((w, k) => (
              <col key={`d${k}`} style={{ width: w }} />
            ))}
          </colgroup>
          <thead>{head}</thead>
          <tbody
            ref={tbodyRef}
            onFocus={(e) => {
              const row = Number((e.target as HTMLElement).closest<HTMLTableRowElement>("tr[data-pivot-row]")?.dataset.pivotRow);
              setFocused(Number.isFinite(row) ? { table, row } : null);
            }}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(null);
            }}
          >
            {body}
          </tbody>
          {footer}
        </table>
      </div>
      {note && (
        <div
          data-pivot-note="true"
          title={note}
          style={{ height: NOTE_H, flex: "none", display: "flex", alignItems: "center", padding: `0 ${PAD_X}px`, fontSize: 11, color: theme.mutedText, borderTop: `1px solid ${line}` }}
        >
          <span className="qc-pv-txt">{note}</span>
        </div>
      )}
    </div>
  );
}
