// These mutate an immer draft. `sort` refers to aliases d0..dN / m0..mN, which shift when slots move, so every edit
// keeps it pointing at the right column.
import type { DimensionRef, QuerySpec, SortSpec } from "../document/types";

export type SlotKind = "d" | "m";

function parse(column: string): { kind: SlotKind; index: number; suffix: string } | null {
  const d = /^d(\d+)$/.exec(column);
  if (d) return { kind: "d", index: Number(d[1]), suffix: "" };
  const m = /^m(\d+)(_(?:prev|delta|pct))?$/.exec(column);
  return m ? { kind: "m", index: Number(m[1]), suffix: m[2] ?? "" } : null;
}

function remapSort(sort: SortSpec[], fn: (kind: SlotKind, index: number) => number | null): SortSpec[] {
  const out: SortSpec[] = [];
  for (const s of sort) {
    const p = parse(s.column);
    if (!p) continue;
    const next = fn(p.kind, p.index);
    if (next !== null) out.push({ ...s, column: `${p.kind}${next}${p.suffix}` });
  }
  return out;
}

const list = (q: QuerySpec, kind: SlotKind) => (kind === "d" ? q.dimensions : q.metrics);

// With `breakdown`, dimensions[1] is a breakdown and must never become the main dimension.
type SlotOptions = { breakdown?: boolean };

function clearBreakdownSettings(q: QuerySpec): void {
  delete q.breakdownLimit;
  delete q.breakdownOthers;
}

// Removing the main dimension of a chart with a breakdown removes the breakdown too, which would otherwise be promoted
// into the main slot and change what the chart means.
export function removeSlot(q: QuerySpec, kind: SlotKind, index: number, opts: SlotOptions = {}): void {
  if (kind === "d" && opts.breakdown && q.dimensions.length > 1) {
    clearBreakdownSettings(q);
    if (index === 0) {
      q.dimensions.length = 0;
      q.sort = remapSort(q.sort, (k, i) => (k === "d" ? null : i));
      return;
    }
  }
  list(q, kind).splice(index, 1);
  q.sort = remapSort(q.sort, (k, i) => (k !== kind ? i : i === index ? null : i > index ? i - 1 : i));
}

export function moveSlot(q: QuerySpec, kind: SlotKind, from: number, to: number, opts: SlotOptions = {}): void {
  if (kind === "d" && opts.breakdown) return; // the second dimension is the breakdown; positions are fixed
  const items = list(q, kind);
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return;
  const [item] = items.splice(from, 1);
  items.splice(to, 0, item!);
  q.sort = remapSort(q.sort, (k, i) => {
    if (k !== kind) return i;
    if (i === from) return to;
    if (from < to && i > from && i <= to) return i - 1;
    if (from > to && i >= to && i < from) return i + 1;
    return i;
  });
}

export function moveSort(q: QuerySpec, from: number, to: number): void {
  if (from === to || from < 0 || to < 0 || from >= q.sort.length || to >= q.sort.length) return;
  const [item] = q.sort.splice(from, 1);
  q.sort.splice(to, 0, item!);
}

export function pruneSort(q: QuerySpec): void {
  q.sort = q.sort.filter((s) => {
    const p = parse(s.column);
    return p && p.index < list(q, p.kind).length;
  });
}

// A new breakdown groups the values past Top N as Others, so a category none of whose values make the top N still
// shows a bar instead of disappearing.
export function addBreakdown(q: QuerySpec, dim: DimensionRef): void {
  if (q.dimensions.length !== 1) return;
  q.dimensions.push(dim);
  q.breakdownOthers = true;
}
