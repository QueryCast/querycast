import { canvasWidgets, isDataWidget } from "../document/selectors";
import type { Page, Report, TextContent, Widget, WidgetLayout } from "../document/types";
import { isControlType } from "../query/interaction";
import { CHART_META, CONTROL_META, GRID_COLS, isChartType } from "./meta";
import { findFreeSpot, overlaps } from "./placement";
import { placeReportControls } from "./reportControls";

type Size = { w: number; h: number };

const COL_PX = 24;
const ROW_PX = 24;
const TEXT_PX = { 1: { line: 28, char: 12 }, 2: { line: 24, char: 9 }, 3: { line: 20, char: 7.5 }, body: { line: 22, char: 6.5 } } as const;

/** Rows a text widget needs so nothing scrolls on the fixed-width page. */
export function textRows(text: TextContent | undefined, w: number): number {
  let px = 16;
  for (const block of text?.blocks ?? []) {
    const { line, char } = TEXT_PX[block.type === "heading" ? block.level : "body"];
    const length = block.runs.reduce((sum, run) => sum + run.text.length, 0);
    px += line * Math.max(1, Math.ceil((length * char) / Math.max(1, w * COL_PX - 40))) + 6;
  }
  return Math.max(2, Math.ceil((px + 12) / ROW_PX));
}

export function defaultSize(widget: Widget, w?: number): Size {
  if (!isDataWidget(widget)) {
    if (widget.kind === "text") return { w: w ?? GRID_COLS, h: textRows(widget.text, w ?? GRID_COLS) };
    return widget.kind === "line" ? { w: w ?? GRID_COLS, h: 2 } : { w: w ?? 16, h: 9 };
  }
  if (!isChartType(widget.type)) return { ...CONTROL_META[widget.type].size, ...(w && { w }) };
  const { size } = CHART_META[widget.type];
  const columns = widget.query.dimensions.length + widget.query.metrics.length;
  const wide = widget.type === "table" && columns > 4;
  return { w: w ?? (wide ? GRID_COLS : size.w), h: size.h };
}

type Band = "alone" | "control" | "scorecard" | "chart";

function bandOf(widget: Widget): Band {
  if (!isDataWidget(widget)) return "alone";
  if (isControlType(widget.type)) return "control";
  return widget.type === "scorecard" ? "scorecard" : "chart";
}

const MAX_SCORECARDS_PER_ROW = 6;

function rowsOf(band: Band, items: Item[]): Item[][] {
  if (band === "alone") return items.map((item) => [item]);
  if (band === "scorecard" && items.every((item) => !item.fixed)) {
    const rows = Math.ceil(items.length / MAX_SCORECARDS_PER_ROW);
    return Array.from({ length: rows }, (_, i) => items.slice(Math.round((i * items.length) / rows), Math.round(((i + 1) * items.length) / rows)));
  }
  const rows: Item[][] = [];
  let used = GRID_COLS + 1;
  for (const item of items) {
    if (used + item.size.w > GRID_COLS) {
      rows.push([]);
      used = 0;
    }
    rows.at(-1)!.push(item);
    used += item.size.w;
  }
  return rows;
}

type Item = { id: string; size: Size; fixed: boolean };

/** Fills the row's width unless someone chose the widths. */
function stretch(band: Band, row: Item[]): Size[] {
  const h = Math.max(...row.map((item) => item.size.h));
  const keep = band === "alone" || band === "control" || row.some((item) => item.fixed);
  if (keep) return row.map((item) => ({ w: item.size.w, h: band === "alone" ? item.size.h : h }));
  const total = band === "scorecard" ? row.length : row.reduce((sum, item) => sum + item.size.w, 0);
  let before = 0;
  return row.map((item) => {
    const start = Math.round((before * GRID_COLS) / total);
    before += band === "scorecard" ? 1 : item.size.w;
    return { w: Math.round((before * GRID_COLS) / total) - start, h };
  });
}

/**
 * Places the widgets nobody gave a spot, in reading order: text across the page, controls and scorecards in rows, charts
 * side by side. One widget joining others takes the first free spot instead, as the editor's Add menu does.
 */
export function flowWidgets(report: Pick<Report, "pages">, page: Page, unplaced: ReadonlyMap<string, Partial<Size>>): void {
  const ordered = page.widgets.filter((w) => unplaced.has(w.id));
  if (ordered.length === 0) return;
  const settled = canvasWidgets(page).filter((w) => !unplaced.has(w.id));
  const elsewhere = placeReportControls({ pages: report.pages.map((p) => ({ ...p, widgets: p.widgets.filter((w) => !unplaced.has(w.id)) })) }, page).map((placed) => placed.layout);
  const occupied = [...settled.map((w) => w.layout), ...elsewhere];
  const items = ordered.map((widget) => {
    const asked = unplaced.get(widget.id)!;
    const size = { ...defaultSize(widget, asked.w), ...(asked.h && { h: asked.h }) };
    return { widget, item: { id: widget.id, size, fixed: asked.w !== undefined } };
  });
  if (settled.length > 0 && items.length === 1) {
    items[0]!.widget.layout = findFreeSpot(occupied, items[0]!.item.size);
    return;
  }
  const layouts = new Map<string, WidgetLayout>();
  let y = Math.ceil(settled.reduce((bottom, w) => Math.max(bottom, w.layout.y + w.layout.h), 0));
  for (let i = 0; i < items.length; ) {
    const band = bandOf(items[i]!.widget);
    let end = i;
    while (end < items.length && bandOf(items[end]!.widget) === band) end++;
    for (const row of rowsOf(band, items.slice(i, end).map(({ item }) => item))) {
      const sizes = stretch(band, row);
      const strip = { x: 0, y, w: GRID_COLS, h: Math.max(...sizes.map((size) => size.h)) };
      for (let hit; (hit = occupied.filter((layout) => overlaps(strip, layout))).length > 0; ) strip.y = Math.ceil(Math.max(...hit.map((layout) => layout.y + layout.h)));
      let x = 0;
      row.forEach((item, at) => {
        layouts.set(item.id, { x, y: strip.y, ...sizes[at]! });
        x += sizes[at]!.w;
      });
      y = strip.y + strip.h;
    }
    i = end;
  }
  for (const widget of ordered) widget.layout = layouts.get(widget.id)!;
}
