/**
 * The changes an AI tool can ask for, applied to a report in one go. Widgets, pages and settings use the document's own
 * shape and partial updates are JSON merge patches, so what a tool reads is what it can write.
 */
import { compileFormula, FormulaError, isAggregatedField, isCalculatedField } from "../query/formula";
import { filtersFromOtherWidgets } from "../query/effectiveSpec";
import { filtersFromDefaults, isControlType } from "../query/interaction";
import { parameterBindings } from "../query/parameters";
import { takenUrlNames, uniqueUrlName } from "../query/urlNames";
import { uniqueSlug } from "../data/infer";
import { dimensionFor, metricFor } from "../widgets/defaults";
import { flowWidgets } from "../widgets/flow";
import { allowedAggregations, CHART_META, chartMeta, GRID_COLS, isChartType, minSizeFor } from "../widgets/meta";
import { overlaps } from "../widgets/placement";
import { specIssue } from "../widgets/spec";
import { removeDataSource, removeNamedPeriod, removePage, removeParameter, removeSavedFilter, removeTargetWidgetIds, removeWidgets } from "./changes";
import { DEFAULT_LINE, DEFAULT_SHAPE } from "./decorations";
import { calculatedFieldFits, semanticOf } from "./fieldSemantics";
import { sameValue } from "./history";
import { newId } from "./ids";
import { blocksFromMarkdown } from "./markdown";
import { canvasWidgets, findWidget, isDataWidget, pageOfWidget } from "./selectors";
import { parseReport, serializeReport } from "./serialize";
import { themeById, themes } from "./themes";
import type { DataSource, DataWidget, Field, MetricRef, NamedPeriod, Page, Parameter, Report, SavedFilter, SortSpec, Widget, WidgetLayout } from "./types";

type Json = Record<string, unknown>;

export type ReportEdit =
  | { op: "add_page"; page: Json; after?: string }
  | { op: "update_page"; pageId: string; patch?: Json; after?: string }
  | { op: "remove_page"; pageId: string }
  | { op: "add_widget"; pageId: string; widget: Json }
  | { op: "update_widget"; widgetId: string; patch: Json; pageId?: string }
  | { op: "remove_widget"; widgetId: string }
  | { op: "update_report"; patch: Json }
  | { op: "set_filter"; filter: Json }
  | { op: "remove_filter"; filterId: string }
  | { op: "set_named_period"; period: Json }
  | { op: "remove_named_period"; periodId: string }
  | { op: "add_source"; savedSourceId: string; id?: string; name?: string }
  | { op: "rename_source"; sourceId: string; name: string }
  | { op: "remove_source"; sourceId: string }
  | { op: "update_field"; sourceId: string; fieldId: string; patch: Json }
  | { op: "set_calculated_field"; sourceId: string; fieldId?: string; name: string; formula: string; patch?: Json }
  | { op: "remove_calculated_field"; sourceId: string; fieldId: string }
  | { op: "set_parameter"; sourceId: string; parameter: Json }
  | { op: "remove_parameter"; sourceId: string; parameterId: string };

export const EDIT_OPS = [
  "add_page", "update_page", "remove_page", "add_widget", "update_widget", "remove_widget", "update_report", "set_filter", "remove_filter",
  "set_named_period", "remove_named_period", "add_source", "rename_source", "remove_source", "update_field", "set_calculated_field",
  "remove_calculated_field", "set_parameter", "remove_parameter",
] as const satisfies readonly ReportEdit["op"][];

/** Worded for the tool that asked: it says what to change. */
export class ReportEditError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(problems.join("\n"));
    this.name = "ReportEditError";
  }
}

const refuse = (problem: string): never => {
  throw new ReportEditError([problem]);
};

export type EditContext = {
  /** The source an `add_source` names, as this report should hold it. */
  sourceFor?: (edit: Extract<ReportEdit, { op: "add_source" }>, index: number) => DataSource | undefined;
};

export type EditResult = {
  report: Report;
  /** Widgets that are new, or whose results may differ from before. */
  changedWidgetIds: string[];
};

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (values: readonly string[], max = 40) => values.slice(0, max).join(", ") + (values.length > max ? ` and ${values.length - max} more` : "");

function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch;
  // Another kind has other settings: a relative date range keeps none of a fixed one's.
  const sameKind = isObject(target) && (patch.kind === undefined || patch.kind === target.kind);
  const out: Json = sameKind ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

export function applyReportEdits(before: Report, edits: readonly ReportEdit[], context: EditContext = {}): EditResult {
  const report = structuredClone(before);
  const unplaced = new Map<string, Partial<WidgetLayout>>();
  const added = new Set<string>();
  edits.forEach((edit, index) => {
    try {
      applyEdit(report, edit, index, { context, unplaced, added });
    } catch (error) {
      if (!(error instanceof ReportEditError)) throw error;
      throw new ReportEditError(error.problems.map((problem) => `changes[${index}] (${edit.op}): ${problem}`));
    }
  });
  for (const page of report.pages) {
    for (const widget of page.widgets) if (added.has(widget.id) && isDataWidget(widget)) complete(report, widget);
  }
  // Checked before layout too: placing widgets reads their queries.
  const asked = validated(report);
  for (const page of asked.pages) flowWidgets(asked, page, unplaced);
  const changed = changedWidgets(before, asked);
  const problems = [...sourceProblems(before, asked), ...widgetProblems(before, asked, changed), ...layoutProblems(before, asked), ...outsideAddresses(before, asked)];
  if (problems.length > 0) throw new ReportEditError(problems);
  return { report: asked, changedWidgetIds: changed.map((widget) => widget.id) };
}

type Work = { context: EditContext; unplaced: Map<string, Partial<WidgetLayout>>; added: Set<string> };

function applyEdit(report: Report, edit: ReportEdit, index: number, work: Work): void {
  const page = (id: unknown): Page => report.pages.find((p) => p.id === id) ?? refuse(`there is no page "${String(id)}". Pages: ${list(report.pages.map((p) => `${p.id} (${p.name})`))}`);
  const source = (id: unknown): DataSource =>
    report.dataSources.find((ds) => ds.id === id) ?? refuse(`there is no data source "${String(id)}". Data sources: ${list(report.dataSources.map((ds) => `${ds.id} (${ds.name})`)) || "none yet, add one with add_source"}`);
  const widget = (id: unknown): Widget => findWidget(report, String(id)) ?? refuse(`there is no widget "${String(id)}" in this report`);

  switch (edit.op) {
    case "add_page": {
      const { widgets, ...rest } = object(edit.page, "page");
      const id = ownId(rest.id, "page", (taken) => report.pages.some((p) => p.id === taken));
      const next = { name: `Page ${report.pages.length + 1}`, ...rest, id, widgets: [] } as Page;
      insertAfter(report.pages, next, edit.after, page);
      if (widgets !== undefined && !Array.isArray(widgets)) refuse("page.widgets must be a list");
      for (const raw of (widgets as unknown[] | undefined) ?? []) addWidget(report, next, raw, work);
      return;
    }
    case "update_page": {
      const target = page(edit.pageId);
      const { id: _id, widgets, ...patch } = object(edit.patch ?? {}, "patch");
      if (widgets !== undefined) refuse("change widgets with add_widget, update_widget and remove_widget");
      const next = mergePatch(target, patch) as Page;
      report.pages[report.pages.indexOf(target)] = next;
      if (edit.after !== undefined) {
        report.pages.splice(report.pages.indexOf(next), 1);
        insertAfter(report.pages, next, edit.after, page);
      }
      if (report.pages.every((p) => p.hidden)) refuse("at least one page must stay visible");
      return;
    }
    case "remove_page":
      page(edit.pageId);
      if (report.pages.length === 1) refuse("a report keeps at least one page. Add the new page before removing this one");
      return removePage(report, edit.pageId);
    case "add_widget":
      return addWidget(report, page(edit.pageId), edit.widget, work);
    case "update_widget": {
      const target = widget(edit.widgetId);
      const { markdown, ...patch } = object(edit.patch, "patch");
      for (const key of ["id", "kind", "locked"]) if (patch[key] !== undefined) refuse(`"${key}" can't be changed`);
      if (target.locked && (patch.layout !== undefined || edit.pageId !== undefined)) refuse(`"${target.id}" is locked, so it stays where it is. Ask the person to unlock it`);
      const home = pageOfWidget(report, target.id)!;
      const next = mergePatch(target, patch) as Widget;
      if (markdown !== undefined) setMarkdown(next, markdown);
      if (isDataWidget(next)) {
        completeMetrics(report, next);
        const asksForLegend = isObject(patch.style) && "showLegend" in patch.style;
        if (patch.comparison && !asksForLegend && needsLegend(next)) next.style = { ...next.style, showLegend: true };
        if (isDataWidget(target) && next.dataSourceId !== target.dataSourceId) {
          if (patch.targetWidgetIds === undefined) delete next.targetWidgetIds;
          removeTargetWidgetIds(report, new Set([next.id]));
        }
      }
      home.widgets[home.widgets.indexOf(target)] = next;
      if (edit.pageId !== undefined && edit.pageId !== home.id) {
        const to = page(edit.pageId);
        home.widgets = home.widgets.filter((w) => w.id !== next.id);
        delete next.groupId;
        to.widgets.push(next);
        if (patch.layout === undefined) work.unplaced.set(next.id, { w: next.layout.w, h: next.layout.h });
      }
      return;
    }
    case "remove_widget":
      if (widget(edit.widgetId).locked) refuse(`"${edit.widgetId}" is locked. Ask the person to unlock it`);
      return removeWidgets(report, [edit.widgetId]);
    case "update_report": {
      const { theme, ...patch } = object(edit.patch, "patch");
      const allowed = ["name", "layout", "calendar", "filterIds"];
      const other = Object.keys(patch).filter((key) => !allowed.includes(key));
      if (other.length > 0) refuse(`patch can hold ${list([...allowed, "theme"])}, not ${list(other)}. Pages, widgets, sources, filters and named periods have changes of their own`);
      Object.assign(report, mergePatch({ layout: report.layout, calendar: report.calendar }, patch));
      for (const key of ["layout", "calendar", "filterIds"] as const) if (patch[key] === null) delete report[key];
      if (theme !== undefined) report.theme = themeFrom(report, theme);
      return;
    }
    case "set_filter": {
      const filter = object(edit.filter, "filter");
      const existing = report.filters?.findIndex((f) => f.id === filter.id) ?? -1;
      if (existing >= 0) report.filters![existing] = mergePatch(report.filters![existing], filter) as SavedFilter;
      else (report.filters ??= []).push({ mode: "include", match: "all", ...filter, id: ownId(filter.id, "filter", () => false) } as SavedFilter);
      return;
    }
    case "remove_filter":
      if (!report.filters?.some((f) => f.id === edit.filterId)) refuse(`there is no filter "${edit.filterId}"`);
      return removeSavedFilter(report, edit.filterId);
    case "set_named_period": {
      const period = object(edit.period, "period");
      const existing = report.namedPeriods?.findIndex((p) => p.id === period.id) ?? -1;
      if (existing >= 0) report.namedPeriods![existing] = mergePatch(report.namedPeriods![existing], period) as NamedPeriod;
      else (report.namedPeriods ??= []).push({ ...period, id: ownId(period.id, "period", () => false) } as NamedPeriod);
      return;
    }
    case "remove_named_period":
      if (!report.namedPeriods?.some((p) => p.id === edit.periodId)) refuse(`there is no named period "${edit.periodId}"`);
      return removeNamedPeriod(report, edit.periodId);
    case "add_source": {
      const added = work.context.sourceFor?.(edit, index) ?? refuse("that data source isn't available");
      if (report.dataSources.some((ds) => ds.id === added.id)) refuse(`the report already has "${added.name}", as data source "${added.id}"`);
      report.dataSources.push(edit.name === undefined ? added : { ...added, name: edit.name });
      return;
    }
    case "rename_source":
      source(edit.sourceId).name = text(edit.name, "name");
      return;
    case "remove_source":
      source(edit.sourceId);
      return removeDataSource(report, edit.sourceId);
    case "update_field": {
      const ds = source(edit.sourceId);
      const field = fieldOf(ds, edit.fieldId);
      ds.fields[ds.fields.indexOf(field)] = patchedField(ds, field, object(edit.patch, "patch"));
      return;
    }
    case "set_calculated_field":
      return setCalculatedField(source(edit.sourceId), edit);
    case "remove_calculated_field": {
      const ds = source(edit.sourceId);
      const field = fieldOf(ds, edit.fieldId);
      if (!isCalculatedField(field)) refuse(`"${field.name}" is a column of the data, not a calculated field`);
      ds.fields = ds.fields.filter((f) => f !== field);
      return;
    }
    case "set_parameter": {
      const ds = source(edit.sourceId);
      const parameter = object(edit.parameter, "parameter");
      const existing = ds.parameters?.findIndex((p) => p.id === parameter.id) ?? -1;
      if (existing >= 0) ds.parameters![existing] = mergePatch(ds.parameters![existing], parameter) as Parameter;
      else (ds.parameters ??= []).push({ ...parameter, id: ownId(parameter.id, "param", (id) => report.dataSources.some((d) => d.parameters?.some((p) => p.id === id))) } as Parameter);
      return;
    }
    case "remove_parameter": {
      const ds = source(edit.sourceId);
      if (!ds.parameters?.some((p) => p.id === edit.parameterId)) refuse(`there is no parameter "${edit.parameterId}"`);
      removeParameter(report, ds.id, edit.parameterId);
      if (ds.parameters?.some((p) => p.id === edit.parameterId)) refuse("a calculated field still uses this parameter");
      return;
    }
    default:
      refuse(`unknown change. Use one of ${EDIT_OPS.join(", ")}`);
  }
}

function object(value: unknown, name: string): Json {
  return isObject(value) ? value : refuse(`"${name}" must be an object`);
}

function text(value: unknown, name: string): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : refuse(`"${name}" must not be empty`);
}

function ownId(asked: unknown, prefix: string, taken: (id: string) => boolean): string {
  if (asked === undefined) return newId(prefix);
  if (typeof asked !== "string" || !ID.test(asked)) return refuse(`"${String(asked)}" can't be an id. Use letters, digits, _ and -, or leave it out`);
  return taken(asked) ? refuse(`the id "${asked}" is already used`) : asked;
}

function insertAfter(pages: Page[], next: Page, after: string | undefined, find: (id: unknown) => Page): void {
  if (after === undefined) pages.push(next);
  else if (after === "") pages.unshift(next);
  else pages.splice(pages.indexOf(find(after)) + 1, 0, next);
}

function setMarkdown(widget: Widget, markdown: unknown): void {
  if (isDataWidget(widget) || widget.kind !== "text") return refuse('"markdown" is only for text widgets');
  if (typeof markdown !== "string") return refuse('"markdown" must be text');
  widget.text = { ...widget.text, blocks: blocksFromMarkdown(markdown) };
}

function addWidget(report: Report, page: Page, value: unknown, { unplaced, added }: Work): void {
  const { layout, markdown, ...raw } = object(value, "widget");
  const id = ownId(raw.id, "widget", (taken) => findWidget(report, taken) !== undefined);
  const spot = (layout === undefined ? {} : object(layout, "layout")) as Partial<WidgetLayout>;
  const isDecoration = markdown !== undefined || raw.kind !== undefined || raw.type === "text";
  let widget: Widget;
  if (isDecoration) {
    const { type: _type, ...rest } = raw;
    const kind = rest.kind ?? "text";
    if (kind !== "text" && kind !== "shape" && kind !== "line") return refuse(`a "${String(kind)}" can't be added here. Use text, shape or line`);
    widget = { ...rest, id, kind, layout: { x: 0, y: 0, w: 1, h: 1 } } as Widget;
    if (!isDataWidget(widget)) {
      if (kind === "shape") widget.shape = { ...DEFAULT_SHAPE, ...widget.shape };
      if (kind === "line") widget.line = { ...DEFAULT_LINE, ...widget.line };
      if (kind === "text" && markdown === undefined && !widget.text) return refuse('a text widget needs "markdown"');
    }
    if (markdown !== undefined) setMarkdown(widget, markdown);
  } else {
    if (typeof raw.type !== "string" || !(isChartType(raw.type) || isControlType(raw.type as DataWidget["type"]))) {
      return refuse(`"${String(raw.type)}" is not a widget type`);
    }
    const only = report.dataSources.length === 1 ? report.dataSources[0]!.id : undefined;
    const query = { dimensions: [], metrics: [], filters: [], ...(raw.query === undefined ? {} : object(raw.query, "query")) };
    widget = { dataSourceId: only, style: {}, ...raw, query, id, layout: { x: 0, y: 0, w: 1, h: 1 } } as unknown as DataWidget;
  }
  if (spot.x !== undefined && spot.y !== undefined && spot.w !== undefined && spot.h !== undefined) widget.layout = spot as WidgetLayout;
  else unplaced.set(id, { ...(spot.w !== undefined && { w: spot.w }), ...(spot.h !== undefined && { h: spot.h }) });
  added.add(id);
  page.widgets.push(widget);
}

const sourceOf = (report: Report, widget: Pick<DataWidget, "dataSourceId">) => report.dataSources.find((ds) => ds.id === widget.dataSourceId);

function completeMetrics(report: Report, widget: DataWidget): void {
  const fields = sourceOf(report, widget)?.fields ?? [];
  const withAgg = (metric: MetricRef): MetricRef => {
    if (!isObject(metric) || metric.agg !== undefined) return metric;
    if (metric.fieldId === "*") return { ...metric, agg: "count" };
    const field = fields.find((f) => f.id === metric.fieldId);
    return field ? { ...metric, ...metricFor(field, fields) } : metric;
  };
  if (Array.isArray(widget.query?.metrics)) widget.query.metrics = widget.query.metrics.map(withAgg);
  if (Array.isArray(widget.optionalMetrics)) widget.optionalMetrics = widget.optionalMetrics.map(withAgg);
}

/** Without a legend nothing says which series is the earlier period. */
const needsLegend = (widget: DataWidget) => isChartType(widget.type) && chartMeta(widget.type).autoLegend && widget.comparison !== undefined;

const UNSORTED: ReadonlySet<string> = new Set(["heatmap", "pivot", "histogram", "scorecard", "gauge", "boxplot"]);

/** What the editor fills in when it adds the same widget. */
function complete(report: Report, widget: DataWidget): void {
  const ds = sourceOf(report, widget);
  const { query } = widget;
  if (!Array.isArray(query.dimensions) || !Array.isArray(query.metrics) || !isObject(widget.style)) return;
  if (!isChartType(widget.type)) {
    query.sort ??= [];
    widget.style = { showTitle: true, ...widget.style };
    const field = ds?.fields.find((f) => f.id === query.dimensions[0]?.fieldId);
    if (field && widget.type !== "parameter") widget.urlName ??= uniqueUrlName(field.name, takenUrlNames(report));
    return;
  }
  completeMetrics(report, widget);
  const meta = chartMeta(widget.type);
  if (widget.type !== "table") {
    query.dimensions = query.dimensions.map((ref) => {
      const field = ds?.fields.find((f) => f.id === ref?.fieldId);
      return field && ref.granularity === undefined ? { ...dimensionFor(field), ...ref } : ref;
    });
  }
  const first = ds?.fields.find((f) => f.id === query.dimensions[0]?.fieldId);
  const byDate = first?.type === "date";
  const sort: SortSpec[] = byDate || widget.type === "line" || widget.type === "area" ? [{ column: "d0", dir: "asc" }] : [{ column: widget.type === "scatter" ? "m1" : "m0", dir: "desc" }];
  query.sort ??= UNSORTED.has(widget.type) || (!byDate && query.metrics.length === 0) ? [] : sort;
  if (query.limit === undefined && meta.rowLimit?.defaultValue !== undefined && (!byDate || widget.type === "table")) query.limit = meta.rowLimit.defaultValue;
  if (widget.type === "pivot" && query.pivotColumns === undefined && query.dimensions.length > 1) query.pivotColumns = 1;
  const { showLabels = false, ...style } = meta.defaultStyle;
  const breakdown = meta.breakdown && query.dimensions.length > 1;
  widget.style = {
    ...style,
    ...(((meta.legend !== false && meta.autoLegend && (breakdown || query.metrics.length > 1)) || needsLegend(widget)) && { showLegend: true }),
    showLabels,
    numberFormat: "auto",
    ...(widget.style.title && { showTitle: true }),
    ...widget.style,
  };
}

const THEME_COLOURS = ["background", "surface", "border", "text", "mutedText", "accent", "positive", "negative", "warning"];
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

function themeFrom(report: Report, value: unknown): Report["theme"] {
  if (typeof value === "string") {
    return themes.some((theme) => theme.id === value) ? themeById(value) : refuse(`there is no theme "${value}". Themes: ${list(themes.map((theme) => theme.id))}`);
  }
  const { id, palette, radius, ...colours } = object(value, "theme");
  const base = id === undefined ? report.theme : themeFrom(report, id);
  const wrong = Object.entries(colours).filter(([key, colour]) => !THEME_COLOURS.includes(key) || typeof colour !== "string" || !HEX.test(colour));
  if (wrong.length > 0) refuse(`theme can hold id, palette, radius and hex colours for ${list(THEME_COLOURS)}. Check ${list(wrong.map(([key]) => key))}`);
  if (palette !== undefined && (!Array.isArray(palette) || palette.length === 0 || palette.some((colour) => typeof colour !== "string" || !HEX.test(colour)))) refuse("palette must be a list of hex colours");
  return { ...base, ...colours, ...(palette !== undefined && { palette: palette as string[] }), ...(radius !== undefined && { radius: radius as number }) };
}

function fieldOf(ds: DataSource, id: string): Field {
  return ds.fields.find((f) => f.id === id) ?? refuse(unknownField(ds, id));
}

function unknownField(ds: DataSource, id: string): string {
  const named = ds.fields.find((f) => f.name.toLowerCase() === id.toLowerCase() || f.id.toLowerCase() === id.toLowerCase());
  return named ? `use the field id "${named.id}", not "${id}"` : `"${ds.name}" has no field "${id}". Fields: ${list(ds.fields.map((f) => f.id), 80)}`;
}

const FIELD_SETTINGS = ["name", "description", "role", "semantic", "defaultAgg", "numberFormat", "currency"];

function patchedField(ds: DataSource, field: Field, patch: Json): Field {
  const other = Object.keys(patch).filter((key) => !FIELD_SETTINGS.includes(key));
  if (other.length > 0) refuse(`a field's ${list(FIELD_SETTINGS)} can change, not ${list(other)}`);
  const next = mergePatch(field, patch) as Field;
  text(next.name, "name");
  if (ds.fields.some((f) => f !== field && f.name.toLowerCase() === next.name.toLowerCase())) refuse(`another field is already called "${next.name}"`);
  if (isCalculatedField(next)) {
    const semantic = semanticOf(next);
    // A calculated address could carry other fields' values to wherever it points.
    if (semantic === "url" || semantic === "image") refuse("a calculated field can't be shown as a link or an image");
    if (semantic && !calculatedFieldFits(semantic, next, isAggregatedField(next, ds.fields))) refuse(`"${semantic}" doesn't fit this field`);
  }
  // As in the editor: refreshed data no longer changes a field someone set up by hand.
  if (!isCalculatedField(next) && (patch.semantic !== undefined || patch.role !== undefined)) next.typeOverridden = true;
  return next;
}

function setCalculatedField(ds: DataSource, edit: Extract<ReportEdit, { op: "set_calculated_field" }>): void {
  const name = text(edit.name, "name");
  const existing = edit.fieldId === undefined ? undefined : ds.fields.find((f) => f.id === edit.fieldId);
  if (existing && !isCalculatedField(existing)) refuse(`"${existing.name}" is a column of the data, so it can't have a formula`);
  const id = existing?.id ?? (edit.fieldId === undefined ? uniqueSlug(name, new Set(ds.fields.map((f) => f.id))) : ownId(edit.fieldId, "field", () => false));
  let compiled: ReturnType<typeof compileFormula>;
  try {
    compiled = compileFormula(text(edit.formula, "formula"), ds.fields, { allowDisplayNames: true, parameters: parameterBindings(ds), ...(existing && { fieldId: id }) });
  } catch (error) {
    if (!(error instanceof FormulaError)) throw error;
    return refuse(`${error.message}. Write fields as [field_id]. Fields: ${list(ds.fields.map((f) => f.id), 80)}`);
  }
  const { semantic, ...kept } = existing ?? {};
  const field: Field = {
    ...kept,
    ...(existing && existing.type === compiled.type && semantic && { semantic }),
    id,
    sourceName: "",
    name,
    formula: compiled.formula,
    type: compiled.type,
    role: compiled.type === "number" ? "metric" : "dimension",
  };
  delete field.defaultAgg;
  if (compiled.type === "number" && !compiled.aggregated) field.defaultAgg = existing?.defaultAgg ?? "sum";
  const others = ds.fields.filter((f) => f !== existing);
  if (others.some((f) => f.name.toLowerCase() === name.toLowerCase())) refuse(`another field is already called "${name}"`);
  if (existing) ds.fields[ds.fields.indexOf(existing)] = field;
  else ds.fields.push(field);
  ds.fields[ds.fields.indexOf(field)] = patchedField(ds, field, edit.patch ?? {});
}

function validated(report: Report): Report {
  const parsed = parseReport(serializeReport(report));
  if (!parsed.ok) return refuse(readable(parsed.error, report));
  const asked: unknown = JSON.parse(serializeReport(report));
  const ignored = unreadPaths(asked, droppedPaths(asked, parsed.report));
  if (ignored.length > 0) refuse(`these settings don't exist: ${list(ignored.map((keys) => readable(pathOf(keys), report)))}`);
  const ids = parsed.report.pages.flatMap((page) => page.widgets.map((widget) => widget.id));
  if (new Set(ids).size !== ids.length) refuse("two widgets have the same id");
  return parsed.report;
}

/** `pages[0].widgets[3].style` means nothing to a tool that knows its widgets by id. */
function readable(message: string, report: Report): string {
  return message.replace(/pages\[(\d+)\](?:\.widgets\[(\d+)\])?/g, (path, page, widget) => {
    const at = report.pages[Number(page)];
    if (!at) return path;
    const found = widget === undefined ? undefined : at.widgets[Number(widget)];
    if (!found) return `page "${at.name}"`;
    return `widget ${labelOf(found)} on page "${at.name}"`;
  });
}

type Keys = readonly (string | number)[];

function droppedPaths(asked: unknown, kept: unknown, path: Keys = []): Keys[] {
  if (Array.isArray(asked)) return Array.isArray(kept) ? asked.flatMap((value, i) => droppedPaths(value, kept[i], [...path, i])) : [];
  if (!isObject(asked) || !isObject(kept)) return [];
  return Object.entries(asked).flatMap(([key, value]) => (kept[key] === undefined ? [[...path, key]] : droppedPaths(value, kept[key], [...path, key])));
}

const pathOf = (keys: Keys) => keys.map((key, i) => (typeof key === "number" ? `[${key}]` : i === 0 ? key : `.${key}`)).join("");
const valueAt = (root: unknown, keys: Keys) => keys.reduce<unknown>((value, key) => (value as Record<string | number, unknown> | undefined)?.[key], root);
const isEmpty = (value: unknown) => value === false || value === null || (typeof value === "object" && Object.keys(value as object).length === 0);

/** A real setting that is off is left out of a report, as an unknown one is. Turned on, the real one is kept or refused. */
function isReadAt(asked: unknown, keys: Keys): boolean {
  const probe = structuredClone(asked);
  (valueAt(probe, keys.slice(0, -1)) as Json)[keys.at(-1)!] = true;
  const parsed = parseReport(JSON.stringify(probe));
  return !parsed.ok || valueAt(parsed.report, keys) !== undefined;
}

const MAX_IGNORED_LISTED = 5;

/** Asking about one reads the whole report, so each setting of a kind of widget is asked about once, and a few unknown ones are enough to say. */
function unreadPaths(asked: unknown, dropped: readonly Keys[]): Keys[] {
  const read = new Set<string>();
  const ignored: Keys[] = [];
  for (const keys of dropped) {
    const widget = keys[0] === "pages" && keys[2] === "widgets" ? (valueAt(asked, keys.slice(0, 4)) as Json | undefined) : undefined;
    const setting = JSON.stringify([widget?.type, widget?.kind, keys.map((key) => (typeof key === "number" ? 0 : key))]);
    if (isEmpty(valueAt(asked, keys)) && (read.has(setting) || isReadAt(asked, keys))) read.add(setting);
    else if (ignored.push(keys) === MAX_IGNORED_LISTED) break;
  }
  return ignored;
}

function labelOf(widget: Widget): string {
  const title = isDataWidget(widget) ? widget.style?.title : undefined;
  const type = isDataWidget(widget) ? widget.type : widget.kind;
  return title ? `"${title}" (${type}, ${widget.id})` : `${widget.id} (${type})`;
}

/** Data widgets whose results may differ: they changed, or their source's fields, a filter or what a control starts on did. */
function changedWidgets(before: Report, after: Report): DataWidget[] {
  const filtersOf = (report: Report, page: Page, widget: DataWidget) => {
    const ids = new Set([...(report.filterIds ?? []), ...(page.filterIds ?? []), ...(widget.filterIds ?? [])]);
    return (report.filters ?? []).filter((filter) => ids.has(filter.id) && filter.dataSourceId === widget.dataSourceId);
  };
  const starts = new Map([before, after].map((report) => [report, filtersFromDefaults(report)]));
  const reads = (report: Report, page: Page, { layout: _layout, ...widget }: DataWidget) => {
    const ds = report.dataSources.find((d) => d.id === widget.dataSourceId);
    return { widget, fields: ds?.fields, parameters: ds?.parameters, filters: filtersOf(report, page, widget as DataWidget), controls: filtersFromOtherWidgets(widget, starts.get(report)!), periods: report.namedPeriods, calendar: report.calendar };
  };
  return after.pages.flatMap((page) =>
    page.widgets.filter(isDataWidget).filter((widget) => {
      const oldPage = pageOfWidget(before, widget.id);
      const old = oldPage?.widgets.find((w) => w.id === widget.id);
      return !oldPage || !old || !isDataWidget(old) || !sameValue(reads(before, oldPage, old), reads(after, page, widget));
    }),
  );
}

function widgetProblems(before: Report, after: Report, changed: readonly DataWidget[]): string[] {
  return changed.flatMap((widget) => {
    const old = findWidget(before, widget.id);
    const wasBroken = old && isDataWidget(old) ? widgetProblem(before, old) : null;
    const problem = widgetProblem(after, widget);
    return problem && problem !== wasBroken ? [`${labelOf(widget)}: ${problem}`] : [];
  });
}

const CONTROL_FIELD: Partial<Record<DataWidget["type"], Field["type"]>> = { daterange: "date", input: "text", slider: "number", checkbox: "boolean" };

function widgetProblem(report: Report, widget: DataWidget): string | null {
  const ds = sourceOf(report, widget);
  if (!ds) return `there is no data source "${widget.dataSourceId}". Data sources: ${list(report.dataSources.map((d) => d.id)) || "none"}`;
  const { query, type } = widget;
  const metrics = [...query.metrics, ...(widget.optionalMetrics ?? [])];
  const used = [
    ...query.dimensions.map((d) => d.fieldId),
    ...metrics.map((m) => m.fieldId).filter((id) => id !== "*"),
    ...query.filters.map((f) => f.dimension.fieldId),
    ...(widget.drill?.hierarchy ?? []).map((d) => d.fieldId),
    ...(widget.dateRangeDimension ? [widget.dateRangeDimension] : []),
  ];
  const missing = used.find((id) => !ds.fields.some((f) => f.id === id));
  if (missing !== undefined) return unknownField(ds, missing);
  if (type === "parameter") return widget.parameterId ? null : "set parameterId to one of the source's parameters";
  if (isControlType(type)) {
    const field = ds.fields.find((f) => f.id === query.dimensions[0]?.fieldId);
    if (query.dimensions.length !== 1 || query.metrics.length > 0) return "a control has exactly one dimension and no metrics";
    const needs = CONTROL_FIELD[type];
    return field && needs && field.type !== needs ? `a ${type} control needs a ${needs} field, and "${field.id}" is ${field.type}` : null;
  }
  if (!isChartType(type)) return null;
  const issue = specIssue(type, query, ds.fields);
  if (issue) return `${issue.charAt(0).toLowerCase()}${issue.slice(1)}`;
  const meta = CHART_META[type];
  if (query.dimensions.length > meta.maxDimensions) return `a ${type} chart takes at most ${meta.maxDimensions} dimensions`;
  if (query.metrics.length > meta.maxMetrics) return `a ${type} chart takes at most ${meta.maxMetrics} metrics`;
  for (const ref of query.dimensions) {
    const field = ds.fields.find((f) => f.id === ref.fieldId)!;
    if (isAggregatedField(field, ds.fields)) return `"${field.id}" is already totalled, so it can only be a metric`;
    if (ref.granularity && field.type !== "date") return `"${field.id}" is ${field.type}, so it has no granularity`;
  }
  for (const metric of metrics) {
    if (metric.fieldId === "*") {
      if (metric.agg !== "count") return 'fieldId "*" is the record count, so its agg is "count"';
      continue;
    }
    const field = ds.fields.find((f) => f.id === metric.fieldId)!;
    if (isAggregatedField(field, ds.fields)) {
      if (metric.agg) return `"${field.id}" is already totalled by its formula, so leave out agg`;
    } else if (!metric.agg || !allowedAggregations(field).includes(metric.agg)) {
      return `"${field.id}" is ${field.type}, so its agg is one of ${list(allowedAggregations(field))}`;
    }
  }
  const columns = { d: query.dimensions.length, m: query.metrics.length };
  const wrongSort = query.sort.find(({ column }) => !/^[dm]\d+$/.test(column) || Number(column.slice(1)) >= columns[column[0] as "d" | "m"]);
  if (wrongSort) return `sort column "${wrongSort.column}" doesn't exist. Sort by d0, d1 for dimensions and m0, m1 for metrics, in their order`;
  return null;
}

function sourceProblems(before: Report, after: Report): string[] {
  const problems: string[] = [];
  for (const ds of after.dataSources) {
    const old = before.dataSources.find((d) => d.id === ds.id);
    if (old && sameValue([old.fields, old.parameters], [ds.fields, ds.parameters])) continue;
    for (const field of ds.fields.filter(isCalculatedField)) {
      try {
        const compiled = compileFormula(field.formula, ds.fields, { fieldId: field.id, parameters: parameterBindings(ds) });
        if (compiled.type !== field.type) problems.push(`calculated field "${field.name}" now gives ${compiled.type}, not ${field.type}. Set its formula again`);
      } catch (error) {
        if (!(error instanceof FormulaError)) throw error;
        problems.push(`calculated field "${field.name}" no longer works: ${error.message}`);
      }
    }
  }
  for (const filter of after.filters ?? []) {
    const same = sameValue(filter, before.filters?.find((f) => f.id === filter.id));
    const ds = after.dataSources.find((d) => d.id === filter.dataSourceId)!;
    const had = same ? before.dataSources.find((d) => d.id === ds.id)?.fields : undefined;
    const missing = filter.conditions.find(({ fieldId }) => !ds.fields.some((f) => f.id === fieldId) && (!same || had?.some((f) => f.id === fieldId)));
    if (missing) problems.push(`filter "${filter.name}": ${unknownField(ds, missing.fieldId)}`);
    if (!same && filter.conditions.length === 0) problems.push(`filter "${filter.name}" needs at least one condition`);
  }
  return problems;
}

const MAX_PAGE_ROWS = 10_000;

function layoutProblems(before: Report, after: Report): string[] {
  const problems: string[] = [];
  const wasAt = (id: string) => findWidget(before, id)?.layout;
  for (const page of after.pages) {
    const solid = canvasWidgets(page).filter((w) => isDataWidget(w) || w.kind === "text");
    const moved = new Set(page.widgets.filter((w) => !sameValue(w.layout, wasAt(w.id)) || pageOfWidget(before, w.id)?.id !== page.id).map((w) => w.id));
    for (const widget of page.widgets.filter((w) => moved.has(w.id))) {
      const { x, y, w, h } = widget.layout;
      const min = isDataWidget(widget) ? minSizeFor(widget.type) : { w: 1, h: 1 };
      if (![x, y, w, h].every(Number.isInteger)) problems.push(`${labelOf(widget)}: layout is in whole grid steps`);
      else if (x + w > GRID_COLS) problems.push(`${labelOf(widget)}: x + w is ${x + w}, and the page is ${GRID_COLS} columns wide`);
      else if (y + h > MAX_PAGE_ROWS) problems.push(`${labelOf(widget)}: y + h is ${y + h}, and a page is at most ${MAX_PAGE_ROWS} rows long`);
      else if (w < min.w || h < min.h) problems.push(`${labelOf(widget)}: too small. The least is w ${min.w}, h ${min.h}`);
    }
    solid.forEach((a, i) => {
      for (const b of solid.slice(i + 1)) {
        if (!(moved.has(a.id) || moved.has(b.id)) || !overlaps(a.layout, b.layout)) continue;
        problems.push(`${labelOf(a)} overlaps ${labelOf(b)} on page "${page.name}". Move one, or leave out layout to have new widgets placed for you`);
      }
    });
  }
  return problems;
}

/** Text in someone's data could talk a tool into sending it elsewhere, so a tool adds no address a browser would open. */
function outsideAddresses(before: Report, after: Report): string[] {
  const links = (report: Report) =>
    report.pages.flatMap((page) =>
      page.widgets.flatMap((widget) => {
        if (isDataWidget(widget)) return [];
        const hrefs = (widget.text?.blocks ?? []).flatMap((block) => block.runs.flatMap((run) => (run.href ? [run.href] : [])));
        return [...hrefs, ...(widget.image ? [widget.image.src ?? widget.image.fileId!] : [])].map((address) => ({ address, widget }));
      }),
    );
  const known = new Set(links(before).map(({ address }) => address));
  return links(after)
    .filter(({ address }) => !known.has(address))
    .map(({ widget }) => `${labelOf(widget)}: links and images can only be added by a person in the editor`);
}
