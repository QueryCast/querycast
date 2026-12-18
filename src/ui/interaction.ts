import { findDataWidget, findWidget } from "../document/selectors";
import { useDocumentStore } from "../document/store";
import type { DataWidget, FilterClause, ScalarValue } from "../document/types";
import { crossFilterKey, effectiveSpec } from "../query/effectiveSpec";
import { canDrillDown, clickAction, initializeInteraction, nextTableSort, reconcileInteraction } from "../query/interaction";
import { applyInteraction, useUiStore } from "./store";

const doc = () => useDocumentStore.getState();
const ui = () => useUiStore.getState();

// In edit mode, the first press on an unselected widget only selects it so selecting/dragging
// never triggers cross-filters; view mode always interacts.
const press = { widgetId: null as string | null, wasSelected: false };
export function notePress(widgetId: string): void {
  press.widgetId = widgetId;
  press.wasSelected = ui().selectedWidgetId === widgetId && ui().selectedWidgetIds.length === 1;
}

export function handleElementClick(widgetId: string, value: ScalarValue, additive: boolean, second?: ScalarValue): void {
  const { mode, drill, drillMode } = ui();
  if (mode === "edit" && !(press.widgetId === widgetId && press.wasSelected)) return;
  const widget = findDataWidget(doc().report, widgetId);
  if (!widget) return;

  const action = clickAction(widget, drill[widgetId], drillMode.has(widgetId));
  if (action === "drill") drillIntoElement(widgetId, value);
  else if (action === "filter" && second !== undefined) applyInteraction({ kind: "filterByCell", widgetId, value, second });
  else if (action === "filter") filterByElement(widgetId, value, additive);
}

export function filterByElement(widgetId: string, value: ScalarValue, additive = false): void {
  applyInteraction({ kind: "filterByElement", widgetId, value, additive });
}

export function filterByBreakdown({ widgetId, breakdown, category }: { widgetId: string; breakdown: ScalarValue; category?: ScalarValue }): void {
  applyInteraction({ kind: "filterByBreakdown", widgetId, breakdown, category });
}

export function drillIntoElement(widgetId: string, value: ScalarValue): void {
  const widget = findDataWidget(doc().report, widgetId);
  if (!widget || !canDrillDown(widget, ui().drill[widgetId])) return;
  ui().drillDown(widgetId, value);
}

export function handleTableSort(widgetId: string, column: string, additive: boolean): void {
  const widget = findDataWidget(doc().report, widgetId);
  if (!widget || widget.type !== "table") return;
  const { mode, tableSort, filters, drill, metricChoice } = ui();
  if (mode === "view") {
    const current = Object.hasOwn(tableSort, widgetId)
      ? tableSort[widgetId]!
      : effectiveSpec(widget, filters, drill, undefined, metricChoice).spec.sort;
    ui().setTableSort(widgetId, nextTableSort(current, column, additive));
    return;
  }
  const next = nextTableSort(widget.query.sort, column, additive);
  doc().updateWidget(widgetId, (w) => {
    w.query.sort = next;
  });
}

export function clearCrossFilter(widgetId: string): void {
  ui().clearFilter(crossFilterKey(widgetId));
}

export function setControlFilter(widget: Pick<DataWidget, "id" | "dataSourceId">, clause: FilterClause | null): void {
  if (clause === null) ui().clearFilter(widget.id);
  else ui().setFilter(widget.id, { dataSourceId: widget.dataSourceId, sourceWidgetId: widget.id, clause });
}

export function saveControlDefault(widgetId: string): void {
  const clause = ui().filters[widgetId]?.clause;
  doc().updateWidget(widgetId, (w) => {
    if (clause) w.defaultFilter = structuredClone(clause);
    else delete w.defaultFilter;
  });
}

export function initInteractionState(): void {
  useUiStore.setState((state) => initializeInteraction(state, doc().report));
}

/** Reconcile runtime interactions synchronously, before the canvas renders the edited report. */
export function startInteractionSync(): () => void {
  if (Object.keys(ui().filters).length === 0) initInteractionState();
  return useDocumentStore.subscribe((s, prev) => {
    if (s.report === prev.report) return;

    const loaded = s.loadEpoch !== prev.loadEpoch;
    useUiStore.setState((state) => {
      const interaction = loaded
        ? initializeInteraction(state, s.report)
        : reconcileInteraction(state, prev.report, s.report);
      if (loaded) {
        return {
          ...interaction,
          selectedWidgetId: null,
          selectedWidgetIds: [],
          clipboardWidgets: [],
          copiedStyle: null,
          canvasNotice: null,
          viewDataWidgetId: null,
        };
      }
      // An undo can remove the source whose editor is open; a stale id would keep canvas shortcuts off.
      const editorGone = state.activeDataSourceId !== null && !s.report.dataSources.some((d) => d.id === state.activeDataSourceId);
      const next = editorGone ? { ...interaction, activeDataSourceId: null, activeDataSourceSection: "fields" as const } : interaction;
      if (state.selectedWidgetIds.length === 0) return next;
      const kept = state.selectedWidgetIds.filter((id) => findWidget(s.report, id) !== undefined);
      if (kept.length === state.selectedWidgetIds.length) return next;
      const nextPrimary = state.selectedWidgetId && kept.includes(state.selectedWidgetId) ? state.selectedWidgetId : kept[kept.length - 1] ?? null;
      return { ...next, selectedWidgetId: nextPrimary, selectedWidgetIds: kept };
    });
  });
}
