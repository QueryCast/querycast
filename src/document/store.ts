import { create } from "zustand";
import { produce } from "immer";
import { newId } from "./ids";
import { canvasWidgets, isDataWidget, isDecoration, isReportControl } from "./selectors";
import type { CalendarSettings, DataSnapshot, DataSource, DataWidget, DecorationWidget, Field, NamedPeriod, Page, PageNavigation, PageWidth, Parameter, Report, SavedFilter, TextContent, Theme, Widget, WidgetLayout, WidgetStyle } from "./types";
import { canRedo, canUndo, createHistory, pushState, redo, undo, type History } from "./history";
import { createEmptyReport, createPage } from "./factory";
import { resolveCalendar } from "../query/calendar";
import { MAX_NAMED_PERIODS } from "../query/namedPeriods";
import { fieldsReferencingParameter } from "../query/parameters";
import { takenUrlNames } from "../query/urlNames";
import { canBeReportControl } from "../widgets/meta";
import {
  pasteStyle as computePasteStyle,
  pasteWidgets as computePasteWidgets,
  reorderDecoration,
  validateGrouping,
  type CopiedStyle,
  type DecorationOrderOp,
} from "../widgets/canvasTools";
import { placeReportControls, widgetsOnPage } from "../widgets/reportControls";

function pruneUnknownPeriodAnnotations(style: WidgetStyle, periods: readonly NamedPeriod[] | undefined): void {
  if (!Array.isArray(style.periodAnnotations)) return;
  const known = new Set(periods?.map((p) => p.id) ?? []);
  const kept = style.periodAnnotations.filter((id) => known.has(id));
  if (kept.length === 0) delete style.periodAnnotations;
  else if (kept.length !== style.periodAnnotations.length) style.periodAnnotations = kept;
}

function pruneUnknownNamedPeriods(w: DataWidget, periods: readonly NamedPeriod[] | undefined): void {
  pruneUnknownPeriodAnnotations(w.style, periods);
  const known = new Set(periods?.map((p) => p.id) ?? []);
  if (w.dateRange?.kind === "named" && !known.has(w.dateRange.periodId)) delete w.dateRange;
  if (w.defaultDateRange?.kind === "named" && !known.has(w.defaultDateRange.periodId)) delete w.defaultDateRange;
}

export type Recipe = (draft: Report) => void;
export type ApplyOptions = { coalesceKey?: string };
export type FilterAttachmentTarget =
  | { level: "report" }
  | { level: "page"; pageId: string }
  | { level: "widget"; widgetId: string };

type DocumentState = {
  report: Report;
  history: History<Report>;
  canUndo: boolean;
  canRedo: boolean;
  /** Incremented only by loadReport/newReport, never on silent metadata patches. */
  loadEpoch: number;

  apply: (recipe: Recipe, opts?: ApplyOptions) => void;
  undo: () => void;
  redo: () => void;
  loadReport: (report: Report) => void;
  newReport: () => void;

  setReportName: (name: string) => void;
  setTheme: (theme: Theme) => void;
  setPageWidth: (width: PageWidth) => void;
  setNavigation: (style: PageNavigation) => void;
  setCalendar: (patch: Partial<CalendarSettings>) => void;

  addDataSource: (ds: DataSource) => void;
  updateDataSource: (id: string, patch: Partial<Pick<DataSource, "name" | "rowCount" | "fileName">>) => void;
  // Metadata patches below are not undo steps; they patch every history snapshot so undo/redo keeps current source state.
  setSheetTab: (id: string, tab: { gid: string; tabName: string; range?: string }) => void;
  setDataSourceRowCount: (id: string, rowCount: number) => void;
  setDataSourceSnapshot: (id: string, snapshot: DataSnapshot | undefined) => void;
  setBigQueryRef: (id: string, patch: { billingProjectId?: string | null; location?: string | null }) => void;
  updateField: (dsId: string, fieldId: string, patch: Partial<Field>, opts?: ApplyOptions) => void;
  replaceFields: (dsId: string, fields: Field[]) => void;
  removeDataSource: (id: string) => void;

  addPage: (name?: string) => string;
  renamePage: (pageId: string, name: string) => void;
  removePage: (pageId: string) => void;
  setPageHidden: (pageId: string, hidden: boolean) => void;

  addWidget: (pageId: string, widget: Widget) => void;
  updateWidget: (widgetId: string, recipe: (draft: DataWidget) => void, coalesceKey?: string) => void;
  updateDecoration: (widgetId: string, recipe: (draft: DecorationWidget) => void, coalesceKey?: string) => void;
  setWidgetLayout: (widgetId: string, layout: WidgetLayout, coalesceKey?: string) => void;
  removeWidget: (widgetId: string) => void;
  removeWidgets: (widgetIds: readonly string[]) => void;
  setLayouts: (pageId: string, layouts: Record<string, WidgetLayout>, opts?: LayoutCommitOptions) => void;
  applyLayouts: (pageId: string, layouts: Record<string, WidgetLayout>, opts?: LayoutCommitOptions) => void;

  setDecorationOrder: (widgetId: string, op: DecorationOrderOp) => void;
  setLocked: (ids: readonly string[], locked: boolean) => void;
  groupWidgets: (ids: readonly string[]) => string | null;
  ungroup: (groupId: string) => void;
  setReportControl: (widgetId: string, placement: { pageId: string; layout: WidgetLayout } | null) => void;
  setReportControlHidden: (widgetId: string, pageId: string, hidden: boolean) => void;
  resetReportControlLayout: (widgetId: string, pageId: string) => void;
  pasteStyle: (sourceSnapshot: Widget | CopiedStyle, targetIds: readonly string[]) => boolean;
  pasteWidgets: (pageId: string, clipboard: readonly Widget[]) => string[];

  addSavedFilter: (filter: SavedFilter, attachTo?: FilterAttachmentTarget) => void;
  updateSavedFilter: (id: string, filter: SavedFilter) => void;
  deleteSavedFilter: (id: string) => void;
  attachFilter: (target: FilterAttachmentTarget, filterId: string) => void;
  detachFilter: (target: FilterAttachmentTarget, filterId: string) => void;

  addParameter: (dsId: string, parameter: Parameter) => void;
  updateParameter: (dsId: string, parameterId: string, parameter: Parameter) => void;
  removeParameter: (dsId: string, parameterId: string) => void;

  addNamedPeriod: (period: NamedPeriod) => void;
  updateNamedPeriod: (id: string, period: NamedPeriod) => void;
  removeNamedPeriod: (id: string) => void;
};

function removeFilterIds(holder: { filterIds?: string[] }, toRemove: ReadonlySet<string>): void {
  if (!holder.filterIds) return;
  const next = holder.filterIds.filter((id) => !toRemove.has(id));
  if (next.length === holder.filterIds.length) return;
  if (next.length === 0) delete holder.filterIds;
  else holder.filterIds = next;
}

function detachFiltersEverywhere(r: Report, toRemove: ReadonlySet<string>): void {
  if (toRemove.size === 0) return;
  removeFilterIds(r, toRemove);
  for (const page of r.pages) {
    removeFilterIds(page, toRemove);
    for (const w of page.widgets) {
      if (isDataWidget(w)) removeFilterIds(w, toRemove);
    }
  }
}

function findAttachmentHolder(r: Report, target: FilterAttachmentTarget): { filterIds?: string[] } | undefined {
  if (target.level === "report") return r;
  if (target.level === "page") return r.pages.find((p) => p.id === target.pageId);
  for (const page of r.pages) {
    const w = page.widgets.find((x) => x.id === target.widgetId);
    if (w) return isDataWidget(w) ? w : undefined;
  }
  return undefined;
}

function pruneSingletonGroups(page: Page): void {
  const counts = new Map<string, number>();
  for (const w of page.widgets) {
    if (w.groupId) counts.set(w.groupId, (counts.get(w.groupId) ?? 0) + 1);
  }
  for (const w of page.widgets) {
    if (w.groupId && (counts.get(w.groupId) ?? 0) < 2) delete w.groupId;
  }
}

export type LayoutCommitOptions = {
  moved?: readonly string[];
  coalesceKey?: string;
};

const sameLayout = (a: WidgetLayout, b: WidgetLayout) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

function applyLayoutsToReport(r: Report, pageId: string, layouts: Record<string, WidgetLayout>, opts?: LayoutCommitOptions): void {
  const page = r.pages.find((p) => p.id === pageId);
  if (!page) return;
  const placed = placeReportControls(r, page);
  for (const w of canvasWidgets(page)) {
    const l = layouts[w.id];
    if (!l) continue;
    if (!sameLayout(w.layout, l)) w.layout = { x: l.x, y: l.y, w: l.w, h: l.h };
  }
  for (const { control, layout: was, placement } of placed) {
    const l = layouts[control.id];
    if (!l || sameLayout(was, l)) continue;
    const next = { x: l.x, y: l.y, w: l.w, h: l.h };
    if (placement === "shared" && opts?.moved?.includes(control.id)) {
      control.layout = next;
    } else {
      (control.pageLayouts ??= {})[pageId] = next;
    }
  }
}

function tidyReportControl(w: DataWidget): void {
  if (w.hiddenPageIds?.length === 0) delete w.hiddenPageIds;
  if (w.pageLayouts && Object.keys(w.pageLayouts).length === 0) delete w.pageLayouts;
}

function withHistory(h: History<Report>) {
  return { history: h, report: h.present, canUndo: canUndo(h), canRedo: canRedo(h) };
}

export const useDocumentStore = create<DocumentState>()((set, get) => ({
  ...withHistory(createHistory(createEmptyReport())),
  loadEpoch: 0,

  apply: (recipe, opts) => {
    const { history } = get();
    const next = produce(history.present, recipe);
    const h = pushState(history, next, { coalesceKey: opts?.coalesceKey });
    if (h !== history) set(withHistory(h));
  },
  undo: () => set(withHistory(undo(get().history))),
  redo: () => set(withHistory(redo(get().history))),
  loadReport: (report) => set((s) => ({ ...withHistory(createHistory(report)), loadEpoch: s.loadEpoch + 1 })),
  newReport: () => set((s) => ({ ...withHistory(createHistory(createEmptyReport())), loadEpoch: s.loadEpoch + 1 })),

  setReportName: (name) =>
    get().apply((r) => {
      r.name = name;
    }, { coalesceKey: "report-name" }),
  setTheme: (theme) =>
    get().apply((r) => {
      r.theme = theme;
    }),
  setPageWidth: (width) =>
    get().apply((r) => {
      // Defaults ("fixed" width and "tabs" navigation) omit `layout` so old files stay byte-identical.
      const currentWidth = r.layout?.width ?? "fixed";
      const nav = r.layout?.navigation;
      if (width === "fixed" && (!nav || nav === "tabs")) {
        if (r.layout) delete r.layout;
      } else if (currentWidth !== width || !r.layout) {
        r.layout = { width, ...(nav && nav !== "tabs" ? { navigation: nav } : {}) };
      }
    }),
  setNavigation: (navigation) =>
    get().apply((r) => {
      const width = r.layout?.width ?? "fixed";
      const currentNav = r.layout?.navigation ?? "tabs";
      if (width === "fixed" && navigation === "tabs") {
        if (r.layout) delete r.layout;
      } else if (navigation === "tabs") {
        if (r.layout && r.layout.navigation !== undefined) delete r.layout.navigation;
      } else if (currentNav !== navigation || !r.layout) {
        r.layout = { width, navigation };
      }
    }),
  setCalendar: (patch) =>
    get().apply((r) => {
      const current = resolveCalendar(r);
      const changed = Object.entries(patch).filter(([key, value]) => current[key as keyof CalendarSettings] !== value);
      if (changed.length > 0) Object.assign((r.calendar ??= {}), Object.fromEntries(changed));
    }),

  addDataSource: (ds) =>
    get().apply((r) => {
      r.dataSources.push(ds);
    }),
  updateDataSource: (id, patch) =>
    get().apply((r) => {
      const ds = r.dataSources.find((d) => d.id === id);
      if (ds) Object.assign(ds, patch);
    }, { coalesceKey: `ds:${id}` }),
  setSheetTab: (id, tab) => {
    const { history } = get();
    const patch = (report: Report): Report =>
      produce(report, (r) => {
        const sheet = r.dataSources.find((d) => d.id === id)?.sheet;
        if (!sheet) return;
        sheet.gid = tab.gid;
        sheet.tabName = tab.tabName;
        if (tab.range) sheet.range = tab.range;
        else delete sheet.range;
      });
    const present = patch(history.present);
    if (present === history.present) return;
    set(withHistory({ ...history, past: history.past.map(patch), present, future: history.future.map(patch) }));
  },
  setDataSourceRowCount: (id, rowCount) => {
    const { history } = get();
    const patch = (report: Report): Report =>
      produce(report, (r) => {
        const ds = r.dataSources.find((d) => d.id === id);
        if (ds) ds.rowCount = rowCount;
      });
    const present = patch(history.present);
    if (present === history.present) return;
    set(withHistory({ ...history, past: history.past.map(patch), present, future: history.future.map(patch) }));
  },
  setDataSourceSnapshot: (id, snapshot) => {
    const { history } = get();
    const patch = (report: Report): Report =>
      produce(report, (r) => {
        const ds = r.dataSources.find((d) => d.id === id);
        if (!ds) return;
        if (snapshot) ds.snapshot = snapshot;
        else delete ds.snapshot;
      });
    const present = patch(history.present);
    if (present === history.present) return;
    set(withHistory({ ...history, past: history.past.map(patch), present, future: history.future.map(patch) }));
  },
  setBigQueryRef: (id, refPatch) => {
    const { history } = get();
    const patch = (report: Report): Report =>
      produce(report, (r) => {
        const ds = r.dataSources.find((d) => d.id === id);
        if (!ds?.bigquery) return;
        if ("billingProjectId" in refPatch) {
          const nextBilling = refPatch.billingProjectId && refPatch.billingProjectId !== ds.bigquery.projectId ? refPatch.billingProjectId : undefined;
          if (nextBilling) ds.bigquery.billingProjectId = nextBilling;
          else delete ds.bigquery.billingProjectId;
        }
        if ("location" in refPatch) {
          if (refPatch.location) ds.bigquery.location = refPatch.location;
          else delete ds.bigquery.location;
        }
      });
    const present = patch(history.present);
    if (present === history.present) return;
    set(withHistory({ ...history, past: history.past.map(patch), present, future: history.future.map(patch) }));
  },
  updateField: (dsId, fieldId, patch, opts) =>
    get().apply((r) => {
      const field = r.dataSources.find((d) => d.id === dsId)?.fields.find((f) => f.id === fieldId);
      if (!field) return;
      Object.assign(field, patch);
      // `undefined` in a patch means "clear" (keeps saved JSON free of stale keys).
      const bag = field as unknown as Record<string, unknown>;
      for (const key of Object.keys(patch)) if (bag[key] === undefined) delete bag[key];
    }, opts),
  replaceFields: (dsId, fields) =>
    get().apply((r) => {
      const ds = r.dataSources.find((d) => d.id === dsId);
      if (ds) ds.fields = fields;
    }),
  removeDataSource: (id) =>
    get().apply((r) => {
      r.dataSources = r.dataSources.filter((d) => d.id !== id);
      for (const page of r.pages) {
        page.widgets = page.widgets.filter((w) => !isDataWidget(w) || w.dataSourceId !== id);
        pruneSingletonGroups(page);
      }
      if (r.filters) {
        const removed = new Set(r.filters.filter((f) => f.dataSourceId === id).map((f) => f.id));
        if (removed.size > 0) {
          const next = r.filters.filter((f) => !removed.has(f.id));
          if (next.length === 0) delete r.filters;
          else r.filters = next;
          detachFiltersEverywhere(r, removed);
        }
      }
    }),

  addPage: (name) => {
    const page: Page = createPage(name ?? `Page ${get().report.pages.length + 1}`);
    get().apply((r) => {
      r.pages.push(page);
    });
    return page.id;
  },
  renamePage: (pageId, name) =>
    get().apply((r) => {
      const p = r.pages.find((x) => x.id === pageId);
      if (p) p.name = name;
    }, { coalesceKey: `page-name:${pageId}` }),
  removePage: (pageId) =>
    get().apply((r) => {
      if (r.pages.length <= 1) return;
      const removed = r.pages.find((p) => p.id === pageId);
      if (!removed) return;
      // Report controls belong to the whole report: deleting the page they are stored on keeps them on every other page.
      const keptControls = removed.widgets.filter(isReportControl);
      r.pages = r.pages.filter((p) => p.id !== pageId);
      const first = r.pages[0]!;
      if (keptControls.length > 0) {
        first.widgets.push(...keptControls);
      }
      for (const p of r.pages) {
        for (const w of p.widgets) {
          if (!isDataWidget(w) || !w.reportControl) continue;
          if (w.hiddenPageIds) w.hiddenPageIds = w.hiddenPageIds.filter((id) => id !== pageId);
          if (w.hiddenPageIds && w.hiddenPageIds.length >= r.pages.length) delete w.hiddenPageIds;
          if (w.pageLayouts) delete w.pageLayouts[pageId];
          tidyReportControl(w);
        }
      }
      if (!r.pages.some((p) => !p.hidden)) {
        delete first.hidden;
      }
    }),
  setPageHidden: (pageId, hidden) =>
    get().apply((r) => {
      const page = r.pages.find((p) => p.id === pageId);
      if (!page) return;
      if (hidden) {
        if (page.hidden) return;
        const visibleCount = r.pages.filter((p) => !p.hidden).length;
        if (visibleCount <= 1) return;
        page.hidden = true;
      } else {
        if (page.hidden) delete page.hidden;
      }
    }),

  addWidget: (pageId, widget) =>
    get().apply((r) => {
      r.pages.find((p) => p.id === pageId)?.widgets.push(widget);
    }),
  updateWidget: (widgetId, recipe, coalesceKey) =>
    get().apply(
      (r) => {
        for (const page of r.pages) {
          const w = page.widgets.find((x) => x.id === widgetId);
          if (w) return isDataWidget(w) ? recipe(w) : undefined;
        }
      },
      coalesceKey ? { coalesceKey: `widget:${widgetId}:${coalesceKey}` } : undefined,
    ),
  updateDecoration: (widgetId, recipe, coalesceKey) =>
    get().apply(
      (r) => {
        for (const page of r.pages) {
          const w = page.widgets.find((x) => x.id === widgetId);
          if (w) return isDecoration(w) ? recipe(w) : undefined;
        }
      },
      coalesceKey ? { coalesceKey: `widget:${widgetId}:${coalesceKey}` } : undefined,
    ),
  setWidgetLayout: (widgetId, layout, coalesceKey) =>
    get().apply(
      (r) => {
        for (const page of r.pages) {
          const w = page.widgets.find((x) => x.id === widgetId);
          if (w) {
            if (w.layout.x !== layout.x || w.layout.y !== layout.y || w.layout.w !== layout.w || w.layout.h !== layout.h) {
              w.layout = { x: layout.x, y: layout.y, w: layout.w, h: layout.h };
            }
            return;
          }
        }
      },
      coalesceKey ? { coalesceKey: `widget:${widgetId}:${coalesceKey}` } : undefined,
    ),
  removeWidget: (widgetId) =>
    get().apply((r) => {
      for (const page of r.pages) {
        const before = page.widgets.length;
        page.widgets = page.widgets.filter((w) => w.id !== widgetId);
        if (page.widgets.length !== before) pruneSingletonGroups(page);
      }
    }),
  removeWidgets: (widgetIds) =>
    get().apply((r) => {
      const targetIds = new Set(widgetIds);
      if (targetIds.size === 0) return;
      for (const page of r.pages) {
        const before = page.widgets.length;
        page.widgets = page.widgets.filter((w) => !targetIds.has(w.id));
        if (page.widgets.length !== before) pruneSingletonGroups(page);
      }
    }),
  setLayouts: (pageId, layouts, opts) =>
    get().apply(
      (r) => {
        applyLayoutsToReport(r, pageId, layouts, opts);
      },
      opts?.coalesceKey ? { coalesceKey: opts.coalesceKey } : undefined,
    ),
  applyLayouts: (pageId, layouts, opts) =>
    get().apply(
      (r) => {
        applyLayoutsToReport(r, pageId, layouts, opts);
      },
      opts?.coalesceKey ? { coalesceKey: opts.coalesceKey } : undefined,
    ),

  setDecorationOrder: (widgetId, op) =>
    get().apply((r) => {
      for (const page of r.pages) {
        const target = page.widgets.find((w) => w.id === widgetId);
        if (!target) continue;
        if (!isDecoration(target)) return;
        const changes = reorderDecoration(page.widgets.filter(isDecoration), widgetId, op);
        for (const w of page.widgets) {
          if (isDecoration(w) && changes[w.id] !== undefined) {
            w.z = changes[w.id]!;
          }
        }
        return;
      }
    }),
  setLocked: (ids, locked) =>
    get().apply((r) => {
      const targetIds = new Set(ids);
      if (targetIds.size === 0) return;
      for (const page of r.pages) {
        for (const w of page.widgets) {
          if (!targetIds.has(w.id)) continue;
          if (locked) {
            if (!w.locked) w.locked = true;
          } else if (w.locked) {
            delete w.locked;
          }
        }
      }
    }),
  groupWidgets: (ids) => {
    const check = validateGrouping(get().report.pages, ids);
    if (!check.ok) return null;
    const { homePageId, ids: uniqueIds } = check;

    const groupId = newId("grp");
    const targetSet = new Set(uniqueIds);
    get().apply((r) => {
      const page = r.pages.find((p) => p.id === homePageId);
      if (!page) return;
      for (const w of page.widgets) {
        if (targetSet.has(w.id)) w.groupId = groupId;
      }
      pruneSingletonGroups(page);
    });
    return groupId;
  },
  ungroup: (groupId) =>
    get().apply((r) => {
      if (!groupId) return;
      for (const page of r.pages) {
        for (const w of page.widgets) {
          if (w.groupId === groupId) delete w.groupId;
        }
      }
    }),
  setReportControl: (widgetId, placement) =>
    get().apply((r) => {
      const home = r.pages.find((p) => p.widgets.some((w) => w.id === widgetId));
      const w = home?.widgets.find((x) => x.id === widgetId);
      if (!home || !w || !isDataWidget(w) || !canBeReportControl(w.type)) return;
      if (placement === null) {
        if (w.reportControl) return;
        w.reportControl = true;
        if (w.groupId) {
          // Groups belong to one page; a control shown on every page can't be in one.
          delete w.groupId;
          pruneSingletonGroups(home);
        }
        return;
      }
      const target = r.pages.find((p) => p.id === placement.pageId);
      if (!w.reportControl || !target) return;
      delete w.reportControl;
      delete w.hiddenPageIds;
      delete w.pageLayouts;
      w.layout = { ...placement.layout };
      if (target !== home) {
        home.widgets = home.widgets.filter((x) => x.id !== widgetId);
        target.widgets.push(w);
      }
    }),
  setReportControlHidden: (widgetId, pageId, hidden) =>
    get().apply((r) => {
      if (!r.pages.some((p) => p.id === pageId)) return;
      const w = r.pages.flatMap((p) => p.widgets).find((x) => x.id === widgetId);
      if (!w || !isDataWidget(w) || !w.reportControl) return;
      const ids = new Set(w.hiddenPageIds ?? []);
      if (hidden) ids.add(pageId);
      else ids.delete(pageId);
      if (ids.size >= r.pages.length) return;
      w.hiddenPageIds = r.pages.map((p) => p.id).filter((id) => ids.has(id));
      tidyReportControl(w);
    }),
  resetReportControlLayout: (widgetId, pageId) =>
    get().apply((r) => {
      const w = r.pages.flatMap((p) => p.widgets).find((x) => x.id === widgetId);
      if (!w || !isDataWidget(w) || !w.pageLayouts?.[pageId]) return;
      delete w.pageLayouts[pageId];
      tidyReportControl(w);
    }),
  pasteStyle: (sourceSnapshot, targetIds) => {
    const targetSet = new Set(targetIds);
    if (targetSet.size === 0) return false;
    let matched = false;
    get().apply((r) => {
      for (const page of r.pages) {
        for (const w of page.widgets) {
          if (!targetSet.has(w.id)) continue;
          const patch = computePasteStyle(sourceSnapshot, w);
          if (!patch) continue;
          matched = true;
          if (patch.kind === "chart" && isDataWidget(w)) {
            pruneUnknownPeriodAnnotations(patch.style, r.namedPeriods);
            w.style = patch.style;
          } else if (patch.kind === "shape" && isDecoration(w)) {
            w.shape = patch.shape;
          } else if (patch.kind === "line" && isDecoration(w)) {
            w.line = patch.line;
          } else if (patch.kind === "text" && isDecoration(w)) {
            if (w.text === undefined && patch.color === undefined && patch.background === undefined) continue;
            const blocks = w.text ? w.text.blocks : [{ type: "paragraph" as const, runs: [] }];
            const nextText: TextContent = { blocks };
            if (patch.color !== undefined) nextText.color = patch.color;
            if (patch.background !== undefined) nextText.background = patch.background;
            w.text = nextText;
          }
        }
      }
    });
    return matched;
  },
  pasteWidgets: (pageId, clipboard) => {
    if (clipboard.length === 0) return [];
    const report = get().report;
    if (!report.pages.some((p) => p.id === pageId)) return [];
    const targetWidgets = widgetsOnPage(report, report.pages.find((p) => p.id === pageId)!);
    const created = computePasteWidgets(clipboard, targetWidgets, () => newId("widget"), () => newId("grp"), {
      takenUrlNames: takenUrlNames(report),
    });
    if (created.length === 0) return [];
    get().apply((r) => {
      for (const w of created) {
        if (isDataWidget(w)) pruneUnknownNamedPeriods(w, r.namedPeriods);
      }
      r.pages.find((p) => p.id === pageId)?.widgets.push(...created);
    });
    return created.map((w) => w.id);
  },

  addSavedFilter: (filter, attachTo) =>
    get().apply((r) => {
      (r.filters ??= []).push(filter);
      if (attachTo) {
        const holder = findAttachmentHolder(r, attachTo);
        if (holder && !holder.filterIds?.includes(filter.id)) {
          (holder.filterIds ??= []).push(filter.id);
        }
      }
    }),
  updateSavedFilter: (id, filter) =>
    get().apply((r) => {
      if (!r.filters) return;
      const idx = r.filters.findIndex((f) => f.id === id);
      if (idx >= 0) r.filters[idx] = { ...filter, id };
    }),
  deleteSavedFilter: (id) =>
    get().apply((r) => {
      if (r.filters) {
        const next = r.filters.filter((f) => f.id !== id);
        if (next.length !== r.filters.length) {
          if (next.length === 0) delete r.filters;
          else r.filters = next;
        }
      }
      detachFiltersEverywhere(r, new Set([id]));
    }),
  attachFilter: (target, filterId) =>
    get().apply((r) => {
      if (!r.filters?.some((f) => f.id === filterId)) return;
      const holder = findAttachmentHolder(r, target);
      if (!holder || holder.filterIds?.includes(filterId)) return;
      (holder.filterIds ??= []).push(filterId);
    }),
  detachFilter: (target, filterId) =>
    get().apply((r) => {
      const holder = findAttachmentHolder(r, target);
      if (!holder) return;
      removeFilterIds(holder, new Set([filterId]));
    }),

  addParameter: (dsId, parameter) =>
    get().apply((r) => {
      const ds = r.dataSources.find((d) => d.id === dsId);
      if (!ds) return;
      (ds.parameters ??= []).push(parameter);
    }),
  updateParameter: (dsId, parameterId, parameter) =>
    get().apply((r) => {
      const ds = r.dataSources.find((d) => d.id === dsId);
      if (!ds?.parameters) return;
      const idx = ds.parameters.findIndex((p) => p.id === parameterId);
      if (idx >= 0) ds.parameters[idx] = { ...parameter, id: parameterId };
    }),
  removeParameter: (dsId, parameterId) =>
    get().apply((r) => {
      const ds = r.dataSources.find((d) => d.id === dsId);
      if (!ds?.parameters) return;
      if (fieldsReferencingParameter(ds.fields, parameterId).length > 0) return;
      const next = ds.parameters.filter((p) => p.id !== parameterId);
      if (next.length === ds.parameters.length) return;
      if (next.length === 0) delete ds.parameters;
      else ds.parameters = next;
      for (const page of r.pages) {
        for (const w of page.widgets) {
          if (isDataWidget(w) && w.dataSourceId === dsId && w.parameterId === parameterId) {
            delete w.parameterId;
          }
        }
      }
    }),

  addNamedPeriod: (period) =>
    get().apply((r) => {
      const list = r.namedPeriods ?? [];
      if (list.length >= MAX_NAMED_PERIODS) return;
      if (list.some((p) => p.id === period.id)) return;
      (r.namedPeriods ??= []).push(period);
    }),
  updateNamedPeriod: (id, period) =>
    get().apply((r) => {
      if (!r.namedPeriods) return;
      const idx = r.namedPeriods.findIndex((p) => p.id === id);
      if (idx < 0) return;
      const cur = r.namedPeriods[idx]!;
      if (cur.name === period.name && cur.from === period.from && cur.to === period.to) return;
      r.namedPeriods[idx] = { ...period, id };
    }),
  removeNamedPeriod: (id) =>
    get().apply((r) => {
      if (!r.namedPeriods) return;
      const period = r.namedPeriods.find((p) => p.id === id);
      if (!period) return;
      const next = r.namedPeriods.filter((p) => p.id !== id);
      if (next.length === 0) delete r.namedPeriods;
      else r.namedPeriods = next;

      for (const page of r.pages) {
        for (const w of page.widgets) {
          if (!isDataWidget(w)) continue;
          if (w.dateRange?.kind === "named" && w.dateRange.periodId === id) {
            w.dateRange = { kind: "fixed", from: period.from, to: period.to };
          }
          if (w.defaultDateRange?.kind === "named" && w.defaultDateRange.periodId === id) {
            delete w.defaultDateRange;
            const fieldId = w.query.dimensions[0]?.fieldId;
            if (fieldId) {
              w.defaultFilter = { kind: "range", dimension: { fieldId }, from: period.from, to: period.to };
            }
          }
          if (Array.isArray(w.style.periodAnnotations) && w.style.periodAnnotations.includes(id)) {
            const remaining = w.style.periodAnnotations.filter((pid) => pid !== id);
            if (remaining.length === 0) delete w.style.periodAnnotations;
            else w.style.periodAnnotations = remaining;
          }
        }
      }
    }),
}));
