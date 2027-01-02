// Changes to a report that touch more than the thing changed. The editor's store and the server's AI edits share them.
import { mapFormulaReferences, parseFormula } from "../query/formula/parser";
import { fieldsReferencingParameter } from "../query/parameters";
import { canReceiveControlFilter, isFilteringControl } from "../widgets/meta";
import { isDataWidget, isReportControl } from "./selectors";
import { newId } from "./ids";
import type { DataSource, DataWidget, Page, Report } from "./types";

export function removeFilterIds(holder: { filterIds?: string[] }, toRemove: ReadonlySet<string>): void {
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

export function pruneSingletonGroups(page: Page): void {
  const counts = new Map<string, number>();
  for (const w of page.widgets) {
    if (w.groupId) counts.set(w.groupId, (counts.get(w.groupId) ?? 0) + 1);
  }
  for (const w of page.widgets) {
    if (w.groupId && (counts.get(w.groupId) ?? 0) < 2) delete w.groupId;
  }
}

export function tidyReportControl(w: DataWidget): void {
  if (w.hiddenPageIds?.length === 0) delete w.hiddenPageIds;
  if (w.pageLayouts && Object.keys(w.pageLayouts).length === 0) delete w.pageLayouts;
}

export function removeTargetWidgetIds(r: Report, toRemove: ReadonlySet<string>): void {
  if (toRemove.size === 0) return;
  for (const page of r.pages) {
    for (const w of page.widgets) {
      if (!isDataWidget(w) || w.targetWidgetIds === undefined) continue;
      const next = w.targetWidgetIds.filter((id) => !toRemove.has(id));
      if (next.length !== w.targetWidgetIds.length) w.targetWidgetIds = next;
    }
  }
}

export function isValidControlTarget(
  control: Pick<DataWidget, "id" | "dataSourceId">,
  target: Pick<DataWidget, "id" | "dataSourceId" | "type"> | undefined,
): boolean {
  return target !== undefined && target.id !== control.id && target.dataSourceId === control.dataSourceId && canReceiveControlFilter(target.type);
}

export function pruneInvalidControlTargets(r: Report): void {
  const byId = new Map<string, DataWidget>();
  for (const page of r.pages) {
    for (const w of page.widgets) if (isDataWidget(w)) byId.set(w.id, w);
  }
  for (const page of r.pages) {
    for (const w of page.widgets) {
      if (!isDataWidget(w) || w.targetWidgetIds === undefined) continue;
      if (!isFilteringControl(w.type)) {
        delete w.targetWidgetIds;
        continue;
      }
      const next = w.targetWidgetIds.filter((id) => isValidControlTarget(w, byId.get(id)));
      if (next.length !== w.targetWidgetIds.length) w.targetWidgetIds = next;
    }
  }
}

export function removeDataSource(r: Report, id: string): void {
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
}

export function removePage(r: Report, pageId: string): void {
  if (r.pages.length <= 1) return;
  const removed = r.pages.find((p) => p.id === pageId);
  if (!removed) return;
  // Report controls belong to the whole report: deleting the page they are stored on keeps them on every other page.
  const keptControls = removed.widgets.filter(isReportControl);
  const removedWidgetIds = new Set(removed.widgets.filter((w) => !isReportControl(w)).map((w) => w.id));
  r.pages = r.pages.filter((p) => p.id !== pageId);
  const first = r.pages[0]!;
  if (keptControls.length > 0) {
    first.widgets.push(...keptControls);
  }
  removeTargetWidgetIds(r, removedWidgetIds);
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
}

export function removeWidgets(r: Report, widgetIds: readonly string[]): void {
  const targetIds = new Set(widgetIds);
  if (targetIds.size === 0) return;
  for (const page of r.pages) {
    const before = page.widgets.length;
    page.widgets = page.widgets.filter((w) => !targetIds.has(w.id));
    if (page.widgets.length !== before) pruneSingletonGroups(page);
  }
  removeTargetWidgetIds(r, targetIds);
}

export function removeParameter(r: Report, dsId: string, parameterId: string): void {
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
}

/** A formula with the parameters it names called by their new ids. */
export function withParameterIds(formula: string, renamed: ReadonlyMap<string, string>): string {
  try {
    return mapFormulaReferences(formula, parseFormula(formula), (field) => field.name, ({ name }) => renamed.get(name) ?? name);
  } catch {
    return formula;
  }
}

export function removeSavedFilter(r: Report, id: string): void {
  if (r.filters) {
    const next = r.filters.filter((f) => f.id !== id);
    if (next.length !== r.filters.length) {
      if (next.length === 0) delete r.filters;
      else r.filters = next;
    }
  }
  detachFiltersEverywhere(r, new Set([id]));
}

export function removeNamedPeriod(r: Report, id: string): void {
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
}

/** Parameter ids are unique in a report and formulas name them, so a source joining it may need new ones. */
export function withFreeParameters(ds: DataSource, report: Pick<Report, "dataSources">): DataSource {
  const taken = new Set(report.dataSources.flatMap((other) => (other.parameters ?? []).map((p) => p.id)));
  const renamed = new Map((ds.parameters ?? []).filter((p) => taken.has(p.id)).map((p) => [p.id, newId("param")]));
  if (renamed.size === 0) return ds;
  return {
    ...ds,
    parameters: ds.parameters!.map((p) => ({ ...p, id: renamed.get(p.id) ?? p.id })),
    fields: ds.fields.map((f) => (f.formula === undefined ? f : { ...f, formula: withParameterIds(f.formula, renamed) })),
  };
}
