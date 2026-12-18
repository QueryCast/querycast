import { fieldCardinalities } from "../data/profile";
import { useDataStatus } from "../data/status";
import { decorationFromPreset, PRESET_META, type DecorationPreset } from "../document/decorations";
import { newId } from "../document/ids";
import { canvasWidgets, dataWidgetsOf, findWidget, isDataWidget, isDecoration, isReportControl, pageOfWidget, resolvePage } from "../document/selectors";
import { useDocumentStore } from "../document/store";
import type { ChartType, ControlType, DataWidget, Field, ImageContent, Page, Widget, WidgetType } from "../document/types";
import { isControlType } from "../query/interaction";
import { disambiguateUrlName, takenUrlNames, uniqueUrlName, urlNameOnFieldChange } from "../query/urlNames";
import { useUiStore } from "../ui/store";
import { copyableStyle, moveGroup, validateGrouping } from "./canvasTools";
import { defaultControlField, defaultSpecFor, specForDroppedField, type Cardinality, type DefaultSpec } from "./defaults";
import { canBeReportControl, CHART_META, CONTROL_META, GRID_COLS, isChartType } from "./meta";
import { clampLayout, findFreeSpot, imageGridSize } from "./placement";
import { placeReportControls, widgetsOnPage } from "./reportControls";

const doc = () => useDocumentStore.getState();
const ui = () => useUiStore.getState();

export function activePage() {
  return resolvePage(doc().report.pages, ui().activePageId);
}

const onPage = (page: Page) => widgetsOnPage(doc().report, page);

function pickDataSourceId(): string | undefined {
  const { report } = doc();
  const selected = findWidget(report, ui().selectedWidgetId);
  const pageWidgets = dataWidgetsOf(activePage());
  const candidate = (selected && isDataWidget(selected) ? selected.dataSourceId : undefined) ?? pageWidgets[pageWidgets.length - 1]?.dataSourceId;
  if (candidate && report.dataSources.some((d) => d.id === candidate)) return candidate;
  return report.dataSources[0]?.id;
}

const withTimeout = <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([p, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);

export function revealWidget(widgetId: string) {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      document.querySelector(`[data-widget-id="${widgetId}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }),
  );
}

function commitNewWidget(pageId: string, widget: Widget) {
  doc().addWidget(pageId, widget);
  ui().selectWidget(widget.id);
  ui().setRightPanelTab("setup");
  revealWidget(widget.id);
}

export type InsertOptions = {
  dataSourceId?: string;
  at?: { x: number; y: number };
  field?: Field;
};

export async function insertChart(type: ChartType, opts: InsertOptions = {}): Promise<string | undefined> {
  const dsId = opts.dataSourceId ?? pickDataSourceId();
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds) return undefined;
  const page = activePage();

  const ready = useDataStatus.getState().sources[ds.id]?.state === "ready";
  const card: Cardinality = ready && (CHART_META[type].usesCardinality || opts.field) ? await withTimeout(fieldCardinalities(ds), 400, {}) : {};

  let t = type;
  let spec: DefaultSpec;
  if (opts.field) {
    const dropped = specForDroppedField(opts.field, ds.fields, card);
    t = dropped.type;
    spec = dropped.spec;
  } else {
    const variant = dataWidgetsOf(page).filter((w) => w.type === type).length;
    spec = defaultSpecFor(type, ds.fields, variant, card);
  }

  const meta = CHART_META[t];
  // Re-read the page: the await above may have let the document change.
  const current = activePage();
  const occupied = onPage(current).filter(isDataWidget);
  const layout = findFreeSpot(
    occupied.map((w) => w.layout),
    meta.size,
    { from: opts.at },
  );
  const widget: DataWidget = {
    id: newId("widget"),
    type: t,
    dataSourceId: ds.id,
    layout,
    query: spec.query,
    style: spec.style,
  };
  commitNewWidget(current.id, widget);
  return widget.id;
}

export async function insertControl(type: ControlType, opts: { dataSourceId?: string } = {}): Promise<string | undefined> {
  const dsId = opts.dataSourceId ?? pickDataSourceId();
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds) return undefined;
  const ready = useDataStatus.getState().sources[ds.id]?.state === "ready";
  const listLike = (t: WidgetType) => t === "dropdown" || t === "multiselect" || t === "fixedlist";
  const card: Cardinality = ready && listLike(type) ? await withTimeout(fieldCardinalities(ds), 400, {}) : {};
  const report = doc().report;
  const current = activePage();
  const occupied = onPage(current).filter(isDataWidget);
  // Option lists share the field pool so successive controls start on different fields.
  const variant = dataWidgetsOf(current).filter((w) => (listLike(type) ? listLike(w.type) && w.dataSourceId === ds.id : w.type === type && w.dataSourceId === ds.id)).length;
  if (type === "parameter") {
    const params = ds.parameters ?? [];
    const param = params.length > 0 ? params[variant % params.length] : undefined;
    const widget: DataWidget = {
      id: newId("widget"),
      type,
      dataSourceId: ds.id,
      layout: findFreeSpot(
        occupied.map((w) => w.layout),
        CONTROL_META[type].size,
      ),
      query: { dimensions: [], metrics: [], filters: [], sort: [] },
      style: { showTitle: true },
      ...(param ? { parameterId: param.id } : {}),
    };
    commitNewWidget(current.id, widget);
    return widget.id;
  }
  const field = defaultControlField(type, ds.fields, variant, card);
  const urlName = field ? uniqueUrlName(field.name, takenUrlNames(report)) : undefined;
  const widget: DataWidget = {
    id: newId("widget"),
    type,
    dataSourceId: ds.id,
    layout: findFreeSpot(
      occupied.map((w) => w.layout),
      CONTROL_META[type].size,
    ),
    query: { dimensions: field ? [{ fieldId: field.id }] : [], metrics: [], filters: [], sort: [] },
    style: { showTitle: true },
    ...(urlName !== undefined ? { urlName } : {}),
  };
  commitNewWidget(current.id, widget);
  return widget.id;
}

export function insertWidget(type: WidgetType): Promise<string | undefined> {
  return isChartType(type) ? insertChart(type) : insertControl(type);
}

// Decorations may overlap anything, so the spot only avoids other widgets to be visible.
export function insertDecoration(preset: DecorationPreset): string | undefined {
  const page = activePage();
  const layout = findFreeSpot(
    onPage(page).map((w) => w.layout),
    PRESET_META[preset].size,
  );
  const widget = decorationFromPreset(preset, newId("widget"), layout);
  commitNewWidget(page.id, widget);
  return widget.id;
}

export function insertImage(image: ImageContent, pixels: { width: number; height: number }): string {
  const page = activePage();
  const layout = findFreeSpot(
    onPage(page).map((w) => w.layout),
    imageGridSize(pixels),
  );
  const widget: Widget = { id: newId("widget"), kind: "image", layout, image };
  commitNewWidget(page.id, widget);
  return widget.id;
}

export function duplicateWidget(widgetId: string): string | undefined {
  const { report } = doc();
  const source = findWidget(report, widgetId);
  const page = pageOfWidget(report, widgetId);
  if (!source || !page) return undefined;
  // A copy of a report control is an ordinary control beside it on the page being edited (as a pasted copy is).
  const targetPage = isReportControl(source) ? activePage() : page;
  const shown = onPage(targetPage);
  const from = shown.find((w) => w.id === widgetId)?.layout ?? source.layout;
  // A copy of a decoration may sit anywhere (it is in the background layer), so offset it a little; data widgets never overlap.
  const layout = isDecoration(source)
    ? clampLayout({ ...source.layout, x: source.layout.x + 2, y: source.layout.y + 2 }, GRID_COLS)
    : findFreeSpot(
        shown.filter(isDataWidget).map((w) => w.layout),
        from,
        { from: { x: from.x + from.w, y: from.y } },
      );
  const copy: Widget = { ...structuredClone(source), id: newId("widget"), layout };
  delete copy.groupId;
  if (isDataWidget(copy)) {
    delete copy.reportControl;
    delete copy.hiddenPageIds;
    delete copy.pageLayouts;
  }
  if (isDataWidget(copy) && isControlType(copy.type) && copy.urlName) {
    copy.urlName = disambiguateUrlName(copy.urlName, takenUrlNames(report));
  }
  commitNewWidget(targetPage.id, copy);
  return copy.id;
}

export function deleteWidget(widgetId: string): void {
  const widget = findWidget(doc().report, widgetId);
  if (!widget || widget.locked) return;
  doc().removeWidget(widgetId);
  const state = ui();
  if (state.selectedWidgetIds.includes(widgetId)) {
    const remaining = state.selectedWidgetIds.filter((id) => id !== widgetId);
    state.selectWidgets(remaining, state.selectedWidgetId === widgetId ? null : state.selectedWidgetId);
  }
}

export function changeControlField(widgetId: string, fieldId: string): void {
  const report = doc().report;
  const live = findWidget(report, widgetId);
  if (!live || !isDataWidget(live) || !isControlType(live.type) || live.type === "parameter") return;
  const oldFieldId = live.query.dimensions[0]?.fieldId;
  if (oldFieldId === fieldId) return;
  const ds = report.dataSources.find((d) => d.id === live.dataSourceId);
  const oldFieldName = ds?.fields.find((f) => f.id === oldFieldId)?.name;
  const newFieldName = ds?.fields.find((f) => f.id === fieldId)?.name;
  const nextUrlName = urlNameOnFieldChange(live.urlName, oldFieldName, newFieldName, takenUrlNames(report, widgetId));
  doc().updateWidget(widgetId, (w) => {
    w.query.dimensions = [{ fieldId }];
    delete w.defaultFilter;
    delete w.defaultDateRange;
    if (nextUrlName === undefined) delete w.urlName;
    else w.urlName = nextUrlName;
  });
}

export function changeControlParameter(widgetId: string, parameterId: string): void {
  const report = doc().report;
  const live = findWidget(report, widgetId);
  if (!live || !isDataWidget(live) || live.type !== "parameter") return;
  if (live.parameterId === parameterId) return;
  const ds = report.dataSources.find((d) => d.id === live.dataSourceId);
  if (!ds?.parameters?.some((p) => p.id === parameterId)) return;
  doc().updateWidget(widgetId, (w) => {
    w.parameterId = parameterId;
  });
}

export function changeControlDataSource(widgetId: string, dataSourceId: string): void {
  const report = doc().report;
  const live = findWidget(report, widgetId);
  if (!live || !isDataWidget(live) || !isControlType(live.type) || live.dataSourceId === dataSourceId) return;
  const nextSource = report.dataSources.find((d) => d.id === dataSourceId);
  if (!nextSource) return;
  if (live.type === "parameter") {
    const nextParam = nextSource.parameters?.[0];
    doc().updateWidget(widgetId, (w) => {
      w.dataSourceId = nextSource.id;
      w.query.dimensions = [];
      if (nextParam) w.parameterId = nextParam.id;
      else delete w.parameterId;
      delete w.defaultFilter;
      delete w.defaultDateRange;
      delete w.urlName;
      delete w.filterIds;
    });
    return;
  }
  const oldSource = report.dataSources.find((d) => d.id === live.dataSourceId);
  const oldFieldName = oldSource?.fields.find((f) => f.id === live.query.dimensions[0]?.fieldId)?.name;
  const nextField = defaultControlField(live.type as ControlType, nextSource.fields);
  const nextUrlName = urlNameOnFieldChange(live.urlName, oldFieldName, nextField?.name, takenUrlNames(report, widgetId));
  doc().updateWidget(widgetId, (w) => {
    w.dataSourceId = nextSource.id;
    w.query.dimensions = nextField ? [{ fieldId: nextField.id }] : [];
    delete w.defaultFilter;
    delete w.defaultDateRange;
    delete w.filterIds;
    if (nextUrlName === undefined) delete w.urlName;
    else w.urlName = nextUrlName;
  });
}

// Rapid presses coalesce into one undo step.
export function nudgeWidget(widgetId: string, dx: number, dy: number): void {
  const widget = findWidget(doc().report, widgetId);
  if (!widget || widget.locked) return;
  if (isReportControl(widget)) {
    // Nudged where it is on this page; from its usual spot that moves it on every page, as a drag does.
    const page = activePage();
    const placed = placeReportControls(doc().report, page).find((p) => p.control.id === widgetId);
    if (!placed) return;
    const next = clampLayout({ ...placed.layout, x: placed.layout.x + dx, y: placed.layout.y + dy }, GRID_COLS);
    doc().setLayouts(page.id, { [widgetId]: next }, { moved: [widgetId], coalesceKey: `widget:${widgetId}:nudge` });
    return;
  }
  const next = clampLayout({ ...widget.layout, x: widget.layout.x + dx, y: widget.layout.y + dy }, GRID_COLS);
  doc().setWidgetLayout(widgetId, { ...widget.layout, x: next.x, y: next.y }, "nudge");
}

// Turned off, the control stays where it is on the page being edited and leaves every other page.
export function setShowOnEveryPage(widgetId: string, on: boolean): void {
  const w = findWidget(doc().report, widgetId);
  if (!w || !isDataWidget(w) || !canBeReportControl(w.type) || Boolean(w.reportControl) === on) return;
  if (on) {
    doc().setReportControl(widgetId, null);
    return;
  }
  const page = activePage();
  const placed = placeReportControls(doc().report, page).find((p) => p.control.id === widgetId);
  const layout =
    placed?.layout ??
    findFreeSpot(
      canvasWidgets(page)
        .filter(isDataWidget)
        .map((x) => x.layout),
      CONTROL_META[w.type as ControlType].size,
    );
  doc().setReportControl(widgetId, { pageId: page.id, layout });
  ui().selectWidget(widgetId);
  revealWidget(widgetId);
}

export function hideReportControlHere(widgetId: string): void {
  doc().setReportControlHidden(widgetId, activePage().id, true);
  const state = ui();
  if (state.selectedWidgetIds.includes(widgetId)) state.selectWidget(null);
}

export function deleteWidgets(ids: readonly string[]): void {
  const { report } = doc();
  const unlocked = [...new Set(ids)].filter((id) => {
    const w = findWidget(report, id);
    return w !== undefined && !w.locked;
  });
  if (unlocked.length === 0) return;
  doc().removeWidgets(unlocked);
  const removed = new Set(unlocked);
  const state = ui();
  const remaining = state.selectedWidgetIds.filter((id) => !removed.has(id));
  state.selectWidgets(remaining, state.selectedWidgetId && !removed.has(state.selectedWidgetId) ? state.selectedWidgetId : null);
}

export function duplicateWidgets(ids: readonly string[]): string[] {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  if (unique.length === 1) {
    const id = duplicateWidget(unique[0]!);
    return id ? [id] : [];
  }
  const { report } = doc();
  const widgets = unique.map((id) => findWidget(report, id)).filter((w): w is Widget => w !== undefined);
  if (widgets.length === 0) return [];
  const page = activePage();
  const created = doc().pasteWidgets(page.id, widgets);
  if (created.length > 0) ui().selectWidgets(created);
  return created;
}

export function nudgeWidgets(ids: readonly string[], dx: number, dy: number): void {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  if (unique.length === 1) {
    nudgeWidget(unique[0]!, dx, dy);
    return;
  }
  const page = activePage();
  const all = onPage(page);
  const selected = all.filter((w) => unique.includes(w.id));
  if (selected.length === 0) return;
  if (selected.some((w) => w.locked)) {
    ui().showCanvasNotice("Unlock selected widgets to move them");
    return;
  }
  const moved = moveGroup(all, unique, dx, dy, GRID_COLS);
  if (!moved) {
    ui().showCanvasNotice("Can't move there: it would overlap another chart or control");
    return;
  }
  doc().applyLayouts(page.id, moved, { coalesceKey: `nudge:${[...unique].sort().join(",")}` });
}

export function copyWidgets(ids?: readonly string[]): boolean {
  const targetIds = ids ?? ui().selectedWidgetIds;
  const { report } = doc();
  const widgets = [...new Set(targetIds)]
    .map((id) => findWidget(report, id))
    .filter((w): w is Widget => w !== undefined);
  if (widgets.length === 0) return false;
  ui().setClipboardWidgets(structuredClone(widgets));
  return true;
}

export function pasteClipboardWidgets(): string[] {
  const clipboard = ui().clipboardWidgets;
  if (clipboard.length === 0) return [];
  const page = activePage();
  const created = doc().pasteWidgets(page.id, clipboard);
  if (created.length > 0) {
    ui().selectWidgets(created);
    revealWidget(created[0]!);
  }
  return created;
}

export function copyWidgetStyle(widgetId?: string | null): boolean {
  const id = widgetId ?? ui().selectedWidgetId;
  if (!id) return false;
  const widget = findWidget(doc().report, id);
  if (!widget) return false;
  const style = copyableStyle(widget);
  if (!style) {
    ui().showCanvasNotice("This widget has no copyable style");
    return false;
  }
  ui().setCopiedStyle(style);
  return true;
}

export function pasteStyleToWidgets(targetIds?: readonly string[]): boolean {
  const copied = ui().copiedStyle;
  const ids = targetIds ?? ui().selectedWidgetIds;
  if (!copied || ids.length === 0) return false;
  const applied = doc().pasteStyle(copied, ids);
  if (!applied) {
    ui().showCanvasNotice(ids.length > 1 ? "Copied style isn't compatible with the selected widgets" : "Copied style isn't compatible with this widget");
  }
  return applied;
}

export function groupSelection(ids?: readonly string[]): string | null {
  const targetIds = ids ?? ui().selectedWidgetIds;
  if (targetIds.length < 2) return null;
  const check = validateGrouping(doc().report.pages, targetIds);
  if (!check.ok) {
    ui().showCanvasNotice(check.reason);
    return null;
  }
  return doc().groupWidgets(targetIds);
}

export function ungroupSelection(ids?: readonly string[]): boolean {
  const { report } = doc();
  const targetIds = ids ?? ui().selectedWidgetIds;
  const primary = findWidget(report, ui().selectedWidgetId);
  const groupId =
    primary?.groupId ??
    targetIds.map((id) => findWidget(report, id)?.groupId).find((g): g is string => Boolean(g));
  if (!groupId) return false;
  doc().ungroup(groupId);
  return true;
}

let pendingCollapse: { widgetId: string; x: number; y: number } | null = null;

// A plain left-click on a member of an already-selected group or multi-selection defers collapsing to that widget
// until mouse up, so dragging it moves the whole selection.
export function selectWidgetOnMouseDown(
  widgetId: string,
  opts: { additive: boolean; button: number; clientX: number; clientY: number },
): void {
  pendingCollapse = null;
  const state = ui();
  if (state.mode === "view") return;

  const page = activePage();
  const rendered = onPage(page);
  const clicked = rendered.find((w) => w.id === widgetId);

  const groupMemberIds = (w: Widget | undefined): string[] => {
    if (!w?.groupId) return [widgetId];
    const members = rendered.filter((x) => x.groupId === w.groupId).map((x) => x.id);
    return members.length >= 2 ? members : [widgetId];
  };

  if (opts.button === 2) {
    if (state.selectedWidgetIds.includes(widgetId)) {
      if (state.selectedWidgetId !== widgetId) state.selectWidgets(state.selectedWidgetIds, widgetId);
      return;
    }
    const members = groupMemberIds(clicked);
    if (members.length >= 2) state.selectWidgets(members, widgetId);
    else state.selectWidget(widgetId);
    return;
  }

  if (opts.button !== 0) return;

  if (opts.additive) {
    // Ctrl/⌘/Shift-click inside a chart is also the additive cross-filter gesture, so it never deselects a chart that
    // is already selected (that would drop the selection the click is filtering). Decorations toggle as usual.
    if (clicked && isDataWidget(clicked) && state.selectedWidgetIds.includes(widgetId)) {
      if (state.selectedWidgetId !== widgetId) state.selectWidgets(state.selectedWidgetIds, widgetId);
      return;
    }
    state.toggleWidgetSelection(widgetId);
    return;
  }

  if (state.selectedWidgetIds.length >= 2 && state.selectedWidgetIds.includes(widgetId)) {
    if (state.selectedWidgetId !== widgetId) state.selectWidgets(state.selectedWidgetIds, widgetId);
    pendingCollapse = { widgetId, x: opts.clientX, y: opts.clientY };
    return;
  }

  const members = groupMemberIds(clicked);
  if (members.length >= 2) state.selectWidgets(members, widgetId);
  else state.selectWidget(widgetId);
}

export function finishWidgetMouseUp(widgetId: string, clientX: number, clientY: number): void {
  const pending = pendingCollapse;
  pendingCollapse = null;
  if (!pending || pending.widgetId !== widgetId) return;
  if (Math.hypot(clientX - pending.x, clientY - pending.y) < 4) {
    ui().selectWidget(widgetId);
  }
}
