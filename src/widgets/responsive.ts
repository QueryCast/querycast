// The document stores one layout, the wide one, and only it can be edited. Narrower layouts are derived by
// `deriveLayout` and never written back to the document.
import { isBackgroundKind } from "../document/decorations";
import type { ChartType, DecorationWidget, WidgetLayout, WidgetType } from "../document/types";
import { CHART_META, GRID_COLS, isChartType, type ChartMeta } from "./meta";

export type Breakpoint = "wide" | "medium" | "narrow";

export const BREAKPOINT_COLS: Record<Breakpoint, number> = { wide: GRID_COLS, medium: 12, narrow: 2 };

/** Width of the page in "Fixed" mode (outer width, padding included). Beyond this the page is centred. */
export const PAGE_MAX_WIDTH = 1200;

export type Thresholds = { wideMin: number; mediumMin: number };

export const VIEW_THRESHOLDS: Thresholds = { wideMin: 1000, mediumMin: 640 };
// Lower than in view mode because the property panel takes part of the window, so a laptop still edits the real
// layout with the panel open.
export const EDIT_THRESHOLDS: Thresholds = { wideMin: 700, mediumMin: 480 };

// An unmeasured container (0) counts as wide.
export function breakpointFor(width: number, t: Thresholds): Breakpoint {
  if (width <= 0 || width >= t.wideMin) return "wide";
  return width >= t.mediumMin ? "medium" : "narrow";
}

export type FlowType = WidgetType | "text" | "image";
/** `contentRows` is the height a text box needs at its current width; it is measured, so absent until rendered. */
export type LayoutItem = { id: string; type: FlowType; layout: WidgetLayout; contentRows?: number };

const NON_CHART_RESPONSIVE: Record<Exclude<FlowType, ChartType>, ChartMeta["responsive"]> = {
  image: { kind: "block", medium: [4, 24], narrow: [4, 18] },
  dropdown: { kind: "compact", medium: [3, 3], narrow: [3, 3] },
  multiselect: { kind: "compact", medium: [3, 3], narrow: [3, 3] },
  fixedlist: { kind: "block", medium: [7, 18], narrow: [7, 15] },
  daterange: { kind: "compact", medium: [3, 3], narrow: [3, 3] },
  input: { kind: "compact", medium: [3, 3], narrow: [3, 3] },
  slider: { kind: "compact", medium: [3, 3], narrow: [3, 3] },
  checkbox: { kind: "compact", medium: [3, 3], narrow: [3, 3] },
  parameter: { kind: "compact", medium: [3, 3], narrow: [3, 3] },
  text: { kind: "block", medium: [3, 18], narrow: [3, 21] },
};

const responsive = (type: FlowType) => isChartType(type) ? CHART_META[type].responsive : NON_CHART_RESPONSIVE[type];

const isCompactControl = (type: FlowType) => !isChartType(type) && NON_CHART_RESPONSIVE[type].kind === "compact";

const FULL_WIDTH_FROM = (GRID_COLS * 3) / 4;

const clamp = (n: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, n));

// Ids break exact ties so the result never depends on input order.
export function readingOrder<T extends Pick<LayoutItem, "id" | "layout">>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// Scorecards (and, separately, controls) sit side by side: pairs by default, a run of three becomes a row of thirds,
// and a lone one grows to full width so no half-empty row is left behind.
function mediumSpans(order: readonly LayoutItem[]): number[] {
  const spans: number[] = order.map((item) => (responsive(item.type).kind === "block" || item.layout.w >= FULL_WIDTH_FROM ? 12 : 0));
  for (let start = 0; start < order.length; ) {
    if (spans[start] !== 0) {
      start++;
      continue;
    }
    let end = start;
    // A run is consecutive items of the same family (controls with controls, scorecards with scorecards): a short
    // control next to a tall scorecard would leave a hole in the row.
    const family = isCompactControl(order[start]!.type);
    while (end < order.length && spans[end] === 0 && isCompactControl(order[end]!.type) === family) end++;
    let i = start;
    let left = end - start;
    if (left % 2 === 1 && left >= 3 && order.slice(end - 3, end).every((x) => x.type !== "daterange")) {
      for (let k = end - 3; k < end; k++) spans[k] = 4;
      left -= 3;
    }
    for (; left >= 2; left -= 2, i += 2) spans[i] = spans[i + 1] = 6;
    if (left === 1) spans[i] = 12;
    start = end;
  }
  return spans;
}

// On a phone only scorecards share a row, two at a time, so a row of KPIs doesn't fill the screen.
function narrowSpans(order: readonly LayoutItem[]): number[] {
  const pairs = ({ type, layout }: LayoutItem) => isChartType(type) && responsive(type).kind === "compact" && layout.w < FULL_WIDTH_FROM;
  const spans = order.map(() => 2);
  for (let i = 0; i + 1 < order.length; i++) if (pairs(order[i]!) && pairs(order[i + 1]!)) spans[i] = spans[++i] = 1;
  return spans;
}

export function deriveLayout(items: readonly LayoutItem[], bp: Breakpoint): Record<string, WidgetLayout> {
  const out: Record<string, WidgetLayout> = {};
  if (bp === "wide") {
    for (const { id, layout } of items) out[id] = { ...layout };
    return out;
  }

  const order = readingOrder(items);
  const cols = BREAKPOINT_COLS[bp];
  const spans = bp === "medium" ? mediumSpans(order) : narrowSpans(order);

  let x = 0;
  let y = 0;
  let rowH = 0;
  order.forEach((item, i) => {
    const w = spans[i]!;
    const h = Math.max(clamp(item.layout.h, responsive(item.type)[bp]), item.contentRows ?? 0);
    if (x + w > cols) {
      y += rowH;
      x = 0;
      rowH = 0;
    }
    out[item.id] = { x, y, w, h };
    x += w;
    rowH = Math.max(rowH, h);
  });
  return out;
}

export function flowingDecorations<T extends Pick<DecorationWidget, "kind">>(decorations: readonly T[], bp: Breakpoint): T[] {
  return bp === "wide" ? [] : decorations.filter((d) => !isBackgroundKind(d.kind));
}

// Background shapes and lines exist only on the wide layout; text and images reflow like other widgets.
export function visibleDecorations<T extends Pick<DecorationWidget, "kind">>(decorations: readonly T[], bp: Breakpoint): T[] {
  return bp === "wide" ? [...decorations] : decorations.filter((d) => !isBackgroundKind(d.kind));
}
