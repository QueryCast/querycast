import type { QueryResult } from "../../query/result";
import type { QuerySpec, ScalarValue } from "../../document/types";
import {
  PIVOT_CELLS_COLUMN,
  PIVOT_COLUMN_RANK_COLUMN,
  PIVOT_KIND_COLUMN,
  PIVOT_ROW_LEVEL_COLUMN,
  PIVOT_TOTAL_COLUMNS_COLUMN,
  PIVOT_TOTAL_ROWS_COLUMN,
  pivotColumnCount,
} from "../../query/pivotQuery";
import { toNumericValue } from "./options";

export type PivotValues = (number | null)[];

export type PivotTable = {
  rowHeaders: ScalarValue[][];
  /**
   * How many row dimensions each row is grouped by: the row dimension count for the most detailed rows, fewer for a
   * group's subtotal row, which comes before the rows of its group.
   */
  rowLevels: number[];
  columnHeaders: ScalarValue[][];
  cells: PivotValues[][];
  rowTotals: PivotValues[] | null;
  columnTotals: PivotValues[] | null;
  grandTotal: PivotValues | null;
  totalRowCount: number;
  totalColumnCount: number;
  truncatedRows: boolean;
  truncatedColumns: boolean;
};

// Packed cells are text, so they skip the -0 normalisation numeric result columns get.
function packedValue(v: string): number | null {
  const n = v === "" ? null : toNumericValue(v);
  return n === 0 ? 0 : n;
}

/** `groups: false` leaves out the subtotal rows of groups. */
export function pivotTable(result: QueryResult, query: Pick<QuerySpec, "dimensions" | "metrics" | "pivotColumns">, { groups = true } = {}): PivotTable {
  const c = pivotColumnCount(query);
  const r = query.dimensions.length - c;
  const metricCount = query.metrics.length;
  const col = (name: string, fallback: number) => {
    const i = result.columns.indexOf(name);
    return i >= 0 ? i : fallback;
  };
  const dimCols = query.dimensions.map((_, i) => col(`d${i}`, i));
  const metricCols = query.metrics.map((_, i) => col(`m${i}`, query.dimensions.length + i));
  const kindCol = col(PIVOT_KIND_COLUMN, -1);
  const cnCol = col(PIVOT_COLUMN_RANK_COLUMN, -1);
  const totalRowsCol = col(PIVOT_TOTAL_ROWS_COLUMN, -1);
  const totalColsCol = col(PIVOT_TOTAL_COLUMNS_COLUMN, -1);
  const levelCol = col(PIVOT_ROW_LEVEL_COLUMN, -1);
  const cellsCol = col(PIVOT_CELLS_COLUMN, -1);

  const values = (row: unknown[]): PivotValues => metricCols.map((i) => toNumericValue(row[i]));
  const tuple = (row: unknown[], from: number, to: number) => dimCols.slice(from, to).map((i) => (row[i] ?? null) as ScalarValue);

  const rowHeaders: ScalarValue[][] = [];
  const rowLevels: number[] = [];
  const rowValues: PivotValues[] = [];
  const packedCells: unknown[] = [];
  const columnHeaders: ScalarValue[][] = [];
  const columnValues: PivotValues[] = [];
  /** Where the column with a given `__cn` is shown. */
  const columnAt = new Map<string, number>();
  let all: PivotValues | null = null;
  let totalRowCount = 0;
  let totalColumnCount = 0;

  // The query returns rows and columns in the order they are shown.
  for (const row of result.rows) {
    const kind = row[kindCol];
    if (kind === "all") {
      all = values(row);
    } else if (kind === "col") {
      totalColumnCount = toNumericValue(row[totalColsCol]) ?? 0;
      columnAt.set(String(row[cnCol]), columnHeaders.length);
      columnHeaders.push(tuple(row, r, r + c));
      columnValues.push(values(row));
    } else if (kind === "row") {
      totalRowCount = toNumericValue(row[totalRowsCol]) ?? 0;
      const level = levelCol >= 0 ? (toNumericValue(row[levelCol]) ?? r) : r;
      if (level < r && !groups) continue;
      rowHeaders.push(tuple(row, 0, r));
      rowLevels.push(level);
      rowValues.push(values(row));
      packedCells.push(row[cellsCol]);
    }
  }

  const empty: PivotValues = new Array<number | null>(metricCount).fill(null);
  let cells: PivotValues[][];
  let rowTotals: PivotValues[] | null = null;
  let columnTotals: PivotValues[] | null = null;
  let grandTotal: PivotValues | null = null;
  // With no row (or column) dimensions the whole grid is one row (or column), whose values are the other axis's totals.
  if (r > 0 && c > 0) {
    const colCount = columnHeaders.length;
    cells = packedCells.map((packed) => {
      const out = new Array<PivotValues>(colCount).fill(empty);
      if (typeof packed !== "string" || packed.length === 0) return out;
      let start = 0;
      const len = packed.length;
      while (start <= len) {
        let end = packed.indexOf("|", start);
        if (end < 0) end = len;
        const colon = packed.indexOf(":", start);
        if (colon >= start && colon < end) {
          const at = columnAt.get(packed.slice(start, colon));
          if (at !== undefined) {
            if (metricCount === 1) {
              out[at] = [packedValue(packed.slice(colon + 1, end))];
            } else if (metricCount === 0) {
              out[at] = [];
            } else {
              const vals: PivotValues = [];
              let vStart = colon + 1;
              while (vStart <= end) {
                let vEnd = packed.indexOf(",", vStart);
                if (vEnd < 0 || vEnd > end) vEnd = end;
                vals.push(packedValue(packed.slice(vStart, vEnd)));
                vStart = vEnd + 1;
              }
              out[at] = vals;
            }
          }
        }
        start = end + 1;
      }
      return out;
    });
    if (rowValues.length > 0) rowTotals = rowValues;
    if (columnValues.length > 0) columnTotals = columnValues;
    grandTotal = all;
  } else if (r > 0) {
    cells = rowValues.map((v) => [v]);
    if (rowHeaders.length > 0) columnHeaders.push([]);
    if (all) columnTotals = [all];
  } else {
    const body = c > 0 ? columnValues : all ? [all] : [];
    cells = body.length > 0 ? [body] : [];
    if (body.length > 0) {
      rowHeaders.push([]);
      rowLevels.push(0);
      if (c === 0) columnHeaders.push([]);
    }
    if (c > 0 && all) rowTotals = [all];
  }

  return {
    rowHeaders,
    rowLevels,
    columnHeaders,
    cells,
    rowTotals,
    columnTotals,
    grandTotal,
    totalRowCount,
    totalColumnCount,
    truncatedRows: r > 0 && totalRowCount > rowLevels.filter((l) => l === r).length,
    truncatedColumns: c > 0 && totalColumnCount > columnHeaders.length,
  };
}

/** Names a group by its row dimension values, so it stays open or closed across refreshes. */
export function pivotGroupKey(tuple: readonly ScalarValue[], level: number): string {
  return JSON.stringify(tuple.slice(0, level));
}

/**
 * The rows outside every closed group, in order, and which of them are closed groups. A group starts closed when its
 * level is `openLevels` or deeper; `toggled` flips that one group.
 */
export function openPivotRows(table: Pick<PivotTable, "rowHeaders" | "rowLevels">, r: number, openLevels: number, toggled: ReadonlySet<string>) {
  const rows: number[] = [];
  const closed = new Set<number>();
  let closedAt = Infinity;
  table.rowHeaders.forEach((tuple, i) => {
    const level = table.rowLevels[i] ?? r;
    if (level > closedAt) return;
    closedAt = Infinity;
    rows.push(i);
    if (level < r && level >= openLevels !== toggled.has(pivotGroupKey(tuple, level))) {
      closed.add(i);
      closedAt = level;
    }
  });
  return { rows, closed };
}

const MIN_STICKY_VALUE_VIEW = 56;
const MAX_STICKY_VALUE_VIEW = 90;

/**
 * Right offsets for sticky row-total columns, and whether they can pin while keeping value columns visible on narrow
 * widgets.
 */
export function stickyRowTotalsLayout(
  available: number,
  fixed: number,
  valueWidths: readonly number[],
  totalWidths: readonly number[],
): { sticky: boolean; rights: number[] } {
  const rowTotalsWidth = totalWidths.reduce((a, b) => a + b, 0);
  const tableWidth = fixed + valueWidths.reduce((a, b) => a + b, 0) + rowTotalsWidth;
  const minValueView = Math.max(MIN_STICKY_VALUE_VIEW, Math.min(MAX_STICKY_VALUE_VIEW, valueWidths.reduce((a, b) => Math.max(a, b), 0)));
  const sticky = totalWidths.length > 0 && tableWidth > available && available - fixed - rowTotalsWidth >= minValueView;
  const rights = totalWidths.map((_, m) => totalWidths.slice(m + 1).reduce((a, b) => a + b, 0));
  return { sticky, rights };
}

export type PivotRowSpan = { firstPos: number; lastPos: number; rows: number[] };

/**
 * For each row-dimension level `k`, maps each leaf position `pos` to the contiguous group span covering it so a
 * virtualized row window can clip `rowSpan` cleanly at its edges.
 */
export function buildPivotRowSpans(rowHeaders: readonly ScalarValue[][], leafRows: readonly number[], r: number): PivotRowSpan[][] {
  return Array.from({ length: r }, (_, k) => {
    const byPos = new Array<PivotRowSpan>(leafRows.length);
    let current: PivotRowSpan | null = null;
    let prevTuple: readonly ScalarValue[] | null = null;
    for (let pos = 0; pos < leafRows.length; pos++) {
      const rowIndex = leafRows[pos]!;
      const tuple = rowHeaders[rowIndex]!;
      let same = current !== null && prevTuple !== null;
      for (let d = 0; same && d <= k; d++) if (tuple[d] !== prevTuple![d]) same = false;
      if (same) {
        current!.lastPos = pos;
        current!.rows.push(rowIndex);
      } else {
        current = { firstPos: pos, lastPos: pos, rows: [rowIndex] };
        prevTuple = tuple;
      }
      byPos[pos] = current!;
    }
    return byPos;
  });
}

/**
 * Clipped `rowSpan` and full logical row indexes for column `k` at visible position `pos` inside `[startPos, endPos]`,
 * or `null` when covered by an earlier row's `rowSpan` in the same window.
 */
export function clippedPivotRowSpan(
  levelSpans: readonly PivotRowSpan[],
  pos: number,
  startPos: number,
  endPos: number,
): { rowSpan: number; rows: readonly number[] } | null {
  const span = levelSpans[pos];
  if (!span) return null;
  if (pos > startPos && levelSpans[pos - 1] === span) return null;
  return { rowSpan: Math.min(span.lastPos, endPos) - pos + 1, rows: span.rows };
}

/**
 * Row segments `[startPos, endPos]` to mount for a virtualized pivot body: the visible window, any focused row (so
 * focus never drops across scroll jumps), and optional previous/next tab-stop rows outside the window (so Tab/Shift+Tab
 * reaches the neighbouring group even when the current group spans past the mounted window).
 */
export function pivotVirtualSegments(
  visStart: number,
  visEnd: number,
  focusedPos: number,
  splitAtFocus: boolean,
  extraStops: readonly number[] = [],
): [number, number][] {
  if (visEnd < visStart) return [];
  const before = [...new Set([focusedPos, ...extraStops].filter((p) => p >= 0 && p < visStart))].sort((a, b) => a - b);
  const after = [...new Set([focusedPos, ...extraStops].filter((p) => p > visEnd))].sort((a, b) => a - b);
  let winStart = visStart;
  if (before.length > 0 && before[before.length - 1] === visStart - 1) {
    winStart = before.pop()!;
  }
  const segments: [number, number][] = before.map((p) => [p, p]);
  if (splitAtFocus && focusedPos > winStart && focusedPos <= visEnd) {
    segments.push([winStart, focusedPos - 1], [focusedPos, visEnd]);
  } else {
    segments.push([winStart, visEnd]);
  }
  for (const p of after) segments.push([p, p]);
  return segments;
}
