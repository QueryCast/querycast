/**
 * Three-way merge of reports: what changed from `base` to `remote` is brought into `local`. It takes an AI tool's or
 * another editor's save into an open report, applies a proposed change, and undoes one (from after it to before it).
 */
import { MAX_NAMED_PERIODS } from "../query/namedPeriods";
import { fieldsReferencingParameter } from "../query/parameters";
import { findFreeSpot, overlaps } from "../widgets/placement";
import { isFilteringControl } from "../widgets/meta";
import { isValidControlTarget, removeNamedPeriod, tidyReportControl } from "./changes";
import { sameValue } from "./history";
import { canvasWidgets, isDataWidget } from "./selectors";
import type { DataSource, DataWidget, Page, Report, Widget } from "./types";

/** Something both sides changed differently, or one changed and the other removed. */
export type MergeConflict = { kind: "widget" | "page" | "source" | "setting"; id: string };

export type MergeResult = { report: Report; conflicts: MergeConflict[] };

export type Prefer = "local" | "remote";

type WithId = { id: string };
type Placed = { pageId: string; widget: Widget };
type Clash = (conflict: MergeConflict) => void;

const byId = <T extends WithId>(items: readonly T[] | undefined): Map<string, T> => new Map((items ?? []).map((item) => [item.id, item]));

export function mergeReports(base: Report, local: Report, remote: Report, prefer: Prefer = "local"): MergeResult {
  if (sameValue(base, remote)) return { report: local, conflicts: [] };
  if (sameValue(base, local)) return { report: remote, conflicts: [] };
  const conflicts: MergeConflict[] = [];
  const clash: Clash = (conflict) => {
    if (!conflicts.some((c) => c.kind === conflict.kind && c.id === conflict.id)) conflicts.push(conflict);
  };

  /** The side that changed, or the preferred one when both did. */
  function pick<T>(b: T, l: T, r: T, conflict: MergeConflict | null): T {
    if (sameValue(l, r) || sameValue(b, r)) return l;
    if (sameValue(b, l)) return r;
    if (conflict) clash(conflict);
    return prefer === "local" ? l : r;
  }

  function pickKeys<T extends object>(b: T, l: T, r: T, skip: readonly string[], conflictOf: (key: string) => MergeConflict | null): T {
    const out: Record<string, unknown> = {};
    const [bb, ll, rr] = [b, l, r] as Record<string, unknown>[];
    for (const key of new Set([...Object.keys(ll!), ...Object.keys(rr!)])) {
      if (skip.includes(key)) continue;
      const value = pick(bb![key], ll![key], rr![key], conflictOf(key));
      if (value !== undefined) out[key] = value;
    }
    return out as T;
  }

  function mergeList<T extends WithId>(
    b: readonly T[] | undefined,
    l: readonly T[] | undefined,
    r: readonly T[] | undefined,
    conflictOf: (id: string) => MergeConflict,
    both: (b: T, l: T, r: T) => T = (bb, ll, rr) => pick(bb, ll, rr, conflictOf(ll.id)),
    orderClash?: () => void,
  ): T[] {
    const [bases, locals, remotes] = [byId(b), byId(l), byId(r)];
    const out: T[] = [];
    for (const id of mergeOrder([...bases.keys()], [...locals.keys()], [...remotes.keys()], prefer, orderClash)) {
      const [bb, ll, rr] = [bases.get(id), locals.get(id), remotes.get(id)];
      const merged = bb && ll && rr ? both(bb, ll, rr) : pick(bb, ll, rr, conflictOf(id));
      if (merged) out.push(merged);
    }
    return out;
  }

  const setting = (id: string): MergeConflict => ({ kind: "setting", id });
  const lists = ["pages", "dataSources", "filters", "filterIds", "namedPeriods", "calendar", "layout"];
  const report = pickKeys(base, local, remote, lists, setting);

  report.dataSources = mergeList(base.dataSources, local.dataSources, remote.dataSources, (id) => ({ kind: "source", id }), (b, l, r) => {
    const conflict: MergeConflict = { kind: "source", id: l.id };
    // Refreshed data is not an edit: the newer data wins without asking.
    const newer = (r.snapshot?.createdAt ?? "") > (l.snapshot?.createdAt ?? "") ? r : l;
    const merged: DataSource = {
      ...pickKeys(b, l, r, ["fields", "parameters", "snapshot", "rowCount"], () => conflict),
      fields: mergeList(b.fields, l.fields, r.fields, () => conflict),
    };
    const parameters = mergeList(b.parameters, l.parameters, r.parameters, () => conflict);
    if (parameters.length > 0) merged.parameters = parameters;
    if (newer.snapshot) merged.snapshot = newer.snapshot;
    if (newer.rowCount !== undefined) merged.rowCount = newer.rowCount;
    return merged;
  });

  const filters = mergeList(base.filters, local.filters, remote.filters, () => setting("filters"));
  const namedPeriods = mergeList(base.namedPeriods, local.namedPeriods, remote.namedPeriods, () => setting("namedPeriods"));
  for (const key of ["calendar", "layout"] as const) {
    const merged = pickKeys(base[key] ?? {}, local[key] ?? {}, remote[key] ?? {}, [], () => setting(key));
    if (Object.keys(merged).length > 0) Object.assign(report, { [key]: merged });
  }
  const filterIds = mergeSet(base.filterIds, local.filterIds, remote.filterIds);
  if (filterIds.length > 0) report.filterIds = filterIds;

  const pages = mergeList(base.pages, local.pages, remote.pages, (id) => ({ kind: "page", id }), (b, l, r) => {
    const page = { ...pickKeys(b, l, r, ["widgets", "filterIds"], () => ({ kind: "page", id: l.id })), widgets: [] };
    const ids = mergeSet(b.filterIds, l.filterIds, r.filterIds);
    return ids.length > 0 ? { ...page, filterIds: ids } : page;
  }, () => clash(setting("pageOrder"))).map((page): Page => ({ ...page, widgets: [] }));

  // Widgets are matched across the whole report, so one moved to another page is the same widget there.
  const [baseWidgets, localWidgets, remoteWidgets] = [placedWidgets(base), placedWidgets(local), placedWidgets(remote)];
  const pageById = byId(pages);
  // A page kept although one side removed it keeps its widgets too.
  for (const side of [local, remote]) {
    const sidePages = byId(side.pages);
    const widgets = side === local ? localWidgets : remoteWidgets;
    for (const [id, placed] of baseWidgets) {
      if (pageById.has(placed.pageId) && !sidePages.has(placed.pageId) && !widgets.has(id)) widgets.set(id, placed);
    }
  }
  const arrived = new Set<string>();
  for (const id of mergeOrder([...baseWidgets.keys()], [...localWidgets.keys()], [...remoteWidgets.keys()], prefer)) {
    const [b, l, r] = [baseWidgets.get(id), localWidgets.get(id), remoteWidgets.get(id)];
    const conflict: MergeConflict = { kind: "widget", id };
    let merged: Placed | undefined;
    if (b && l && r) {
      const { layout: bLayout, ...bRest } = b.widget;
      const { layout: lLayout, ...lRest } = l.widget;
      const { layout: rLayout, ...rRest } = r.widget;
      const place = pick({ pageId: b.pageId, layout: bLayout }, { pageId: l.pageId, layout: lLayout }, { pageId: r.pageId, layout: rLayout }, conflict);
      merged = { pageId: place.pageId, widget: { ...pick<object>(bRest, lRest, rRest, conflict), layout: place.layout } as Widget };
    } else {
      merged = pick(b, l, r, conflict);
    }
    if (!merged) continue;
    // Moved onto a page the preferred side removed: back to where it was.
    const page = pageById.get(merged.pageId) ?? pageById.get((prefer === "local" ? l : r)?.pageId ?? "");
    if (!page) continue;
    page.widgets.push(merged.widget);
    if (!l || l.pageId !== page.id || !sameValue(l.widget.layout, merged.widget.layout)) arrived.add(id);
  }
  if (pages.length === 0) pages.push(...local.pages);
  if (pages.every((page) => page.hidden)) delete pages[0]!.hidden;
  report.pages = pages.map((page) => ({ ...page, widgets: makeRoom(tidyGroups(page.widgets), arrived) }));

  keepWhatIsUsed(report, filters, namedPeriods, [local, remote, base]);
  if (report.filters) report.filters = distinctNames(report.filters, local.filters);
  if (report.namedPeriods) report.namedPeriods = distinctNames(report.namedPeriods, local.namedPeriods);
  report.dataSources = report.dataSources.map((ds) =>
    ds.parameters ? { ...ds, parameters: distinctNames(ds.parameters, local.dataSources.find((other) => other.id === ds.id)?.parameters) } : ds,
  );
  const over = (report.namedPeriods?.length ?? 0) - MAX_NAMED_PERIODS;
  const pageIds = new Set(pages.map((page) => page.id));
  const dataWidgetsById = new Map(report.pages.flatMap((page) => page.widgets.filter(isDataWidget).map((w) => [w.id, w] as const)));
  report.pages = report.pages.map((page) => ({
    ...page,
    widgets: page.widgets.map((widget) => withKnownTargets(onKnownPages(widget, pageIds), dataWidgetsById)),
  }));
  if (over <= 0) return { report, conflicts };
  // Both added some. What used one that doesn't fit keeps its dates.
  clash(setting("namedPeriods"));
  const fitting = structuredClone(report);
  const first = byId((prefer === "local" ? local : remote).namedPeriods);
  for (const { id } of report.namedPeriods!.filter((period) => !first.has(period.id)).slice(-over)) removeNamedPeriod(fitting, id);
  return { report: fitting, conflicts };
}

function placedWidgets(report: Report): Map<string, Placed> {
  return new Map(report.pages.flatMap((page) => page.widgets.map((widget) => [widget.id, { pageId: page.id, widget }] as const)));
}

/**
 * The order of the side that reordered, or the preferred one when both did, with what the other side added after the item
 * it followed there.
 */
function mergeOrder(base: readonly string[], local: readonly string[], remote: readonly string[], prefer: Prefer, onClash?: () => void): string[] {
  const shared = new Set(base.filter((id) => local.includes(id) && remote.includes(id)));
  const [b, l, r] = [base, local, remote].map((ids) => ids.filter((id) => shared.has(id)));
  const localMoved = !sameValue(b, l);
  const bothMoved = localMoved && !sameValue(b, r) && !sameValue(l, r);
  if (bothMoved) onClash?.();
  const [first, second] = (bothMoved ? prefer === "local" : localMoved) ? [local, remote] : [remote, local];
  const out = [...first];
  second.forEach((id, i) => {
    if (out.includes(id)) return;
    const before = second.slice(0, i).reverse().find((prior) => out.includes(prior));
    out.splice(before === undefined ? 0 : out.indexOf(before) + 1, 0, id);
  });
  return out;
}

function mergeSet(base: readonly string[] = [], local: readonly string[] = [], remote: readonly string[] = []): string[] {
  const kept = local.filter((id) => remote.includes(id) || !base.includes(id));
  return [...kept, ...remote.filter((id) => !local.includes(id) && !base.includes(id))];
}

/** Both sides may have given one the same name: the one that has it here keeps it. */
function distinctNames<T extends WithId & { name: string }>(items: readonly T[], here: readonly T[] = []): T[] {
  const key = (name: string) => name.trim().toLowerCase();
  const isHere = (item: T) => here.some((other) => other.id === item.id && other.name === item.name);
  const names = new Map<string, string>();
  const taken = new Set<string>();
  for (const { id, name: asked } of [...items.filter(isHere), ...items.filter((item) => !isHere(item))]) {
    let name = asked;
    for (let n = 2; taken.has(key(name)); n++) name = `${asked.trim()} (${n})`;
    taken.add(key(name));
    names.set(id, name);
  }
  return items.map((item) => (names.get(item.id) === item.name ? item : { ...item, name: names.get(item.id)! }));
}

/** One side may have removed a page where the other hid or moved a report control. */
function onKnownPages(widget: Widget, pages: ReadonlySet<string>): Widget {
  if (!isDataWidget(widget) || !(widget.hiddenPageIds || widget.pageLayouts)) return widget;
  const next = { ...widget };
  if (next.hiddenPageIds) next.hiddenPageIds = next.hiddenPageIds.filter((id) => pages.has(id));
  if (next.hiddenPageIds && next.hiddenPageIds.length >= pages.size) delete next.hiddenPageIds;
  if (next.pageLayouts) next.pageLayouts = Object.fromEntries(Object.entries(next.pageLayouts).filter(([id]) => pages.has(id)));
  tidyReportControl(next);
  return next;
}

/** One side may have removed or repointed a widget that the other side's control targeted. */
function withKnownTargets(widget: Widget, dataWidgetsById: ReadonlyMap<string, DataWidget>): Widget {
  if (!isDataWidget(widget) || widget.targetWidgetIds === undefined) return widget;
  if (!isFilteringControl(widget.type)) {
    const { targetWidgetIds: _drop, ...rest } = widget;
    return rest;
  }
  const kept = widget.targetWidgetIds.filter((id) => isValidControlTarget(widget, dataWidgetsById.get(id)));
  return kept.length === widget.targetWidgetIds.length ? widget : { ...widget, targetWidgetIds: kept };
}

function tidyGroups(widgets: Widget[]): Widget[] {
  const members = new Map<string, number>();
  for (const { groupId } of widgets) if (groupId) members.set(groupId, (members.get(groupId) ?? 0) + 1);
  return widgets.map((widget) => {
    if (!widget.groupId || members.get(widget.groupId)! > 1) return widget;
    const { groupId: _alone, ...rest } = widget;
    return rest as Widget;
  });
}

/** Two sides may each have used the same free spot: what arrived moves, and what was here stays. */
function makeRoom(widgets: Widget[], arrived: ReadonlySet<string>): Widget[] {
  const page = { id: "", name: "", widgets };
  const onCanvas = canvasWidgets(page).filter(isDataWidget);
  const taken = onCanvas.filter((widget) => !arrived.has(widget.id)).map((widget) => widget.layout);
  const moved = new Map<string, Widget["layout"]>();
  for (const { id, layout } of onCanvas) {
    if (!arrived.has(id)) continue;
    const spot = taken.some((other) => overlaps(layout, other)) ? findFreeSpot(taken, layout, { from: layout }) : layout;
    taken.push(spot);
    if (spot !== layout) moved.set(id, spot);
  }
  return moved.size === 0 ? widgets : widgets.map((widget) => (moved.has(widget.id) ? { ...widget, layout: moved.get(widget.id)! } : widget));
}

/** One side may have removed a source, calculated field, parameter, filter or period the other just started using. */
function keepWhatIsUsed(report: Report, filters: NonNullable<Report["filters"]>, periods: NonNullable<Report["namedPeriods"]>, from: readonly Report[]): void {
  const widgets = report.pages.flatMap((page) => page.widgets).filter(isDataWidget);
  const restore = <T extends WithId>(kept: T[], used: Iterable<string>, listOf: (report: Report) => readonly T[] | undefined) => {
    for (const id of used) {
      if (kept.some((item) => item.id === id)) continue;
      const found = from.map((side) => listOf(side)?.find((item) => item.id === id)).find((item) => item !== undefined);
      if (found) kept.push(found);
    }
  };
  const usedFilters = [report.filterIds, ...report.pages.map((page) => page.filterIds), ...widgets.map((widget) => widget.filterIds)].flatMap((ids) => ids ?? []);
  const usedPeriods = widgets.flatMap(({ dateRange, defaultDateRange, style }) => [
    ...(dateRange?.kind === "named" ? [dateRange.periodId] : []),
    ...(defaultDateRange?.kind === "named" ? [defaultDateRange.periodId] : []),
    ...(Array.isArray(style.periodAnnotations) ? style.periodAnnotations : []),
  ]);
  restore(filters, usedFilters, (side) => side.filters);
  restore(periods, usedPeriods, (side) => side.namedPeriods);
  report.dataSources = [...report.dataSources];
  restore(report.dataSources, new Set([...widgets, ...filters].map((user) => user.dataSourceId)), (side) => side.dataSources);
  report.dataSources = report.dataSources.map((ds) => {
    const users = JSON.stringify([...widgets, ...filters].filter((user) => user.dataSourceId === ds.id));
    const sides = from.flatMap((side) => side.dataSources.find((other) => other.id === ds.id) ?? []);
    const fields = [...ds.fields];
    const gone = new Map(sides.flatMap((side) => side.fields).filter((field) => field.formula !== undefined && !fields.some((kept) => kept.id === field.id)).map((field) => [field.id, field]));
    // A field brought back may read another that went with it.
    const uses = (id: string) => users.includes(JSON.stringify(id)) || fields.some((field) => field.formula?.includes(`[${id.replaceAll("]", "]]")}]`));
    for (let found; (found = [...gone.values()].find((field) => uses(field.id))); gone.delete(found.id)) fields.push(found);
    const parameters = [...(ds.parameters ?? [])];
    const missing = new Set(sides.flatMap((side) => side.parameters ?? []).map(({ id }) => id).filter((id) => !parameters.some((kept) => kept.id === id)));
    const used = [...missing].filter((id) => widgets.some((widget) => widget.dataSourceId === ds.id && widget.parameterId === id) || fieldsReferencingParameter(fields, id).length > 0);
    restore(parameters, used, (side) => side.dataSources.find((other) => other.id === ds.id)?.parameters);
    return { ...ds, fields, ...(parameters.length > 0 && { parameters }) };
  });
  if (filters.length > 0) report.filters = filters;
  if (periods.length > 0) report.namedPeriods = periods;
}
