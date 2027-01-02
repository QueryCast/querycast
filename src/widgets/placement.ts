// Units are grid cells.
import type { WidgetLayout } from "../document/types";
import { GRID_COLS } from "./meta";

type Size = { w: number; h: number };

export function overlaps(a: WidgetLayout, b: WidgetLayout): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

// A row can only free up where a widget above it ends, so those are the only rows to try, with the row after the first,
// which is searched from `from.x` on: a layout may be any size.
export function findFreeSpot(
  existing: WidgetLayout[],
  size: Size,
  opts: { cols?: number; from?: { x: number; y: number } } = {},
): WidgetLayout {
  const cols = opts.cols ?? GRID_COLS;
  const w = Math.min(size.w, cols);
  const startY = Math.max(0, opts.from?.y ?? 0);
  const startX = Math.max(0, opts.from?.x ?? 0);
  const bottom = existing.reduce((m, l) => Math.max(m, l.y + l.h), 0);
  const ends = existing.map((l) => startY + Math.ceil(l.y + l.h - startY)).filter((y) => y > startY);
  for (const y of [startY, startY + 1, ...ends.sort((a, b) => a - b)]) {
    for (let x = y === startY ? Math.min(startX, cols - w) : 0; x + w <= cols; x++) {
      const candidate = { x, y, w, h: size.h };
      if (!existing.some((l) => overlaps(candidate, l))) return candidate;
    }
  }
  return { x: 0, y: bottom, w, h: size.h };
}

/** Approximate pixels per grid column / row on a full-width page (cell + margin); only used to guess a new image's shape. */
const COL_PITCH = 24;
const ROW_PITCH = 24;
const IMAGE_MAX_ROWS = 24;

export function imageGridSize({ width, height }: { width: number; height: number }): Size {
  const aspect = width > 0 && height > 0 ? width / height : 1;
  let w = aspect >= 3 ? 24 : 16;
  let h = Math.max(3, Math.ceil(((w * COL_PITCH - 12) / aspect + 12) / ROW_PITCH));
  if (h > IMAGE_MAX_ROWS) {
    h = IMAGE_MAX_ROWS;
    w = Math.min(w, Math.max(4, Math.round(((h * ROW_PITCH - 12) * aspect + 12) / COL_PITCH)));
  }
  return { w, h };
}

export function clampLayout(l: WidgetLayout, cols = GRID_COLS): WidgetLayout {
  const w = Math.min(Math.max(1, l.w), cols);
  return { x: Math.min(Math.max(0, l.x), cols - w), y: Math.max(0, l.y), w, h: Math.max(1, l.h) };
}

// Whatever the moved item overlaps is pushed straight down, cascading; items it doesn't touch keep their place (no
// compaction).
export function settleDrop<T extends WidgetLayout & { i: string }>(items: readonly T[], movedId: string): T[] {
  const moved = items.find((l) => l.i === movedId);
  if (!moved) return [...items];
  const placed: T[] = [moved];
  const rest = items.filter((l) => l !== moved).sort((a, b) => a.y - b.y || a.x - b.x);
  const out = new Map<string, T>([[moved.i, moved]]);
  for (const item of rest) {
    let y = item.y;
    for (;;) {
      const hit = placed.filter((p) => overlaps({ ...item, y }, p));
      if (hit.length === 0) break;
      y = Math.max(...hit.map((p) => p.y + p.h));
    }
    const next = y === item.y ? item : { ...item, y };
    placed.push(next);
    out.set(item.i, next);
  }
  return items.map((l) => out.get(l.i)!);
}

/** The "insert above" band of a widget: its top third, but never more than this many rows (tall tables). */
export const INSERT_BAND_MAX_ROWS = 6;

export type HoldIntent = { id: string; kind: "above" | "swap" };

type Item = WidgetLayout & { i: string };

const xOverlap = (a: WidgetLayout, b: WidgetLayout) => a.x < b.x + b.w && b.x < a.x + a.w;
const yOverlap = (a: WidgetLayout, b: WidgetLayout) => a.y < b.y + b.h && b.y < a.y + a.h;

// Top band inserts above, middle swaps, bottom third does nothing. If the moved widget started directly above the
// target, inserting above would leave it where it was, so the top band swaps too.
export function holdIntentAt<T extends Item>(items: readonly T[], origin: T, pointer: { x: number; y: number }): HoldIntent | null {
  const over = items.find(
    (l) => l.i !== origin.i && pointer.x >= l.x && pointer.x < l.x + l.w && pointer.y >= l.y && pointer.y < l.y + l.h,
  );
  if (!over) return null;
  const band = Math.min(over.h / 3, INSERT_BAND_MAX_ROWS);
  const offset = pointer.y - over.y;
  if (offset < band) return { id: over.i, kind: origin.y + origin.h <= over.y && xOverlap(origin, over) ? "swap" : "above" };
  if (offset < over.h - band) return { id: over.i, kind: "swap" };
  return null;
}

// Stacked or side-by-side widgets keep their sizes and stay snug; otherwise they trade top-left corners.
function swapPlaces<T extends Item>(origin: T, other: T, cols: number): { moved: WidgetLayout; other: WidgetLayout } {
  if (yOverlap(origin, other) && !xOverlap(origin, other)) {
    const left = Math.min(origin.x, other.x);
    const [first, second] = origin.x < other.x ? [other, origin] : [origin, other];
    const firstX = left;
    const secondX = Math.min(left + first.w, cols - second.w);
    const place = (l: T, x: number) => ({ x, y: l === origin ? other.y : origin.y, w: l.w, h: l.h });
    return origin === first
      ? { moved: place(origin, firstX), other: place(other, secondX) }
      : { moved: place(origin, secondX), other: place(other, firstX) };
  }
  if (xOverlap(origin, other)) {
    const top = Math.min(origin.y, other.y);
    return origin.y < other.y
      ? { other: { ...pick(other), y: top }, moved: { ...pick(origin), y: top + other.h } }
      : { moved: { ...pick(origin), y: top }, other: { ...pick(other), y: top + origin.h } };
  }
  return { moved: { ...pick(origin), x: other.x, y: other.y }, other: { ...pick(other), x: origin.x, y: origin.y } };
}

const pick = (l: WidgetLayout): WidgetLayout => ({ x: l.x, y: l.y, w: l.w, h: l.h });

// Without a hold nothing else moves: the moved widget goes to `target` if free, else to the nearest free spot by
// on-screen distance, so dragging onto a neighbour's lower part puts it beside or below instead of swapping.
export function resolveMove<T extends Item>(
  items: readonly T[],
  movedId: string,
  target: { x: number; y: number },
  opts: { hold?: HoldIntent | null; origin?: WidgetLayout; cols?: number; pitch?: { x: number; y: number } } = {},
): T[] {
  const moved = items.find((l) => l.i === movedId);
  if (!moved) return [...items];
  const cols = opts.cols ?? GRID_COLS;
  const tx = Math.max(0, Math.min(target.x, cols - moved.w));
  const ty = Math.max(0, target.y);
  const others = items.filter((l) => l !== moved);
  const anchor = opts.hold ? others.find((l) => l.i === opts.hold!.id) : undefined;
  const place = (x: number, y: number) => items.map((l) => (l === moved ? { ...l, x, y } : l));
  if (anchor && opts.hold!.kind === "above") return settleDrop(place(tx, anchor.y), movedId);
  if (anchor) {
    const origin = { ...moved, ...(opts.origin ? pick(opts.origin) : {}) };
    const out = swapPlaces(origin, anchor, cols);
    return settleDrop(
      items.map((l) => (l === moved ? { ...l, x: out.moved.x, y: out.moved.y } : l === anchor ? { ...l, x: out.other.x, y: out.other.y } : l)),
      movedId,
    );
  }

  const fits = (x: number, y: number) => !others.some((l) => overlaps({ x, y, w: moved.w, h: moved.h }, l));
  if (fits(tx, ty)) return place(tx, ty);
  const { x: px, y: py } = opts.pitch ?? { x: 24, y: 24 };
  const bottom = others.reduce((m, l) => Math.max(m, l.y + l.h), ty);
  let best = { x: tx, y: bottom, cost: Infinity };
  for (let y = 0; y <= bottom; y++) {
    for (let x = 0; x + moved.w <= cols; x++) {
      // Ties go below / right of the target rather than above / left.
      const cost = ((x - tx) * px) ** 2 + ((y - ty) * py) ** 2 + (y < ty ? 1 : 0) + (x < tx ? 0.5 : 0);
      if (cost < best.cost && fits(x, y)) best = { x, y, cost };
    }
  }
  return place(best.x, best.y);
}

// Overlapped widgets are pushed the way the resized one grows, cascading; when that would run them off the grid they
// are pushed down instead.
export function resolveResize<T extends Item>(items: readonly T[], resizedId: string, origin: WidgetLayout, cols = GRID_COLS): T[] {
  const resized = items.find((l) => l.i === resizedId);
  if (!resized) return [...items];
  const dir =
    resized.x < origin.x ? "left" : resized.x + resized.w > origin.x + origin.w ? "right" : resized.y < origin.y ? "up" : "down";
  if (dir !== "down") {
    const pushed = pushAway(items, resized, dir, cols);
    if (pushed) return pushed;
  }
  return settleDrop(items, resizedId);
}

function pushAway<T extends Item>(items: readonly T[], fixed: T, dir: "left" | "right" | "up", cols: number): T[] | null {
  const pos = new Map(items.map((l) => [l.i, { ...l }]));
  const queue: Item[] = [fixed];
  for (let guard = 0; queue.length; guard++) {
    if (guard > items.length * items.length + 10) return null;
    const a = queue.shift()!;
    for (const b of pos.values()) {
      if (b.i === fixed.i || b.i === a.i || !overlaps(a, b)) continue;
      if (dir === "right") b.x = a.x + a.w;
      else if (dir === "left") b.x = a.x - b.w;
      else b.y = a.y - b.h;
      if (b.x < 0 || b.x + b.w > cols || b.y < 0) return null;
      queue.push(b);
    }
  }
  return items.map((l) => pos.get(l.i)!);
}
