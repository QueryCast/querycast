import { findDataWidget, isDataWidget } from "../document/selectors";
import type { ActiveFilter, CalendarSettings, DrillState, FilterClause, FilterState, MetricChoiceState, MetricRef, NamedDateRange, NamedPeriod, NumericRange, Parameter, ParameterState, RelativeDateRange, Report, ScalarValue, SortSpec, TableSortState, DataWidget, WidgetType } from "../document/types";
import { CHART_META, chartMeta, CONTROL_TYPES_LIST, isChartType } from "../widgets/meta";
import { tableViewKey } from "../widgets/charts/tablePager";
import { crossFilterKey, currentDimension, drillDepth, drillLevels, sameScalar } from "./effectiveSpec";
import { matchPreset, resolveCalendar, type DateRange } from "./calendar";
import { matchNamedPeriod } from "./namedPeriods";
import { defaultMetricKeys, hasOptionalMetrics, pruneMetricChoice, sameMetricKeys, toggleMetric } from "./optionalMetrics";
import { isParameterValueAllowed } from "./parameters";
import { hasBreakdown, isBaseColumn } from "./sql";
import { namedDateClause, relativeDateClause } from "./widgetDateRange";
import { queryWithoutLabels } from "./liveProtocol";

export function canCrossFilter(type: WidgetType): boolean {
  return isChartType(type) && CHART_META[type].crossFilterTarget !== null;
}

export function crossFilterEnabled(widget: Pick<DataWidget, "type" | "crossFilter">): boolean {
  return canCrossFilter(widget.type) && widget.crossFilter !== false;
}

export function nextSelection(current: ScalarValue[], value: ScalarValue, additive: boolean): ScalarValue[] {
  const has = current.some((v) => sameScalar(v, value));
  if (additive) return has ? current.filter((v) => !sameScalar(v, value)) : [...current, value];
  if (has && current.length === 1) return [];
  return [value];
}

export type ClickAction = "drill" | "filter" | "none";

export function canDrillDown(widget: DataWidget, path: ScalarValue[] | undefined): boolean {
  const levels = drillLevels(widget);
  return levels !== null && drillDepth(widget, path) < levels.length - 1;
}

export function clickAction(widget: DataWidget, path: ScalarValue[] | undefined, drillMode: boolean): ClickAction {
  if (drillMode && canDrillDown(widget, path)) return "drill";
  return crossFilterEnabled(widget) ? "filter" : "none";
}

/** The right-click menu ignores the Drill toggle: "Filter" always cross-filters, "drill" always descends. */
export function elementMenuActions(widget: DataWidget, path: ScalarValue[] | undefined): { filter: boolean; drill: boolean } {
  return { filter: crossFilterEnabled(widget), drill: canDrillDown(widget, path) };
}

export const CONTROL_TYPES: ReadonlySet<WidgetType> = new Set(CONTROL_TYPES_LIST);
export const isControlType = (type: WidgetType): boolean => CONTROL_TYPES.has(type);

function dateRangeDefault(report: Report, w: DataWidget) {
  const range = w.type === "daterange" ? w.defaultDateRange : undefined;
  const dimension = w.query.dimensions[0];
  const field = report.dataSources.find((d) => d.id === w.dataSourceId)?.fields.find((f) => f.id === dimension?.fieldId);
  return range && dimension && field?.type === "date" ? { range, dimension: { fieldId: dimension.fieldId } } : null;
}

export function nextTableSort(current: readonly SortSpec[], column: string, additive: boolean): SortSpec[] {
  const firstDir: SortSpec["dir"] = column.startsWith("m") ? "desc" : "asc";
  const secondDir: SortSpec["dir"] = firstDir === "desc" ? "asc" : "desc";

  if (!additive) {
    // A comparison column only reorders finished rows; the base order behind it, which calculations run in, stays.
    const kept = isBaseColumn(column) ? [] : current.filter((s) => isBaseColumn(s.column));
    const lead = current.filter((s) => !kept.includes(s));
    if (lead.length === 1 && lead[0]!.column === column) {
      return lead[0]!.dir === firstDir ? [{ column, dir: secondDir }, ...kept] : kept;
    }
    return [{ column, dir: firstDir }, ...kept];
  }

  const idx = current.findIndex((s) => s.column === column);
  if (idx === -1) return [...current, { column, dir: firstDir }];
  if (current[idx]!.dir === firstDir) {
    return current.map((s, i) => (i === idx ? { column, dir: secondDir } : s));
  }
  return current.filter((_, i) => i !== idx);
}

/** A named default whose period is missing yields no filter. */
export function filtersFromDefaults(report: Report, today?: string): FilterState {
  const calendar = resolveCalendar(report);
  const out: FilterState = {};
  for (const page of report.pages) {
    for (const w of page.widgets) {
      if (!isDataWidget(w) || !isControlType(w.type) || w.type === "parameter") continue;
      const def = dateRangeDefault(report, w);
      const clause = def
        ? def.range.kind === "named"
          ? namedDateClause(def.range, def.dimension, report.namedPeriods)
          : relativeDateClause(def.range, def.dimension, today, calendar)
        : w.defaultFilter;
      if (!clause) continue;
      out[w.id] = {
        dataSourceId: w.dataSourceId,
        sourceWidgetId: w.id,
        ...(w.targetWidgetIds !== undefined && { targetWidgetIds: [...w.targetWidgetIds] }),
        clause: structuredClone(clause),
      };
    }
  }
  return out;
}

/** A range that is exactly a preset counted from today is saved as that preset, so it moves with the calendar. */
export function relativeDefaultFor(range: DateRange, today: string, calendar?: Partial<CalendarSettings>): RelativeDateRange | null {
  const preset = matchPreset(range, today, calendar);
  if (!preset || preset === "all") return null;
  return { kind: "relative", preset };
}

export function dateRangeDefaultFor(
  range: DateRange,
  today: string,
  calendar?: Partial<CalendarSettings>,
  namedPeriods?: readonly NamedPeriod[],
): RelativeDateRange | NamedDateRange | null {
  const named = matchNamedPeriod(range, namedPeriods);
  if (named) return { kind: "named", periodId: named.id };
  return relativeDefaultFor(range, today, calendar);
}

export type Mode = "edit" | "view";

export type InteractionState = {
  mode: Mode;
  filters: FilterState;
  drill: DrillState;
  drillMode: ReadonlySet<string>;
  tableSort: TableSortState;
  /** Zero-based, with no entry for the first page. */
  tablePage: Readonly<Record<string, number>>;
  parameters: ParameterState;
  metricChoice: MetricChoiceState;
};

export type InteractionAction =
  | { kind: "setMode"; mode: Mode }
  | { kind: "setFilter"; key: string; filter: ActiveFilter }
  | { kind: "clearFilters"; keys: string[] }
  | { kind: "replaceFilters"; filters: FilterState }
  | { kind: "filterByElement"; widgetId: string; value: ScalarValue; additive: boolean }
  | { kind: "filterByBreakdown"; widgetId: string; breakdown: ScalarValue; category?: ScalarValue; range?: NumericRange }
  /** A click on a cell of a chart that filters by both dimensions (heatmap); clicking the same cell again clears it. */
  | { kind: "filterByCell"; widgetId: string; value: ScalarValue; second: ScalarValue }
  /** A click on a histogram bin that filters by a numeric range on d0; clicking the same bin again clears it. */
  | { kind: "filterByRange"; widgetId: string; range: NumericRange }
  | { kind: "toggleDrillMode"; widgetId: string }
  | { kind: "drillDown"; widgetId: string; value: ScalarValue }
  | { kind: "drillUp"; widgetId: string; toDepth?: number }
  | { kind: "resetDrill"; widgetId?: string }
  | { kind: "setTableSort"; widgetId: string; sort: SortSpec[] }
  | { kind: "clearTableSort"; widgetId?: string }
  | { kind: "setTablePage"; widgetId: string; page: number }
  | { kind: "clearTablePage"; widgetId?: string }
  | { kind: "setParameter"; parameterId: string; value: ScalarValue }
  | { kind: "resetParameters" }
  | { kind: "setMetricChoice"; widgetId: string; choice: string[] | undefined }
  | { kind: "toggleMetricChoice"; widgetId: string; key: string }
  | { kind: "resetMetricChoice"; widgetId?: string };

function withoutKey<T>(entries: Readonly<Record<string, T>>, key?: string): Record<string, T> {
  if (key === undefined) return Object.keys(entries).length ? {} : entries;
  if (!Object.hasOwn(entries, key)) return entries;
  const { [key]: _removed, ...rest } = entries;
  return rest;
}

function withFilters(state: InteractionState, filters: FilterState): InteractionState {
  return filters === state.filters ? state : { ...state, filters };
}

function setFilter(state: InteractionState, key: string, filter: ActiveFilter): InteractionState {
  return state.filters[key] === filter ? state : { ...state, filters: { ...state.filters, [key]: filter } };
}

function clearFilters(state: InteractionState, keys: string[]): InteractionState {
  if (!keys.some((key) => Object.hasOwn(state.filters, key))) return state;
  const filters = { ...state.filters };
  for (const key of keys) delete filters[key];
  return withFilters(state, filters);
}

function withTablePage(state: InteractionState, tablePage: InteractionState["tablePage"]): InteractionState {
  return tablePage === state.tablePage ? state : { ...state, tablePage };
}

function clearTablePage(state: InteractionState, widgetId?: string): InteractionState {
  return withTablePage(state, withoutKey(state.tablePage, widgetId));
}

function clearTableSort(state: InteractionState, widgetId?: string): InteractionState {
  const tableSort = withoutKey(state.tableSort, widgetId);
  return tableSort === state.tableSort ? state : { ...state, tableSort };
}

function clearMetricChoice(state: InteractionState, widgetId?: string): InteractionState {
  const metricChoice = withoutKey(state.metricChoice, widgetId);
  return metricChoice === state.metricChoice ? state : { ...state, metricChoice };
}

const hasHeaderSort = (type: WidgetType | undefined) => type === "table" || type === "pivot";

function updateMetricChoice(state: InteractionState, widget: DataWidget, nextChoice: string[] | undefined): InteractionState {
  const current = state.metricChoice[widget.id];
  const cleaned = nextChoice && hasOptionalMetrics(widget) ? pruneMetricChoice(widget, nextChoice) : undefined;
  const normalized = cleaned && !sameMetricKeys(cleaned, defaultMetricKeys(widget)) ? cleaned : undefined;
  if (normalized === undefined) {
    if (current === undefined) return state;
    const next = clearMetricChoice(state, widget.id);
    return hasHeaderSort(widget.type) ? clearTableSort(next, widget.id) : next;
  }
  if (current && sameMetricKeys(current, normalized)) return state;
  const next: InteractionState = { ...state, metricChoice: { ...state.metricChoice, [widget.id]: normalized } };
  return hasHeaderSort(widget.type) ? clearTableSort(next, widget.id) : next;
}

function resetDrill(state: InteractionState, widgetId?: string): InteractionState {
  const drill = withoutKey(state.drill, widgetId);
  let drillMode = state.drillMode;
  if (widgetId === undefined && drillMode.size) drillMode = new Set();
  else if (widgetId !== undefined && drillMode.has(widgetId)) {
    const next = new Set(drillMode);
    next.delete(widgetId);
    drillMode = next;
  }
  if (drill === state.drill && drillMode === state.drillMode) return state;
  const filters = widgetId !== undefined && drill !== state.drill ? withoutKey(state.filters, crossFilterKey(widgetId)) : state.filters;
  return { ...state, drill, drillMode, filters };
}

function applyAction(state: InteractionState, report: Report, action: InteractionAction): InteractionState {
  switch (action.kind) {
    case "setMode":
      if (state.mode === action.mode) return state;
      return action.mode === "view" ? { ...state, mode: "view" } : {
        ...state, mode: "edit", tableSort: withoutKey(state.tableSort), tablePage: withoutKey(state.tablePage),
      };
    case "setFilter":
      return setFilter(state, action.key, action.filter);
    case "clearFilters":
      return clearFilters(state, action.keys);
    case "replaceFilters": {
      const keys = Object.keys(action.filters);
      if (keys.length === Object.keys(state.filters).length && keys.every((key) => action.filters[key] === state.filters[key])) return state;
      return withFilters(state, action.filters);
    }
    case "filterByElement":
    case "filterByBreakdown":
    case "filterByCell":
    case "filterByRange": {
      const widget = findDataWidget(report, action.widgetId);
      if (!widget || !crossFilterEnabled(widget)) return state;
      const dimension = currentDimension(widget, state.drill[widget.id]);
      if (!dimension) return state;
      const key = crossFilterKey(widget.id);
      const source = { dataSourceId: widget.dataSourceId, sourceWidgetId: widget.id };
      if (action.kind === "filterByRange") {
        if (!isChartType(widget.type) || !chartMeta(widget.type).rangeFilter) return state;
        const clause: FilterClause = {
          kind: "range",
          dimension,
          from: action.range.from,
          to: action.range.to,
          ...(action.range.toExclusive && { toExclusive: true }),
        };
        const existing = state.filters[key]?.clause;
        const same =
          existing?.kind === "range" &&
          existing.dimension.fieldId === dimension.fieldId &&
          existing.from === clause.from &&
          existing.to === clause.to &&
          Boolean(existing.toExclusive) === Boolean(clause.toExclusive);
        return same ? withFilters(state, withoutKey(state.filters, key)) : setFilter(state, key, { ...source, clause });
      }
      if (action.kind === "filterByCell") {
        const second = widget.query.dimensions[1];
        if (!second || !isChartType(widget.type) || !chartMeta(widget.type).cellFilter) return state;
        const clauses: [FilterClause, FilterClause] = [
          { kind: "in", dimension, values: [action.value] },
          { kind: "in", dimension: second, values: [action.second] },
        ];
        const existing = state.filters[key]?.clauses;
        const same = existing?.length === 2 && existing.every((c, i) => c.kind === "in" && c.values.length === 1 && sameScalar(c.values[0]!, clauses[i]!.kind === "in" ? clauses[i]!.values[0]! : null));
        return same ? withFilters(state, withoutKey(state.filters, key)) : setFilter(state, key, { ...source, clauses });
      }
      if (action.kind === "filterByBreakdown") {
        const breakdown = widget.query.dimensions[1];
        // A heatmap's Y axis is filtered like a breakdown from the right-click menu ("Filter by Mon · am", "Filter by am").
        const twoDimensions = hasBreakdown(widget.type, widget.query) || (isChartType(widget.type) && chartMeta(widget.type).cellFilter === true);
        if (!breakdown || !twoDimensions) return state;
        const clause: FilterClause = { kind: "in", dimension: breakdown, values: [action.breakdown] };
        const primary: FilterClause | null = action.range
          ? {
              kind: "range",
              dimension,
              from: action.range.from,
              to: action.range.to,
              ...(action.range.toExclusive && { toExclusive: true }),
            }
          : action.category !== undefined
            ? { kind: "in", dimension, values: [action.category] }
            : null;
        return setFilter(state, key, {
          ...source,
          clauses: primary === null ? [clause] : [primary, clause],
        });
      }
      const existing = state.filters[key]?.clause;
      const current = existing?.kind === "in" && existing.dimension.fieldId === dimension.fieldId && existing.dimension.granularity === dimension.granularity ? existing.values : [];
      const values = nextSelection(current, action.value, action.additive);
      if (values.length === 0) return withFilters(state, withoutKey(state.filters, key));
      return setFilter(state, key, { ...source, clause: { kind: "in", dimension, values } });
    }
    case "toggleDrillMode": {
      const drillMode = new Set(state.drillMode);
      if (!drillMode.delete(action.widgetId)) drillMode.add(action.widgetId);
      return { ...state, drillMode };
    }
    case "drillDown":
      return {
        ...state,
        drill: { ...state.drill, [action.widgetId]: [...(state.drill[action.widgetId] ?? []), action.value] },
        filters: withoutKey(state.filters, crossFilterKey(action.widgetId)),
      };
    case "drillUp": {
      const path = state.drill[action.widgetId];
      if (!path?.length) return state;
      const next = path.slice(0, action.toDepth ?? path.length - 1);
      const filters = withoutKey(state.filters, crossFilterKey(action.widgetId));
      if (next.length === path.length) return withFilters(state, filters);
      return {
        ...state,
        drill: next.length ? { ...state.drill, [action.widgetId]: next } : withoutKey(state.drill, action.widgetId),
        filters,
      };
    }
    case "resetDrill":
      return resetDrill(state, action.widgetId);
    case "setTableSort": {
      const current = state.tableSort[action.widgetId];
      if (current?.length === action.sort.length &&
        current.every((sort, i) => sort.column === action.sort[i]?.column && sort.dir === action.sort[i]?.dir)) return state;
      return { ...state, tableSort: { ...state.tableSort, [action.widgetId]: action.sort } };
    }
    case "clearTableSort":
      return clearTableSort(state, action.widgetId);
    case "setTablePage":
      if (action.page <= 0) return clearTablePage(state, action.widgetId);
      if (Object.is(state.tablePage[action.widgetId], action.page)) return state;
      return withTablePage(state, { ...state.tablePage, [action.widgetId]: action.page });
    case "clearTablePage":
      return clearTablePage(state, action.widgetId);
    case "setParameter":
      if (Object.is(state.parameters[action.parameterId], action.value)) return state;
      return { ...state, parameters: { ...state.parameters, [action.parameterId]: action.value } };
    case "resetParameters":
      return Object.keys(state.parameters).length === 0 ? state : { ...state, parameters: {} };
    case "setMetricChoice": {
      const widget = findDataWidget(report, action.widgetId);
      if (!widget || !hasOptionalMetrics(widget)) return clearMetricChoice(state, action.widgetId);
      return updateMetricChoice(state, widget, action.choice);
    }
    case "toggleMetricChoice": {
      const widget = findDataWidget(report, action.widgetId);
      if (!widget || !hasOptionalMetrics(widget)) return state;
      return updateMetricChoice(state, widget, toggleMetric(widget, state.metricChoice[action.widgetId], action.key));
    }
    case "resetMetricChoice": {
      if (action.widgetId !== undefined) {
        const widget = findDataWidget(report, action.widgetId);
        const next = clearMetricChoice(state, action.widgetId);
        return next !== state && hasHeaderSort(widget?.type) ? clearTableSort(next, action.widgetId) : next;
      }
      const ids = Object.keys(state.metricChoice);
      if (ids.length === 0) return state;
      let next: InteractionState = { ...state, metricChoice: {} };
      for (const id of ids) {
        if (hasHeaderSort(findDataWidget(report, id)?.type)) next = clearTableSort(next, id);
      }
      return next;
    }
  }
}

function resetChangedTablePages(state: InteractionState, next: InteractionState, before: Report, after: Report): InteractionState {
  if (before === after && state.filters === next.filters && state.drill === next.drill && state.tableSort === next.tableSort && state.metricChoice === next.metricChoice) return next;

  let tablePage = next.tablePage;
  for (const id of Object.keys(tablePage)) {
    const oldWidget = findDataWidget(before, id);
    const newWidget = before === after ? oldWidget : findDataWidget(after, id);
    if (!oldWidget || !newWidget) continue;
    if (oldWidget.type !== "table" || newWidget.type !== "table" ||
      tableViewKey(oldWidget, state.filters, state.drill, state.tableSort, state.metricChoice, before.namedPeriods) !==
        tableViewKey(newWidget, next.filters, next.drill, next.tableSort, next.metricChoice, after.namedPeriods)) {
      tablePage = withoutKey(tablePage, id);
    }
  }
  return withTablePage(next, tablePage);
}

export function transitionInteraction(state: InteractionState, report: Report, action: InteractionAction): InteractionState {
  return resetChangedTablePages(state, applyAction(state, report, action), report, report);
}

export function initializeInteraction(state: InteractionState, report: Report): InteractionState {
  const next = applyAction(state, report, { kind: "replaceFilters", filters: filtersFromDefaults(report) });
  let cleared = clearMetricChoice(clearTablePage(clearTableSort(resetDrill(next))));
  if (Object.keys(cleared.parameters).length > 0) cleared = { ...cleared, parameters: {} };
  return cleared;
}

function widgetMap(report: Report): Map<string, DataWidget> {
  const map = new Map<string, DataWidget>();
  for (const p of report.pages) for (const w of p.widgets) if (isDataWidget(w)) map.set(w.id, w);
  return map;
}

function reconcileParameters(state: InteractionState, before: Report, after: Report): InteractionState {
  if (before.dataSources === after.dataSources || Object.keys(state.parameters).length === 0) return state;
  const byId = new Map<string, Parameter>();
  for (const ds of after.dataSources) {
    for (const p of ds.parameters ?? []) byId.set(p.id, p);
  }
  let changed = false;
  const nextParams: ParameterState = {};
  for (const [id, value] of Object.entries(state.parameters)) {
    const param = byId.get(id);
    if (param && isParameterValueAllowed(param, value)) {
      nextParams[id] = value;
    } else {
      changed = true;
    }
  }
  return changed ? { ...state, parameters: nextParams } : state;
}

function reconcileNamedPeriods(state: InteractionState, before: Report, after: Report): InteractionState {
  if (before.namedPeriods === after.namedPeriods) return state;
  const oldById = new Map((before.namedPeriods ?? []).map((p) => [p.id, p]));
  const newById = new Map((after.namedPeriods ?? []).map((p) => [p.id, p]));
  const changed = new Map<string, { old: NamedPeriod; next: NamedPeriod }>();
  for (const [id, nextPeriod] of newById) {
    const oldPeriod = oldById.get(id);
    if (oldPeriod && (oldPeriod.from !== nextPeriod.from || oldPeriod.to !== nextPeriod.to)) {
      changed.set(id, { old: oldPeriod, next: nextPeriod });
    }
  }
  if (changed.size === 0) return state;

  let nextFilters: FilterState | null = null;
  for (const page of after.pages) {
    for (const w of page.widgets) {
      if (!isDataWidget(w) || w.type !== "daterange" || w.defaultDateRange?.kind !== "named") continue;
      const diff = changed.get(w.defaultDateRange.periodId);
      if (!diff) continue;
      const active = (nextFilters ?? state.filters)[w.id];
      if (!active?.clause || active.clause.kind !== "range") continue;
      if (active.clause.from !== diff.old.from || active.clause.to !== diff.old.to) continue;
      nextFilters ??= { ...state.filters };
      nextFilters[w.id] = {
        ...active,
        clause: { ...active.clause, from: diff.next.from, to: diff.next.to },
      };
    }
  }
  return nextFilters ? withFilters(state, nextFilters) : state;
}

/** Names and number formats change only how a metric reads, so they keep the reader's sort and drill path. */
const metricsSig = (metrics: readonly MetricRef[] = []) =>
  JSON.stringify(metrics.map(({ label: _label, numberFormat: _numberFormat, currency: _currency, ...queried }) => queried));
const querySig = (w: DataWidget) => JSON.stringify([w.dataSourceId, { ...queryWithoutLabels(w.query), metrics: metricsSig(w.query.metrics) }, w.drill ?? null]);
const fieldSig = (w: DataWidget) => JSON.stringify([w.dataSourceId, queryWithoutLabels(w.query).dimensions[0] ?? null, w.drill ?? null]);
const controlSig = (w: DataWidget) => JSON.stringify([w.dataSourceId, w.query.dimensions[0] ?? null]);
const sameIdList = (a: readonly string[] | undefined, b: readonly string[] | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => v === b[i]));

function resetWidgetInteraction(state: InteractionState, widgetId: string): InteractionState {
  return clearTablePage(clearTableSort(resetDrill(state, widgetId), widgetId), widgetId);
}

export function reconcileInteraction(state: InteractionState, before: Report, after: Report): InteractionState {
  let next = reconcileNamedPeriods(reconcileParameters(state, before, after), before, after);
  if (before.pages === after.pages) {
    return before.namedPeriods === after.namedPeriods ? next : resetChangedTablePages(state, next, before, after);
  }
  const oldWidgets = widgetMap(before);
  const newWidgets = widgetMap(after);
  const drop: string[] = [];
  for (const id of oldWidgets.keys()) {
    if (newWidgets.has(id)) continue;
    drop.push(id, crossFilterKey(id));
    next = clearMetricChoice(resetWidgetInteraction(next, id), id);
  }
  for (const [id, widget] of newWidgets) {
    const old = oldWidgets.get(id);
    if (!old || old === widget) continue;
    if (isControlType(widget.type)) {
      if (widget.type !== "parameter") {
        if (controlSig(widget) !== controlSig(old)) {
          drop.push(id);
        } else {
          const active = next.filters[id];
          if (active && !sameIdList(active.targetWidgetIds, widget.targetWidgetIds)) {
            const { targetWidgetIds: _prev, ...rest } = active;
            const updated = (widget.targetWidgetIds !== undefined
              ? { ...rest, targetWidgetIds: [...widget.targetWidgetIds] }
              : rest) as ActiveFilter;
            next = setFilter(next, id, updated);
          }
        }
      }
      next = clearMetricChoice(next, id);
      continue;
    }
    if (querySig(widget) !== querySig(old)) next = resetWidgetInteraction(next, id);
    if (Object.hasOwn(next.metricChoice, id)) {
      if (metricsSig(widget.optionalMetrics) !== metricsSig(old.optionalMetrics)) next = clearTableSort(next, id);
      if (widget.dataSourceId !== old.dataSourceId || !hasOptionalMetrics(widget)) {
        next = clearMetricChoice(next, id);
      } else if (
        widget.type !== old.type ||
        widget.query.metrics !== old.query.metrics ||
        widget.optionalMetrics !== old.optionalMetrics
      ) {
        const pruned = pruneMetricChoice(widget, next.metricChoice[id]);
        if (!pruned) next = clearMetricChoice(next, id);
        else if (pruned !== next.metricChoice[id]) {
          next = { ...next, metricChoice: { ...next.metricChoice, [id]: pruned } };
        }
      }
    }
    const key = crossFilterKey(id);
    const breakdownChanged = JSON.stringify(queryWithoutLabels(widget.query).dimensions[1]) !== JSON.stringify(queryWithoutLabels(old.query).dimensions[1]);
    const binsChanged =
      widget.type === "histogram" &&
      (widget.style.histogramBinCount !== old.style.histogramBinCount || widget.style.histogramBinWidth !== old.style.histogramBinWidth);
    const rangeKindChanged =
      (isChartType(widget.type) && Boolean(chartMeta(widget.type).rangeFilter)) !==
      (isChartType(old.type) && Boolean(chartMeta(old.type).rangeFilter));
    if (fieldSig(widget) !== fieldSig(old) || binsChanged || rangeKindChanged || (next.filters[key]?.clauses && breakdownChanged)) drop.push(key);
  }
  return resetChangedTablePages(state, clearFilters(next, drop), before, after);
}
