import type { DataWidget, DecorationWidget, Page, Report, Widget } from "./types";

export function resolvePage(pages: Page[], activePageId: string | null): Page {
  return pages.find((p) => p.id === activePageId) ?? pages[0]!;
}

export function findWidget(report: Pick<Report, "pages">, widgetId: string | null): Widget | undefined {
  if (!widgetId) return undefined;
  for (const page of report.pages) {
    const w = page.widgets.find((x) => x.id === widgetId);
    if (w) return w;
  }
  return undefined;
}

export function findDataWidget(report: Pick<Report, "pages">, widgetId: string | null): DataWidget | undefined {
  const w = findWidget(report, widgetId);
  return w && isDataWidget(w) ? w : undefined;
}

export function pageOfWidget(report: Pick<Report, "pages">, widgetId: string): Page | undefined {
  return report.pages.find((p) => p.widgets.some((w) => w.id === widgetId));
}

export function isDataWidget(w: Widget): w is DataWidget {
  return "type" in w;
}

export function isDecoration(w: Widget): w is DecorationWidget {
  return "kind" in w;
}

export function dataWidgetsOf(page: Page): DataWidget[] {
  return page.widgets.filter(isDataWidget);
}

export function isReportControl(w: Widget): boolean {
  return isDataWidget(w) && w.reportControl === true;
}

export function canvasWidgets(page: Page): Widget[] {
  return page.widgets.some(isReportControl) ? page.widgets.filter((w) => !isReportControl(w)) : page.widgets;
}

export function reportControls(report: Pick<Report, "pages">): DataWidget[] {
  const out: DataWidget[] = [];
  for (const p of report.pages) for (const w of p.widgets) if (isDataWidget(w) && w.reportControl) out.push(w);
  return out;
}
