// A report control is stored on one page but drawn on every page it isn't hidden on. A page's own widgets always keep
// their places: where they take the control's usual spot, the control moves instead.
import { canvasWidgets, isDataWidget, reportControls, resolvePage } from "../document/selectors";
import type { DataWidget, Page, Report, Widget, WidgetLayout } from "../document/types";
import { findFreeSpot, overlaps } from "./placement";

// `shared`: its usual spot; moving it here moves it everywhere. `page`: set on this page only, kept until "Use usual
// spot". `fallback`: its usual spot is taken by this page's widgets, so it sits at the nearest free spot.
export type ReportControlPlacement = "shared" | "page" | "fallback";

export type PlacedReportControl = { control: DataWidget; layout: WidgetLayout; placement: ReportControlPlacement };

export function isHiddenOnPage(control: DataWidget, pageId: string): boolean {
  return control.hiddenPageIds?.includes(pageId) ?? false;
}

// Page-specific positions are placed first.
export function placeReportControls(report: Pick<Report, "pages">, page: Page): PlacedReportControl[] {
  const controls = reportControls(report).filter((c) => !isHiddenOnPage(c, page.id));
  if (controls.length === 0) return [];
  const occupied = canvasWidgets(page)
    .filter(isDataWidget)
    .map((w) => w.layout);
  const placed = new Map<string, PlacedReportControl>();
  const take = (control: DataWidget, layout: WidgetLayout, placement: ReportControlPlacement) => {
    placed.set(control.id, { control, layout, placement });
    occupied.push(layout);
  };
  for (const c of controls) {
    const own = c.pageLayouts?.[page.id];
    if (own && !occupied.some((l) => overlaps(own, l))) take(c, own, "page");
  }
  for (const c of controls) {
    if (placed.has(c.id)) continue;
    if (!occupied.some((l) => overlaps(c.layout, l))) take(c, c.layout, "shared");
    else take(c, findFreeSpot(occupied, c.layout, { from: { x: c.layout.x, y: c.layout.y } }), "fallback");
  }
  return controls.map((c) => placed.get(c.id)!);
}

// Use this for anything about the canvas (rendering, free spots, alignment, selection), so report controls are counted.
export function widgetsOnPage(report: Pick<Report, "pages">, page: Page): Widget[] {
  const own = canvasWidgets(page);
  const placed = placeReportControls(report, page);
  if (placed.length === 0) return own;
  return [...own, ...placed.map(({ control, layout }) => (control.layout === layout ? control : { ...control, layout }))];
}

/** The selected widgets on the active page, in selection order. */
export function visibleSelection(pages: Page[], activePageId: string | null, selectedIds: readonly string[]): Widget[] {
  const visible = new Map(widgetsOnPage({ pages }, resolvePage(pages, activePageId)).map((w) => [w.id, w]));
  return selectedIds.map((id) => visible.get(id)).filter((w): w is Widget => w !== undefined);
}

// A report control only shows where it can filter something: a page with a chart or control it applies to.
export function reportControlHiddenReason(control: DataWidget, page: Page): string | null {
  if (control.targetWidgetIds !== undefined) {
    const hasTarget = canvasWidgets(page).some((w) => isDataWidget(w) && control.targetWidgetIds!.includes(w.id));
    return hasTarget ? null : "None of this control's selected charts are on this page, so viewers don't see it here";
  }
  const onSource = canvasWidgets(page).some((w) => isDataWidget(w) && w.dataSourceId === control.dataSourceId);
  return onSource ? null : "Nothing on this page uses this control's data source, so viewers don't see it here";
}
