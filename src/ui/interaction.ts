import { findDataWidget, findWidget } from "../document/selectors";
import { useDocumentStore } from "../document/store";
import type { DataWidget, FilterClause, NumericRange, QuerySpec, Report, ScalarValue } from "../document/types";
import { crossFilterKey, effectiveSpec } from "../query/effectiveSpec";
import { canDrillDown, clickAction, initializeInteraction, nextTableSort, reconcileInteraction } from "../query/interaction";
import { pivotColumnCount } from "../query/pivotQuery";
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

export function handleRangeClick(widgetId: string, range: NumericRange): void {
  const { mode, drill, drillMode } = ui();
  if (mode === "edit" && !(press.widgetId === widgetId && press.wasSelected)) return;
  const widget = findDataWidget(doc().report, widgetId);
  if (!widget) return;

  if (clickAction(widget, drill[widgetId], drillMode.has(widgetId)) === "filter") {
    filterByRange(widgetId, range);
  }
}

export function filterByElement(widgetId: string, value: ScalarValue, additive = false): void {
  applyInteraction({ kind: "filterByElement", widgetId, value, additive });
}

export function filterByRange(widgetId: string, range: NumericRange): void {
  applyInteraction({ kind: "filterByRange", widgetId, range });
}

export function filterByBreakdown({
  widgetId,
  breakdown,
  category,
  range,
}: {
  widgetId: string;
  breakdown: ScalarValue;
  category?: ScalarValue;
  range?: NumericRange;
}): void {
  applyInteraction({ kind: "filterByBreakdown", widgetId, breakdown, category, range });
}

export function drillIntoElement(widgetId: string, value: ScalarValue): void {
  const widget = findDataWidget(doc().report, widgetId);
  if (!widget || !canDrillDown(widget, ui().drill[widgetId])) return;
  ui().drillDown(widgetId, value);
}

function sortColumnIdentity(widget: Pick<DataWidget, "type" | "dataSourceId">, spec: QuerySpec, column: string): string | null {
  const dim = /^d(\d+)$/.exec(column);
  if (dim) {
    const i = Number(dim[1]);
    if (widget.type === "pivot" && i >= spec.dimensions.length - pivotColumnCount(spec)) return null;
    const ref = spec.dimensions[i];
    return ref ? `${widget.type}:${widget.dataSourceId}:d:${ref.fieldId}:${ref.granularity ?? ""}` : null;
  }
  const metric = /^m(\d+)(?:_(prev|delta|pct))?$/.exec(column);
  if (metric) {
    if (widget.type === "pivot" && metric[2]) return null;
    const ref = spec.metrics[Number(metric[1])];
    return ref ? `${widget.type}:${widget.dataSourceId}:m:${ref.fieldId}:${ref.agg ?? ""}:${ref.showAs ?? ""}:${metric[2] ?? ""}` : null;
  }
  return null;
}

export function handleTableSort(
  widgetId: string,
  column: string,
  additive: boolean,
  shown?: Pick<DataWidget, "type" | "dataSourceId" | "query">,
): void {
  const widget = findDataWidget(doc().report, widgetId);
  if (!widget || (widget.type !== "table" && widget.type !== "pivot")) return;
  const { mode, tableSort, filters, drill, metricChoice } = ui();
  const liveSpec = effectiveSpec(widget, filters, drill, undefined, metricChoice).spec;
  if (shown) {
    const expected = sortColumnIdentity(shown, shown.query, column);
    if (expected === null || expected !== sortColumnIdentity(widget, liveSpec, column)) return;
  }
  // A temporary metric selection can put another metric at the saved column index.
  if (mode === "view" || liveSpec.metrics !== widget.query.metrics) {
    const current = Object.hasOwn(tableSort, widgetId) ? tableSort[widgetId]! : liveSpec.sort;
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

export function setControlFilter(widget: Pick<DataWidget, "id" | "dataSourceId" | "targetWidgetIds">, clause: FilterClause | null): void {
  if (clause === null) ui().clearFilter(widget.id);
  else {
    ui().setFilter(widget.id, {
      dataSourceId: widget.dataSourceId,
      sourceWidgetId: widget.id,
      ...(widget.targetWidgetIds !== undefined && { targetWidgetIds: [...widget.targetWidgetIds] }),
      clause,
    });
  }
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

function pivotExpandSig(w: DataWidget): string {
  const r = w.query.dimensions.length - pivotColumnCount(w.query);
  const rowDims = w.query.dimensions.slice(0, r).map((d) => [d.fieldId, d.granularity ?? null]);
  const depth = Math.min(w.style.pivotExpandLevels ?? r, r);
  return JSON.stringify([w.dataSourceId, rowDims, depth]);
}

function reconcilePivotToggled(pivotToggled: Record<string, string[]>, before: Report, after: Report): Record<string, string[]> {
  const ids = Object.keys(pivotToggled);
  if (ids.length === 0) return pivotToggled;
  let next: Record<string, string[]> | null = null;
  for (const id of ids) {
    const prev = findDataWidget(before, id);
    const cur = findDataWidget(after, id);
    if (!cur || cur.type !== "pivot" || !prev || prev.type !== "pivot" || (prev !== cur && pivotExpandSig(prev) !== pivotExpandSig(cur))) {
      next ??= { ...pivotToggled };
      delete next[id];
    }
  }
  return next ?? pivotToggled;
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
          pivotToggled: {},
          selectedWidgetId: null,
          selectedWidgetIds: [],
          clipboardWidgets: [],
          copiedStyle: null,
          viewDataWidgetId: null,
        };
      }
      const pivotToggled = reconcilePivotToggled(state.pivotToggled, prev.report, s.report);
      const withPivot = pivotToggled === state.pivotToggled ? interaction : { ...interaction, pivotToggled };
      // An undo can remove the source whose editor is open; a stale id would keep canvas shortcuts off.
      const editorGone = state.activeDataSourceId !== null && !s.report.dataSources.some((d) => d.id === state.activeDataSourceId);
      const next = editorGone ? { ...withPivot, activeDataSourceId: null, activeDataSourceSection: "fields" as const } : withPivot;
      if (state.selectedWidgetIds.length === 0) return next;
      const kept = state.selectedWidgetIds.filter((id) => findWidget(s.report, id) !== undefined);
      if (kept.length === state.selectedWidgetIds.length) return next;
      const nextPrimary = state.selectedWidgetId && kept.includes(state.selectedWidgetId) ? state.selectedWidgetId : kept[kept.length - 1] ?? null;
      return { ...next, selectedWidgetId: nextPrimary, selectedWidgetIds: kept };
    });
  });
}
