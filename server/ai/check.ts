/**
 * Runs widgets the way the open report would and says what each one shows, so a tool sees an empty or failing chart
 * before anyone else does. It goes through the same service, caches and limits as the editor's own queries, as an editor's
 * draft: which data is read still comes from the server's rows.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { appliedFilters } from "../../src/query/savedFilters";
import { resolveCalendar, todayIso, type ClosedDateRange } from "../../src/query/calendar";
import { COMPARISON_SERIES_SUFFIX, type ComparisonStatus } from "../../src/query/comparisonSpec";
import { filtersFromDefaults, isControlType } from "../../src/query/interaction";
import { liveQuerySchemaSignature, MAX_LIVE_BATCH_ITEMS, projectFieldsForQuery, projectParametersForQuery, scopeControlFilters, type LiveQueryRequest } from "../../src/query/liveProtocol";
import type { QueryResult } from "../../src/query/result";
import { isLiveSource, type DataSource, type DataWidget, type FilterState, type Report } from "../../src/document/types";
import { autoTitle, metricDisplayName } from "../../src/widgets/title";
import type { LiveCaller, LiveService, LiveServiceResponse } from "../live/service";
import type { OpenedReport, SourceCopy } from "./sources";

const WAIT_MS = 45_000;
const POLL_MS = 400;
const CELL_CHARS = 200;

export type WidgetCheck = {
  widgetId: string;
  title: string;
  type: DataWidget["type"];
  error?: string;
  rowCount?: number;
  columns?: string[];
  rows?: unknown[][];
  /** The dates a chart with a comparison covers, and what it is compared with. A table has the earlier values as columns. */
  dates?: string;
  comparedWith?: { dates: string; columns?: string[]; rows?: unknown[][] };
  notes?: string[];
};

export type CheckTarget = { pageId: string; widget: DataWidget };

export type Checker = {
  live: LiveService;
  caller: LiveCaller;
  now: Date;
  signal?: AbortSignal | undefined;
};

/** `copies`: sources the report is about to gain, still read through the report they come from. */
export async function checkWidgets(checker: Checker, home: OpenedReport, report: Report, targets: readonly CheckTarget[], options: { copies?: readonly SourceCopy[]; rows: number }): Promise<WidgetCheck[]> {
  const { live, caller, now } = checker;
  const today = todayIso(now, resolveCalendar(report).timeZone);
  const filters = filtersFromDefaults(report, today);
  const copies = new Map((options.copies ?? []).map((copy) => [copy.source.id, copy]));
  const groups = new Map<string, { origin: OpenedReport; items: { id: string; request: LiveQueryRequest }[] }>();
  for (const { pageId, widget } of targets) {
    const ds = report.dataSources.find((source) => source.id === widget.dataSourceId);
    const origin = copies.get(widget.dataSourceId)?.origin;
    const request = ds && requestFor(report, pageId, widget, ds, { filters, today, readAs: origin?.sourceId ?? ds.id });
    if (!request) continue;
    const through = origin ?? home;
    const group = groups.get(through.reportId) ?? { origin: through, items: [] };
    group.items.push({ id: widget.id, request });
    groups.set(through.reportId, group);
  }

  const deadline = AbortSignal.timeout(WAIT_MS);
  const signal = checker.signal ? AbortSignal.any([deadline, checker.signal]) : deadline;
  const answers = new Map<string, LiveServiceResponse>();
  for (const { origin, items } of groups.values()) {
    for (let i = 0; i < items.length; i += MAX_LIVE_BATCH_ITEMS) {
      await live.executeBatch(origin.reportId, items.slice(i, i + MAX_LIVE_BATCH_ITEMS), caller, (id, response) => answers.set(id, response), signal, { workspaceId: origin.workspaceId, json: origin.json });
    }
    await Promise.all(items.map(async ({ id }) => answers.set(id, await settled(live, origin.reportId, answers.get(id), caller, signal))));
  }
  return targets.map(({ widget }) => described(report, widget, answers.get(widget.id), options.rows));
}

async function settled(live: LiveService, reportId: string, first: LiveServiceResponse | undefined, caller: LiveCaller, signal: AbortSignal): Promise<LiveServiceResponse> {
  let answer: LiveServiceResponse = first ?? { status: 500, body: { status: "error", error: "The query didn't run." } };
  if (answer.body.status !== "pending" || !("jobId" in answer.body)) return answer;
  const { jobId } = answer.body;
  const gone = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  while (answer.body.status === "pending") {
    if (signal.aborted) {
      await live.cancelJob(reportId, jobId, caller);
      return answer;
    }
    await sleep(POLL_MS, undefined, { signal }).catch(() => undefined);
    if (!signal.aborted) answer = await Promise.race([live.pollJob(reportId, jobId, caller), gone.then(() => answer)]);
  }
  return answer;
}

/** Text, input, checkbox and parameter widgets ask for nothing. */
function requestFor(report: Report, pageId: string, whole: DataWidget, ds: DataSource, { filters, today, readAs }: { filters: FilterState; today: string; readAs: string }): LiveQueryRequest | null {
  const calendar = resolveCalendar(report);
  const savedFilters = appliedFilters(report, pageId, whole).map((filter) => ({ ...filter, dataSourceId: readAs }));
  const parameters = projectParametersForQuery(ds.parameters);
  const widget = { ...whole, dataSourceId: readAs };
  const active: FilterState = Object.fromEntries(
    Object.entries(filters).filter(([, filter]) => filter.dataSourceId === ds.id).map(([key, filter]) => [key, { ...filter, dataSourceId: readAs }]),
  );
  const base = {
    dataSourceId: readAs,
    sourceRevision: liveQuerySchemaSignature(ds),
    fields: projectFieldsForQuery(ds.fields),
    ...(parameters && { sourceParameters: parameters }),
    ...(!isLiveSource(ds) && ds.snapshot && { snapshot: ds.snapshot.hash }),
    ...(savedFilters.length > 0 && { savedFilters }),
    calendar,
  };
  if (!isControlType(widget.type)) {
    return { ...base, kind: "widget", widget, interaction: { filters: active, drill: {} }, today, ...(report.namedPeriods?.length && { namedPeriods: report.namedPeriods }) };
  }
  const dimension = widget.query.dimensions[0];
  if (widget.type === "dropdown" || widget.type === "multiselect" || widget.type === "fixedlist") return { ...base, kind: "controlOptions", widget, filters: scopeControlFilters(widget, active) };
  if ((widget.type === "daterange" || widget.type === "slider") && dimension) return { ...base, kind: "range", dimension: { fieldId: dimension.fieldId } };
  return null;
}

const shortened = (value: unknown) => (typeof value === "string" && value.length > CELL_CHARS ? `${value.slice(0, CELL_CHARS)}…` : value);

function described(report: Report, widget: DataWidget, answer: LiveServiceResponse | undefined, rows: number): WidgetCheck {
  const fields = report.dataSources.find((ds) => ds.id === widget.dataSourceId)?.fields ?? [];
  const check: WidgetCheck = { widgetId: widget.id, title: widget.style.title || autoTitle(widget, fields), type: widget.type };
  if (!answer) return check;
  if (answer.body.status === "error") return { ...check, error: answer.body.error };
  if (answer.body.status === "pending") return { ...check, error: "Still running after 45 seconds, so it was stopped and its result is unknown. Fewer rows or a narrower date range would make it faster." };
  const result = "results" in answer.body ? answer.body.results.main : answer.body.result;
  if (!result) return { ...check, notes: ["This has nothing to show yet."] };
  const total = "results" in answer.body ? Number(answer.body.results.rowCount?.rows[0]?.[0] ?? result.rows.length) : result.rows.length;
  const shown = ({ columns, rows: all }: QueryResult) => ({
    columns: columns.map((column) => columnName(column, widget, report)),
    rows: all.slice(0, rows).map((row) => row.map(shortened)),
  });
  const comparison = "results" in answer.body ? answer.body.comparisonStatus : undefined;
  const earlier = "results" in answer.body ? answer.body.results.comparison : undefined;
  const notes = [...notesOn(widget, result), ...comparisonNotes(comparison)];
  return {
    ...check,
    rowCount: total,
    ...shown(result),
    ...(comparison?.state === "on" && comparison.current?.from && comparison.previous && {
      dates: datesOf(comparison.current),
      comparedWith: { dates: datesOf(comparison.previous), ...(earlier && shown(earlier)) },
    }),
    ...(notes.length > 0 && { notes }),
  };
}

const datesOf = ({ from, to }: ClosedDateRange) => `${from} to ${to}`;

const comparisonNotes = (status: ComparisonStatus | undefined) => (status?.state === "suppressed" ? [`No comparison is shown. ${status.message}`] : []);

function columnName(column: string, widget: DataWidget, report: Report): string {
  const [, compared, part] = /^(m\d+)_(prev|delta|pct)$/.exec(column) ?? [];
  if (compared && widget.comparison) {
    const parts = { prev: COMPARISON_SERIES_SUFFIX[widget.comparison], delta: "change", pct: "change as a fraction" };
    return `${columnName(compared, widget, report)} (${parts[part as keyof typeof parts]})`;
  }
  const [, kind, index] = /^([dm])(\d+)$/.exec(column) ?? [];
  const fields = report.dataSources.find((ds) => ds.id === widget.dataSourceId)?.fields ?? [];
  const fieldOf = (id: string) => fields.find((field) => field.id === id) ?? null;
  if (kind === "m") {
    const metric = widget.query.metrics[Number(index)];
    return metric ? metricDisplayName(metric, fieldOf(metric.fieldId)) : column;
  }
  const dimension = kind === "d" ? widget.query.dimensions[Number(index)] : undefined;
  if (!dimension) return column;
  const name = dimension.label ?? fieldOf(dimension.fieldId)?.name ?? dimension.fieldId;
  return dimension.granularity ? `${name} (${dimension.granularity})` : name;
}

/** What the numbers alone don't make obvious to something that can't see the chart. */
function notesOn(widget: DataWidget, { columns, rows, truncated }: QueryResult): string[] {
  const notes: string[] = [];
  if (rows.length === 0) return ["No rows match, so it shows as empty. Check its filters and date range."];
  columns.forEach((column, i) => {
    if (/^m\d+$/.test(column) && rows.every((row) => row[i] === null)) notes.push(`Every value of metric ${column} is empty.`);
  });
  const distinct = (column: string) => {
    const at = columns.indexOf(column);
    return at < 0 ? 0 : new Set(rows.map((row) => row[at])).size;
  };
  if (widget.type === "pie" && rows.length > 8) notes.push(`${rows.length} slices are hard to tell apart. A bar chart, or a smaller limit, reads better.`);
  if (["line", "area", "bar"].includes(widget.type) && widget.query.dimensions.length > 1 && distinct("d1") > 10) notes.push(`${distinct("d1")} series are hard to tell apart. Set query.breakdownLimit, or drop the second dimension.`);
  if (widget.type === "line" && rows.length === 1) notes.push("Only one point, so there is no line to see.");
  if (truncated) notes.push("The result was cut off at the row limit.");
  return notes;
}
