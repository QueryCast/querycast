import type { QueryResult } from "../../query/result";
import type { QuerySpec, ScalarValue } from "../../document/types";
import { pivotColumnCount } from "../../query/pivotQuery";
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

type Axis = { keys: Map<string, number>; entries: { tuple: ScalarValue[]; rank: number; level: number }[] };

function newAxis(): Axis {
  return { keys: new Map(), entries: [] };
}

function tupleKey(tuple: ScalarValue[]): string {
  return JSON.stringify(tuple);
}

function register(axis: Axis, tuple: ScalarValue[], rank: number | null, level = tuple.length): number {
  const key = tupleKey([...tuple, level]);
  const found = axis.keys.get(key);
  if (found !== undefined) return found;
  axis.entries.push({ tuple, rank: rank ?? Number.MAX_SAFE_INTEGER, level });
  axis.keys.set(key, axis.entries.length - 1);
  return axis.entries.length - 1;
}

function settle(axis: Axis): { tuples: ScalarValue[][]; levels: number[]; position: number[] } {
  const order = axis.entries.map((_, i) => i).sort((a, b) => axis.entries[a]!.rank - axis.entries[b]!.rank || a - b);
  const position = new Array<number>(order.length);
  order.forEach((old, i) => (position[old] = i));
  return { tuples: order.map((i) => axis.entries[i]!.tuple), levels: order.map((i) => axis.entries[i]!.level), position };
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
  const kindCol = col("__kind", -1);
  const rnCol = col("__rn", -1);
  const cnCol = col("__cn", -1);
  const totalRowsCol = col("__total_rows", -1);
  const totalColsCol = col("__total_cols", -1);
  const levelCol = col("__lvl", -1);

  const rowAxis = newAxis();
  const colAxis = newAxis();
  const values = (row: unknown[]): PivotValues => metricCols.map((i) => toNumericValue(row[i]));
  const rank = (row: unknown[], i: number) => (i >= 0 ? toNumericValue(row[i]) : null);
  const rowTuple = (row: unknown[]) => dimCols.slice(0, r).map((i) => (row[i] ?? null) as ScalarValue);
  const colTuple = (row: unknown[]) => dimCols.slice(r).map((i) => (row[i] ?? null) as ScalarValue);

  const cellValues = new Map<string, PivotValues>();
  const rowValues = new Map<number, PivotValues>();
  const colValues = new Map<number, PivotValues>();
  let all: PivotValues | null = null;
  let totalRowCount = 0;
  let totalColumnCount = 0;

  for (const row of result.rows) {
    // A result without `__kind` (a plain grouped query) is all cells.
    const kind = kindCol >= 0 ? row[kindCol] : "cell";
    if (totalRowsCol >= 0) totalRowCount = Math.max(totalRowCount, toNumericValue(row[totalRowsCol]) ?? 0);
    if (totalColsCol >= 0) totalColumnCount = Math.max(totalColumnCount, toNumericValue(row[totalColsCol]) ?? 0);
    if (kind === "all") {
      all = values(row);
      continue;
    }
    const level = levelCol >= 0 && kind !== "col" ? (toNumericValue(row[levelCol]) ?? r) : r;
    if (level < r && !groups) continue;
    const ri = kind === "col" ? -1 : register(rowAxis, rowTuple(row), rank(row, rnCol), level);
    const ci = kind === "row" ? -1 : register(colAxis, colTuple(row), rank(row, cnCol));
    if (kind === "cell") cellValues.set(`${ri}:${ci}`, values(row));
    else if (kind === "row") rowValues.set(ri, values(row));
    else if (kind === "col") colValues.set(ci, values(row));
  }

  // With no row (or column) dimensions the whole grid is one row (or column), whose values are the other axis's totals.
  if (r === 0 && (colAxis.entries.length > 0 || (c === 0 && all !== null))) register(rowAxis, [], 0);
  if (c === 0 && rowAxis.entries.length > 0) register(colAxis, [], 0);
  const rows = settle(rowAxis);
  const cols = settle(colAxis);
  const empty = (): PivotValues => new Array<number | null>(metricCount).fill(null);

  const cells: PivotValues[][] = rows.tuples.map(() => cols.tuples.map(() => empty()));
  const put = (ri: number, ci: number, v: PivotValues) => {
    const target = cells[rows.position[ri]!]?.[cols.position[ci]!];
    if (target) target.splice(0, target.length, ...v);
  };
  for (const [key, v] of cellValues) {
    const [ri, ci] = key.split(":").map(Number) as [number, number];
    put(ri, ci, v);
  }

  let rowTotals: PivotValues[] | null = null;
  let columnTotals: PivotValues[] | null = null;
  let grandTotal: PivotValues | null = null;
  const byPosition = (source: Map<number, PivotValues>, axis: { position: number[] }, length: number) => {
    const out = Array.from({ length }, empty);
    for (const [i, v] of source) out[axis.position[i]!] = v;
    return out;
  };

  if (r > 0 && c > 0) {
    if (rowValues.size > 0) rowTotals = byPosition(rowValues, rows, rows.tuples.length);
    if (colValues.size > 0) columnTotals = byPosition(colValues, cols, cols.tuples.length);
    grandTotal = all;
  } else if (c === 0 && r > 0) {
    for (const [ri, v] of rowValues) put(ri, 0, v);
    if (all) columnTotals = [all];
  } else if (r === 0 && c > 0) {
    for (const [ci, v] of colValues) put(0, ci, v);
    if (all) rowTotals = [all];
  } else if (all && cells[0]?.[0]) {
    cells[0][0] = all;
  }

  return {
    rowHeaders: rows.tuples,
    rowLevels: rows.levels,
    columnHeaders: cols.tuples,
    cells,
    rowTotals,
    columnTotals,
    grandTotal,
    totalRowCount,
    totalColumnCount,
    truncatedRows: r > 0 && totalRowCount > rows.levels.filter((l) => l === r).length,
    truncatedColumns: c > 0 && totalColumnCount > cols.tuples.length,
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
