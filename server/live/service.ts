/**
 * Every live source's queries. SQL always targets the table in the source's binding row, never one named by the request
 * or report JSON. Viewers (`!isEditor`) get widgets, fields, parameters and filters only from the saved report, and
 * redacted errors; editors may send unsaved drafts, still bound to the binding's table. What differs per source (where
 * the binding lives, how a statement runs, its errors) is a `LiveBackend`. See docs/internals/03_data-sources.md.
 */
import { randomBytes } from "node:crypto";
import { parseReport } from "../../src/document/serialize";
import type {
  CalendarSettings,
  DataSource,
  DataWidget,
  DimensionRef,
  Field,
  FilterClause,
  FilterState,
  NamedPeriod,
  Page,
  Parameter,
  ParameterState,
  Report,
  SavedFilter,
  ScalarValue,
} from "../../src/document/types";
import { drillLevels } from "../../src/query/effectiveSpec";
import { isIsoDate, resolveCalendar, todayIso, toIsoDate } from "../../src/query/calendar";
import type { ComparisonStatus } from "../../src/query/comparisonSpec";
import { DialectError, type SqlDialect } from "../../src/query/dialect";
import { isControlType } from "../../src/query/interaction";
import { dateRangeField } from "../../src/query/widgetDateRange";
import {
  type ChartQueryKey,
  type LiveErrorCode,
  type LiveErrorResponse,
  type LivePendingResponse,
  type LiveQueryRequest,
  type LiveSingleReadyResponse,
  type LiveWidgetQueryRequest,
  type LiveWidgetReadyResponse,
} from "../../src/query/liveProtocol";
import { buildOptionsSearchQuery, OPTION_LIMIT } from "../../src/query/options";
import { isParameterValueAllowed, parameterBindings, type ParameterBinding } from "../../src/query/parameters";
import type { QueryResult } from "../../src/query/result";
import { appliedFilters, savedFilterPredicates, type SavedFilterPredicate } from "../../src/query/savedFilters";
import {
  buildDistinctValuesQuery,
  buildRangeQuery,
  ROW_COUNT_COLUMN,
  type FilterPredicate,
  type SqlSource,
} from "../../src/query/sql";
import { planControlQuery, widgetForDownload } from "../../src/query/widgetData";
import { buildChartQueryBundle, type ChartQueryBundle, type SparklineMeta } from "../../src/query/widgetQueryBundle";
import { credentialStillEdits, type EditAccessDeps } from "../bindings/editAccess";
import { DEFAULT_IN_FLIGHT_WAIT_MS, type BigQueryRateLimiter } from "../bigquery/rateLimit";
import type { Db } from "../db/schema";
import type { Logger } from "../log";
import { hashLiveSql } from "./cache";

const JOB_TTL_MS = 15 * 60_000;
/** Well above the client's 500 ms poll, even when a background tab throttles its timers to once a minute. */
const JOB_ABANDONED_MS = 3 * 60_000;
/**
 * A viewer's date bounds are remembered so its sparkline anchor lookup doesn't rerun the same MIN/MAX job on an
 * uncached Live source. A minute-old bound only picks the sparkline's bucket size.
 */
const RECENT_BOUNDS_MS = 60_000;
/** For all of one request's statements, which one chart's formulas can fill many times over. */
const MAX_FORMULA_SQL = 5_000_000;
const RECENT_BOUNDS_MAX = 1_000;
const JOB_SWEEP_INTERVAL_MS = 30_000;
const DEFAULT_POLL_AFTER_MS = 500;
const JOB_NOT_FOUND: LiveServiceResponse = {
  status: 404,
  body: { status: "error", error: "Query job not found or expired.", code: "job_not_found" },
};
const VALID_CHART_KEYS = new Set<ChartQueryKey>([
  "main",
  "comparison",
  "totals",
  "rowCount",
  "sparkline",
  "sparklineComparison",
]);

export type LiveCaller = {
  callerKey: string;
  isEditor: boolean;
  viewLinkKey?: string;
};

export type LiveHttpStatus = 200 | 202 | 400 | 403 | 404 | 409 | 429 | 500 | 502;

export type LiveServiceResponse = {
  status: LiveHttpStatus;
  body:
    | LiveWidgetReadyResponse
    | LiveSingleReadyResponse
    | LivePendingResponse
    | { status: "pending"; pollAfterMs?: number }
    | LiveErrorResponse;
  retryAfterSeconds?: number;
};

/** The binding row's columns every live source has. */
export type LiveBinding = {
  reportId: string;
  dataSourceId: string;
  /** Whose stored credential the source runs on; `null` for one that needs none. */
  credentialOwner: string | null;
  revision: number;
  freshnessSeconds: number;
  lastErrorReason: string | null;
};

export type LiveResult = { result: QueryResult; bytesProcessed: number | null };
/** A statement that outlived the start's wait. */
export type LiveHandle = {
  poll(): Promise<({ status: "ready" } & LiveResult) | { status: "pending" }>;
  /** Best effort. */
  cancel(): Promise<void>;
};
export type LiveStart = ({ status: "ready" } & LiveResult) | { status: "pending"; handle: LiveHandle };

/** One binding, ready to run statements on its table. */
export type LiveTarget = {
  binding: LiveBinding;
  /** The table as `dialect.tableRef` takes it. */
  table: string;
  /** Everything besides the statement that changes how it runs (a billing project, a byte cap), so equal runs share. */
  runKey: string;
  /** `signal`: the caller has gone, so a source that can stop the statement may, until it becomes a job. */
  run(sql: string, signal?: AbortSignal): Promise<LiveStart>;
};

/** The report as its row holds it, never as a caller sent it. */
export type SavedReport = { report: Report; workspaceId: string };

/** What a signed-in editor's unsaved report says about a source. It never says which data the source may read. */
export type SourceDraft = { fields?: Field[]; snapshot?: string };

export type LiveBackend = {
  readonly dialect: SqlDialect;
  /** Replaces the shared limits for a source whose queries cost nothing per statement. */
  readonly rateLimiter?: BigQueryRateLimiter;
  /** `draft` is `null` for a viewer. */
  find(reportId: string, dataSourceId: string, saved: SavedReport, draft: SourceDraft | null): Promise<LiveTarget | null>;
  /** A refusal before anything runs, such as a connection whose account was replaced. */
  refuse?(binding: LiveBinding, isEditor: boolean): LiveServiceResponse | null;
  getCached(key: LiveCacheKey, now: Date): Promise<QueryResult | null>;
  putCached(entry: LiveCacheKey & LiveResult, now: Date): Promise<unknown>;
  /** The reason to record on the binding when `error` means its table is unreadable, else null. */
  brokenReason(error: unknown): string | null;
  recordError(reportId: string, dataSourceId: string, reason: string, now: Date): Promise<void>;
  /** Clears `no_access`, `not_found` and `not_editor` once a statement reaches the source again. */
  clearError(reportId: string, dataSourceId: string, now: Date): Promise<void>;
  /** This source's own errors, worded for the caller, or null for one it doesn't know. */
  errorResponse(error: unknown, fail: FailResponse, log: Logger, context: string): LiveServiceResponse | null;
  /** Says whose connection stopped working when its owner can no longer edit the report. */
  readonly ownerCannotEditMessage: string;
  serves(source: DataSource): boolean;
};

export type LiveCacheKey = { reportId: string; dataSourceId: string; bindingRevision: number; sqlHash: string; freshnessSeconds: number };

export type FailResponse = (
  status: LiveHttpStatus,
  code: LiveErrorCode,
  editorMessage: string,
  viewerMessage: string,
  retryAfterSeconds?: number,
) => LiveServiceResponse;

export const SOURCE_UNAVAILABLE = "This data source is temporarily unavailable. Ask the report owner to check its connection.";

type ReadySlot = { status: "ready"; result: QueryResult; cached: boolean };
/**
 * One running statement, shared by every caller of the same statement, binding revision and run key, so identical
 * concurrent cache misses start one. Its one rate-limit slot is released when it settles or its last waiter drops it.
 */
type Execution = {
  key: string;
  sqlHash: string;
  backend: LiveBackend;
  handle: LiveHandle;
  cacheTarget: { reportId: string; dataSourceId: string; bindingRevision: number; freshnessSeconds: number };
  refs: number;
  release: () => void;
  /** Called when the starter drops its hold while others still share the job. */
  releaseStarterViewer: () => void;
  outcome?: { ok: true; result: QueryResult } | { ok: false; error: unknown };
  polling: Promise<void> | null;
};
/**
 * Dropping the starter's hold also frees its per-viewer in-flight share, so a viewer who cancels isn't held at its cap
 * by others' polls.
 */
type PendingSlot = { status: "pending"; exec: Execution; dropped: boolean; starter?: boolean };
type JobSlot = ReadySlot | PendingSlot;

type PendingJob = {
  jobId: string;
  reportId: string;
  dataSourceId: string;
  backend: LiveBackend;
  target: LiveTarget;
  callerKey: string;
  isEditor: boolean;
  viewLinkKey?: string;
  kind: "widget" | "single";
  boundsKey?: string;
  comparisonStatus?: ComparisonStatus;
  sparklineMeta?: SparklineMeta;
  rowCountSql?: string;
  /** To re-check the owner still edits before the row-count fallback starts a query. */
  workspaceId: string;
  hasRowCountColumn: boolean;
  expiresAtMs: number;
  lastPolledAtMs: number;
  /** Polls and the row-count start run one at a time per job. */
  busy: boolean;
  slots: Map<string, JobSlot>;
};

export type LiveServiceDeps = {
  db: Db;
  /** Asked in order for a source's binding; each source is bound by at most one. */
  backends: readonly LiveBackend[];
  rateLimiter: BigQueryRateLimiter;
  log: Logger;
  now?: () => Date;
  inFlightWaitMs?: number;
  /** A cache miss spends the binding owner's stored credential only while they can still edit the report. */
  editAccess: EditAccessDeps;
};

export class OwnerCannotEdit extends Error {
  constructor() {
    super("The account that connected this table can no longer edit this report.");
    this.name = "OwnerCannotEdit";
  }
}

export type LiveService = {
  executeQuery(reportId: string, request: LiveQueryRequest, caller: LiveCaller, signal?: AbortSignal): Promise<LiveServiceResponse>;
  pollJob(reportId: string, jobId: string, caller: LiveCaller): Promise<LiveServiceResponse>;
  cancelJob(reportId: string, jobId: string, caller: LiveCaller): Promise<void>;
  pendingJobCount(): number;
};

class SpecError extends Error {
  constructor(
    message: string,
    readonly httpStatus: 400 | 403 | 404 = 400,
    readonly code: LiveErrorCode = "invalid_spec",
  ) {
    super(message);
    this.name = "SpecError";
  }
}

function isDataWidget(widget: unknown): widget is DataWidget {
  return Boolean(widget && typeof widget === "object" && "type" in widget && "dataSourceId" in widget && "query" in widget);
}

function findDataWidget(report: Report, widgetId: string): { page: Page; widget: DataWidget } | null {
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (isDataWidget(widget) && widget.id === widgetId) {
        return { page, widget };
      }
    }
  }
  return null;
}

/** The page the browser says the widget is shown on, only if it really is shown there; else its own page. */
function shownPageId(report: Report, found: { page: Page; widget: DataWidget }, pageId: unknown): string {
  if (typeof pageId !== "string" || pageId === found.page.id) return found.page.id;
  const shown = found.widget.reportControl === true && !found.widget.hiddenPageIds?.includes(pageId) && report.pages.some((p) => p.id === pageId);
  return shown ? pageId : found.page.id;
}

const LIST_CONTROL_TYPES: ReadonlySet<string> = new Set(["dropdown", "multiselect", "fixedlist"]);
const RANGE_CONTROL_TYPES: ReadonlySet<string> = new Set(["daterange", "slider"]);

/**
 * The one dimension a viewer may ask `widget` for, exactly as the viewer UI asks. Never a chart's dimensions or
 * metrics, so a view link can't list values the report never shows (everything behind a Top 5, or a hidden column).
 */
function viewerDimensionOf(widget: DataWidget, ds: DataSource, kind: "range" | "optionsSearch"): DimensionRef | undefined {
  const first = widget.query.dimensions[0];
  if (kind === "optionsSearch") return LIST_CONTROL_TYPES.has(widget.type) ? first : undefined;
  if (RANGE_CONTROL_TYPES.has(widget.type)) return first && { fieldId: first.fieldId };
  if (widget.type === "scorecard" && widget.style.showSparkline) {
    const field = dateRangeField(widget, ds.fields);
    return field && { fieldId: field.id };
  }
  return undefined;
}

const FIELD_TYPES: ReadonlySet<unknown> = new Set(["text", "number", "date", "boolean"]);
const optionalText = (value: unknown) => value === undefined || typeof value === "string";

/** `undefined` when none were sent, `null` when they are not fields: what a field says about parsing goes into a statement. */
export function checkedFields(raw: unknown): Field[] | undefined | null {
  if (raw === undefined || (Array.isArray(raw) && raw.length === 0)) return undefined;
  if (!Array.isArray(raw)) return null;
  const valid = raw.every((f: Partial<Field> | null) =>
    f && typeof f === "object" && typeof f.id === "string" && typeof f.sourceName === "string" && FIELD_TYPES.has(f.type)
    && optionalText(f.formula) && optionalText(f.dateFormat) && optionalText(f.nativeType) && (f.decimalSeparator === undefined || f.decimalSeparator === "." || f.decimalSeparator === ","));
  return valid ? (raw as Field[]) : null;
}

type MayFilter = (clause: FilterClause) => boolean;

/**
 * Only the filters the viewer UI can send: values at a date level a chart, control or drill level uses, text from an
 * input, and ranges from a range control. Anything finer would let a view link split up what the report only shows
 * aggregated (one day of a yearly total, each salary behind a SUM).
 */
function viewerFilters(report: Report, dataSourceId: string, fields: readonly Field[]): MayFilter {
  const types = new Map(fields.map((f) => [f.id, f.type]));
  const level = (dim: DimensionRef) => `${(types.get(dim.fieldId) === "date" && dim.granularity) || ""}:${dim.fieldId}`;
  const allowed: Record<FilterClause["kind"], Set<string>> = { in: new Set(), contains: new Set(), range: new Set() };
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (!isDataWidget(widget) || widget.dataSourceId !== dataSourceId) continue;
      const [first] = widget.query.dimensions;
      if (first && RANGE_CONTROL_TYPES.has(widget.type)) allowed.range.add(first.fieldId);
      else if (first && widget.type === "input") allowed.contains.add(first.fieldId);
      else for (const dim of [...widget.query.dimensions, ...(drillLevels(widget) ?? [])]) allowed.in.add(level(dim));
    }
  }
  return ({ kind, dimension }) => types.has(dimension.fieldId) && allowed[kind].has(kind === "in" ? level(dimension) : dimension.fieldId);
}

/**
 * A range keyed by its own source widget acts as a date-range control and replaces a chart's saved date range, so it
 * must come from a saved date-range or slider control on that field.
 */
function viewerSourceWidgetOk(report: Report, dataSourceId: string, key: string, sourceWidgetId: string, clauses: readonly FilterClause[]): boolean {
  const found = findDataWidget(report, sourceWidgetId);
  if (!found || found.widget.dataSourceId !== dataSourceId) return false;
  const [only] = clauses;
  if (key !== sourceWidgetId || clauses.length !== 1 || only?.kind !== "range") return true;
  return RANGE_CONTROL_TYPES.has(found.widget.type) && found.widget.query.dimensions[0]?.fieldId === only.dimension.fieldId;
}

const WEEK_STARTS: ReadonlySet<string> = new Set(["monday", "sunday", "saturday"]);

function checkedCalendar(calendar: CalendarSettings): CalendarSettings {
  const month = calendar.fiscalYearStartMonth;
  let validZone = typeof calendar.timeZone === "string";
  try {
    if (validZone) new Intl.DateTimeFormat("en-US", { timeZone: calendar.timeZone });
  } catch {
    validZone = false;
  }
  if (!WEEK_STARTS.has(calendar.weekStart) || !Number.isInteger(month) || month < 1 || month > 12 || !validZone) {
    throw new SpecError("Invalid calendar settings.", 400, "invalid_spec");
  }
  return calendar;
}

function validateViewerParameters(
  params: readonly Parameter[] | undefined,
  runtime: ParameterState | undefined,
): ParameterBinding[] {
  if (!params || params.length === 0) return [];
  const validated: ParameterState = {};
  if (runtime) {
    for (const param of params) {
      if (!Object.hasOwn(runtime, param.id)) continue;
      const raw = runtime[param.id];
      if (raw === null || raw === undefined) continue;
      const validType =
        (param.type === "number" && typeof raw === "number" && Number.isFinite(raw)) ||
        (param.type === "text" && typeof raw === "string") ||
        (param.type === "boolean" && typeof raw === "boolean");
      if (!validType || !isParameterValueAllowed(param, raw as Exclude<ScalarValue, null>)) {
        throw new SpecError(`Parameter "${param.id}" value is not allowed.`, 400, "invalid_spec");
      }
      validated[param.id] = raw;
    }
  }
  return parameterBindings({ parameters: [...params] }, validated);
}

function validateEditorParameters(
  params: readonly Parameter[] | undefined,
  runtime: ParameterState | undefined,
): ParameterBinding[] {
  if (!params || params.length === 0) return [];
  return parameterBindings({ parameters: [...params] }, runtime ?? {});
}

const GRANULARITIES = new Set(["year", "quarter", "month", "week", "day", "fiscalYear", "fiscalQuarter", "fiscalPeriod"]);

function isScalar(value: unknown): boolean {
  return value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

function isBound(value: unknown): boolean {
  return value === undefined || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/** Rebuilt from known shapes only, so a request can't smuggle in a `saved` predicate or a non-scalar value. */
function sanitizeFilterClauses(clauses: readonly FilterClause[] | undefined, mayFilter: MayFilter): FilterClause[] {
  if (clauses === undefined) return [];
  if (!Array.isArray(clauses)) throw new SpecError("Invalid filter clauses.", 400, "invalid_spec");
  const out: FilterClause[] = [];
  for (const raw of clauses as unknown[]) {
    const clause = raw as Partial<Record<string, unknown>> | null;
    const dim = clause?.dimension as Partial<DimensionRef> | undefined;
    if (!clause || typeof clause !== "object" || !dim || typeof dim !== "object" || typeof dim.fieldId !== "string") {
      throw new SpecError("Invalid filter clause.", 400, "invalid_spec");
    }
    if (dim.granularity !== undefined && !GRANULARITIES.has(dim.granularity)) {
      throw new SpecError("Invalid filter granularity.", 400, "invalid_spec");
    }
    const dimension: DimensionRef = { fieldId: dim.fieldId, ...(dim.granularity !== undefined && { granularity: dim.granularity }) };
    if (clause.kind === "in" && Array.isArray(clause.values) && clause.values.every(isScalar)) {
      out.push({ kind: "in", dimension, values: clause.values as ScalarValue[] });
    } else if (clause.kind === "range" && isBound(clause.from) && isBound(clause.to)) {
      out.push({
        kind: "range",
        dimension,
        ...(clause.from !== undefined && { from: clause.from as string | number }),
        ...(clause.to !== undefined && { to: clause.to as string | number }),
      });
    } else if (clause.kind === "contains" && typeof clause.text === "string") {
      out.push({ kind: "contains", dimension, text: clause.text });
    } else {
      throw new SpecError("Invalid filter clause.", 400, "invalid_spec");
    }
    if (!mayFilter(out.at(-1)!)) throw new SpecError(`Can't filter on field "${dim.fieldId}" this way.`, 400, "invalid_spec");
  }
  return out;
}

/** A viewer's made-up "date-range control" must not replace a chart's saved date range and widen what it shows. */
function sanitizeFilterState(
  filters: FilterState | undefined,
  dataSourceId: string,
  mayFilter: MayFilter,
  viewerReport: Report | null,
): FilterState {
  if (!filters || typeof filters !== "object") return {};
  const out: FilterState = {};
  for (const [key, entry] of Object.entries(filters)) {
    if (!entry || typeof entry !== "object" || entry.dataSourceId !== dataSourceId) continue;
    if (entry.sourceWidgetId !== undefined && typeof entry.sourceWidgetId !== "string") {
      throw new SpecError("Invalid filter.", 400, "invalid_spec");
    }
    const clean = entry.clause
      ? sanitizeFilterClauses([entry.clause], mayFilter)
      : entry.clauses && entry.clauses.length > 0
        ? sanitizeFilterClauses(entry.clauses, mayFilter)
        : [];
    if (clean.length === 0) continue;
    const sourceWidgetId = entry.sourceWidgetId;
    if (viewerReport && sourceWidgetId !== undefined && !viewerSourceWidgetOk(viewerReport, dataSourceId, key, sourceWidgetId, clean)) {
      throw new SpecError("Invalid filter.", 400, "invalid_spec");
    }
    out[key] = entry.clause
      ? { dataSourceId, sourceWidgetId, clause: clean[0]! }
      : { dataSourceId, sourceWidgetId, clauses: clean as [FilterClause, ...FilterClause[]] };
  }
  return out;
}

function sanitizeInteraction(
  raw: LiveWidgetQueryRequest["interaction"] | undefined,
  widgetId: string,
  dataSourceId: string,
  mayFilter: MayFilter,
  viewerReport: Report | null,
): LiveWidgetQueryRequest["interaction"] {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<LiveWidgetQueryRequest["interaction"]>;
  const drillPath = input.drill && typeof input.drill === "object" ? input.drill[widgetId] : undefined;
  if (drillPath !== undefined && (!Array.isArray(drillPath) || !drillPath.every(isScalar))) {
    throw new SpecError("Invalid drill path.", 400, "invalid_spec");
  }
  const sort = input.tableSort && typeof input.tableSort === "object" && Object.hasOwn(input.tableSort, widgetId) ? input.tableSort[widgetId] : undefined;
  if (
    sort !== undefined &&
    (!Array.isArray(sort) || !sort.every((s) => s && typeof s.column === "string" && (s.dir === "asc" || s.dir === "desc")))
  ) {
    throw new SpecError("Invalid table sort.", 400, "invalid_spec");
  }
  if (input.tablePage !== undefined && !(Number.isSafeInteger(input.tablePage) && input.tablePage >= 0)) {
    throw new SpecError("Invalid table page.", 400, "invalid_spec");
  }
  const choice = input.metricChoice && typeof input.metricChoice === "object" ? input.metricChoice[widgetId] : undefined;
  if (choice !== undefined && (!Array.isArray(choice) || !choice.every((id) => typeof id === "string"))) {
    throw new SpecError("Invalid metric choice.", 400, "invalid_spec");
  }
  return {
    filters: sanitizeFilterState(input.filters, dataSourceId, mayFilter, viewerReport),
    drill: drillPath && drillPath.length > 0 ? { [widgetId]: drillPath } : {},
    ...(sort !== undefined && { tableSort: { [widgetId]: sort.map((s) => ({ column: s.column, dir: s.dir })) } }),
    ...(input.tablePage !== undefined && { tablePage: input.tablePage }),
    ...(choice !== undefined && { metricChoice: { [widgetId]: choice } }),
  };
}

/** The check of which of a column's places the maps know reads more values than a list of options shows. */
const EDITOR_VALUES_LIMIT = 5000;

function clampLimit(limit: number | undefined, most = OPTION_LIMIT): number {
  if (limit === undefined) return OPTION_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) throw new SpecError("Invalid limit.", 400, "invalid_spec");
  return Math.min(limit, most);
}

function splitRowCount(page: QueryResult): { main: QueryResult; rowCount?: QueryResult } {
  const index = page.columns.indexOf(ROW_COUNT_COLUMN);
  if (index < 0) return { main: page };
  const main: QueryResult = {
    columns: page.columns.filter((_, i) => i !== index),
    rows: page.rows.map((row) => row.filter((_, i) => i !== index)),
  };
  return page.rows.length > 0
    ? { main, rowCount: { columns: ["n"], rows: [[page.rows[0]![index]]] } }
    : { main };
}

function errorResponse(
  error: unknown,
  backend: LiveBackend,
  isEditor: boolean,
  log: Logger,
  context: string,
): LiveServiceResponse {
  const fail: FailResponse = (status, code, editorMsg, viewerMsg, retryAfterSeconds) => ({
    status,
    body: { status: "error", error: isEditor ? editorMsg : viewerMsg, code },
    ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
  });

  if (error instanceof SpecError) {
    return fail(error.httpStatus, error.code, error.message, "This visualization couldn't be loaded.");
  }
  if (error instanceof OwnerCannotEdit) {
    return {
      status: 409,
      body: isEditor
        ? { status: "error", error: backend.ownerCannotEditMessage, code: "not_editor" }
        : { status: "error", error: SOURCE_UNAVAILABLE, code: "auth_required" },
    };
  }
  if (error instanceof DialectError) {
    return fail(400, "invalid_spec", error.message, "This visualization isn't supported for this data source.");
  }
  const own = backend.errorResponse(error, fail, log, context);
  if (own) return own;
  if (context === "compile" && error instanceof Error) {
    return fail(400, "invalid_spec", error.message, "This visualization couldn't be loaded.");
  }
  log.error(`Live ${context} unexpected error: ${error instanceof Error ? error.message : String(error)}`);
  return fail(500, "invalid_spec", "The query failed unexpectedly.", "This visualization couldn't be loaded.");
}

type CompiledPlan =
  | {
      kind: "widget";
      queries: Partial<ChartQueryBundle<string>>;
      comparisonStatus: ComparisonStatus;
      sparklineMeta?: SparklineMeta;
      rowCountSql?: string;
      /** Resolves sparkline bounds server-side so a viewer can't force a finer bucket size with fake anchors. */
      anchorSql?: string;
      hasRowCountColumn: boolean;
    }
  | {
      kind: "single";
      sql: string | null;
    };

type CompileOptions = {
  now: Date;
  resolvedAnchors?: { earliestDate?: string | null; latestDate?: string | null };
};

function compileRequest(
  request: LiveQueryRequest,
  target: LiveTarget,
  dialect: SqlDialect,
  report: Report,
  isEditor: boolean,
  opts: CompileOptions,
): CompiledPlan {
  const { binding } = target;
  const savedDs = report.dataSources.find((d) => d.id === binding.dataSourceId);
  if (!isEditor && !savedDs) {
    throw new SpecError("Data source not found in saved report.", 404, "invalid_spec");
  }

  const fields: Field[] =
    isEditor && Array.isArray(request.fields) && request.fields.length > 0
      ? request.fields
      : (savedDs?.fields ?? []);
  if (fields.length === 0) {
    throw new SpecError("Data source has no fields.", 400, "invalid_spec");
  }

  const effectiveParams: readonly Parameter[] | undefined =
    isEditor && request.sourceParameters !== undefined ? request.sourceParameters : savedDs?.parameters;
  const paramBindings = isEditor
    ? validateEditorParameters(effectiveParams, request.parameters)
    : validateViewerParameters(effectiveParams, request.parameters);

  const calendar: CalendarSettings = isEditor && request.calendar
    ? checkedCalendar(resolveCalendar({ calendar: request.calendar }))
    : resolveCalendar(report);

  const namedPeriods: readonly NamedPeriod[] | undefined =
    isEditor && request.kind === "widget" && request.namedPeriods !== undefined ? request.namedPeriods : report.namedPeriods;

  const source: SqlSource = {
    table: target.table,
    fields,
    dialect,
    calendar,
    formulaBudget: { left: MAX_FORMULA_SQL },
    ...(paramBindings.length > 0 && { parameters: paramBindings }),
  };
  const validFieldIds = new Set(fields.map((f) => f.id));
  const mayFilter: MayFilter = isEditor
    ? (clause) => validFieldIds.has(clause.dimension.fieldId)
    : viewerFilters(report, binding.dataSourceId, fields);

  if (request.kind === "widget") {
    let widget: DataWidget;
    let savedFilterPreds: SavedFilterPredicate[];

    if (!isEditor) {
      if (typeof request.widgetId !== "string" || !request.widgetId) {
        throw new SpecError("widgetId is required.", 400, "invalid_spec");
      }
      const found = findDataWidget(report, request.widgetId);
      if (!found || found.widget.dataSourceId !== binding.dataSourceId || isControlType(found.widget.type)) {
        throw new SpecError("Widget not found.", 404, "invalid_spec");
      }
      widget = found.widget;
      savedFilterPreds = savedFilterPredicates(appliedFilters(report, found.page.id, widget));
    } else {
      if (!isDataWidget(request.widget) || request.widget.dataSourceId !== binding.dataSourceId) {
        throw new SpecError("Invalid widget specification.", 400, "invalid_spec");
      }
      widget = request.widget;
      const rawSaved: SavedFilter[] = Array.isArray(request.savedFilters)
        ? request.savedFilters.filter((sf) => sf && sf.dataSourceId === binding.dataSourceId)
        : [];
      savedFilterPreds = savedFilterPredicates(rawSaved);
    }
    const download = request.download === true;
    if (download) widget = widgetForDownload(widget);

    const interaction = sanitizeInteraction(request.interaction, widget.id, binding.dataSourceId, mayFilter, isEditor ? null : report);

    // A browser-sent "today" would let a viewer slide a saved "last 7 days" to any week in the past.
    const today = isEditor && typeof request.today === "string" && isIsoDate(request.today)
      ? request.today
      : todayIso(opts.now, calendar.timeZone);

    // Viewer-sent anchors one day apart would force daily buckets over years of data.
    const dateAnchors = isEditor ? request.anchors : opts.resolvedAnchors;
    const anchors = {
      today,
      calendar,
      ...(namedPeriods !== undefined && { namedPeriods }),
      ...(dateAnchors?.earliestDate !== undefined && { earliestDate: dateAnchors.earliestDate }),
      ...(dateAnchors?.latestDate !== undefined && { latestDate: dateAnchors.latestDate }),
    };

    const bundle = buildChartQueryBundle(widget, source, interaction, anchors, savedFilterPreds);
    if (!bundle.queries) {
      return {
        kind: "widget",
        queries: {},
        comparisonStatus: bundle.comparisonStatus,
        ...(bundle.sparklineMeta && { sparklineMeta: bundle.sparklineMeta }),
        hasRowCountColumn: false,
      };
    }
    if (download) {
      return { kind: "widget", queries: { main: bundle.queries.main }, comparisonStatus: bundle.comparisonStatus, hasRowCountColumn: false };
    }

    // Must be byte-for-byte identical to the viewer's `kind: "range"` query for this scorecard, so it reuses the
    // browser's range lookup from the cache or the remembered bounds.
    const anchorSql = !isEditor && bundle.anchorFieldId
      ? buildRangeQuery({ fieldId: bundle.anchorFieldId }, source, [...savedFilterPreds, ...widget.query.filters])
      : undefined;

    let selected: Partial<ChartQueryBundle<string>>;
    let rowCountSql: string | undefined;
    let hasRowCountColumn = false;

    if (request.onlyKeys && request.onlyKeys.length > 0) {
      selected = {};
      for (const key of request.onlyKeys) {
        if (!VALID_CHART_KEYS.has(key)) throw new SpecError(`Invalid onlyKeys entry "${String(key)}".`, 400, "invalid_spec");
        const sql = bundle.queries[key];
        if (sql !== undefined) selected[key] = sql;
      }
      if (selected.main !== undefined && bundle.queries.rowCount !== undefined) {
        hasRowCountColumn = true;
        if (!request.onlyKeys.includes("rowCount")) rowCountSql = bundle.queries.rowCount;
      }
    } else {
      const { rowCount, ...rest } = bundle.queries;
      selected = rest;
      if (rowCount !== undefined) {
        hasRowCountColumn = true;
        rowCountSql = rowCount;
      }
    }

    return {
      kind: "widget",
      queries: selected,
      comparisonStatus: bundle.comparisonStatus,
      ...(bundle.sparklineMeta && { sparklineMeta: bundle.sparklineMeta }),
      ...(rowCountSql && { rowCountSql }),
      ...(anchorSql && { anchorSql }),
      hasRowCountColumn,
    };
  }

  if (request.kind === "controlOptions") {
    let widget: DataWidget;
    let savedFilterPreds: SavedFilterPredicate[];

    if (!isEditor) {
      if (typeof request.widgetId !== "string" || !request.widgetId) {
        throw new SpecError("widgetId is required.", 400, "invalid_spec");
      }
      const found = findDataWidget(report, request.widgetId);
      if (!found || found.widget.dataSourceId !== binding.dataSourceId || !isControlType(found.widget.type)) {
        throw new SpecError("Control not found.", 404, "invalid_spec");
      }
      widget = found.widget;
      savedFilterPreds = savedFilterPredicates(appliedFilters(report, shownPageId(report, found, request.pageId), widget));
    } else {
      if (!isDataWidget(request.widget) || request.widget.dataSourceId !== binding.dataSourceId) {
        throw new SpecError("Invalid control specification.", 400, "invalid_spec");
      }
      widget = request.widget;
      const rawSaved = Array.isArray(request.savedFilters)
        ? request.savedFilters.filter((sf) => sf && sf.dataSourceId === binding.dataSourceId)
        : [];
      savedFilterPreds = savedFilterPredicates(rawSaved);
    }

    const filters = sanitizeFilterState(request.filters, binding.dataSourceId, mayFilter, isEditor ? null : report);
    return {
      kind: "single",
      sql: planControlQuery(widget, source, filters, savedFilterPreds),
    };
  }

  let dim: DimensionRef = request.dimension;
  if (!dim || typeof dim.fieldId !== "string" || !validFieldIds.has(dim.fieldId)) {
    throw new SpecError("Unknown or invalid dimension field.", 400, "invalid_spec");
  }

  let basePredicates: FilterPredicate[];
  let allowDynamicFilters = true;
  if (!isEditor) {
    if (request.kind === "distinctValues") {
      throw new SpecError("Not available on a view link.", 403, "no_access");
    }
    const widgetId = "widgetId" in request ? request.widgetId : undefined;
    if (typeof widgetId !== "string" || !widgetId) {
      throw new SpecError("widgetId is required.", 400, "invalid_spec");
    }
    const found = findDataWidget(report, widgetId);
    if (!found || found.widget.dataSourceId !== binding.dataSourceId) {
      throw new SpecError("Widget not found.", 404, "invalid_spec");
    }
    const allowed = viewerDimensionOf(found.widget, savedDs!, request.kind);
    if (!allowed || allowed.fieldId !== dim.fieldId) {
      throw new SpecError("Field is not referenced by this widget.", 403, "no_access");
    }
    // The saved granularity: never a finer bucket than the control lists.
    dim = allowed;
    basePredicates = [
      ...savedFilterPredicates(appliedFilters(report, shownPageId(report, found, "pageId" in request ? request.pageId : undefined), found.widget)),
      ...found.widget.query.filters,
    ];
    if (request.kind === "range" || (request.kind === "optionsSearch" && found.widget.cascadeOptions === false)) {
      allowDynamicFilters = false;
    }
  } else {
    const rawSaved = Array.isArray(request.savedFilters)
      ? request.savedFilters.filter((sf) => sf && sf.dataSourceId === binding.dataSourceId)
      : [];
    basePredicates = savedFilterPredicates(rawSaved);
  }

  const dynamicClauses = allowDynamicFilters ? sanitizeFilterClauses(request.filters, mayFilter) : [];
  const predicates: FilterPredicate[] = [...basePredicates, ...dynamicClauses];

  if (request.kind === "range") {
    return { kind: "single", sql: buildRangeQuery(dim, source, predicates) };
  }
  if (request.kind === "optionsSearch") {
    if (typeof request.search !== "string") throw new SpecError("search must be a string.", 400, "invalid_spec");
    return {
      kind: "single",
      sql: buildOptionsSearchQuery(dim, source, request.search, clampLimit(request.limit), predicates),
    };
  }
  if (request.kind === "distinctValues") {
    return {
      kind: "single",
      sql: buildDistinctValuesQuery(dim, source, predicates, clampLimit(request.limit, isEditor ? EDITOR_VALUES_LIMIT : OPTION_LIMIT)),
    };
  }
  throw new SpecError("Unsupported query kind.", 400, "invalid_spec");
}

const clearableError = (binding: LiveBinding) =>
  binding.lastErrorReason === "no_access" || binding.lastErrorReason === "not_found" || binding.lastErrorReason === "not_editor";

function rateLimitedResponse(retryAfterSeconds: number): LiveServiceResponse {
  return {
    status: 429,
    body: { status: "error", error: "Too many queries right now. Please wait a moment and try again.", code: "rate_limited" },
    retryAfterSeconds,
  };
}

export function createLiveService(deps: LiveServiceDeps): LiveService {
  const { db, rateLimiter, log } = deps;
  const nowFn = deps.now ?? (() => new Date());
  const inFlightWaitMs = deps.inFlightWaitMs ?? DEFAULT_IN_FLIGHT_WAIT_MS;
  const jobs = new Map<string, PendingJob>();
  const executions = new Map<string, Execution>();
  /** Statements whose `jobs.query` call is under way, so a second identical miss waits for it instead. */
  const starting = new Map<string, { outcome: Promise<StartOutcome>; signal: AbortSignal | undefined }>();
  const recentBounds = new Map<string, { result: QueryResult; atMs: number }>();

  function boundsKeyOf({ binding, runKey }: LiveTarget, sql: string): string {
    return [binding.reportId, binding.dataSourceId, binding.revision, runKey, hashLiveSql(sql)].join("\u0000");
  }

  function rememberBounds(key: string, result: QueryResult): void {
    recentBounds.delete(key);
    recentBounds.set(key, { result, atMs: nowFn().getTime() });
    while (recentBounds.size > RECENT_BOUNDS_MAX) recentBounds.delete(recentBounds.keys().next().value!);
  }

  function recalledBounds(key: string): QueryResult | null {
    const hit = recentBounds.get(key);
    if (!hit) return null;
    if (nowFn().getTime() - hit.atMs > RECENT_BOUNDS_MS) {
      recentBounds.delete(key);
      return null;
    }
    return hit.result;
  }

  function readySingle(job: Parameters<typeof buildReadyResponse>[0] & { boundsKey?: string }): LiveServiceResponse {
    if (job.boundsKey) {
      const slot = job.slots.get("single");
      if (slot?.status === "ready") rememberBounds(job.boundsKey, slot.result);
    }
    return buildReadyResponse(job);
  }

  /** A caller that starts slow queries and walks away must not hold the binding's in-flight slots. */
  function sweepExpiredJobs(): void {
    const nowMs = nowFn().getTime();
    for (const [jobId, job] of jobs) {
      if (job.expiresAtMs <= nowMs || nowMs - job.lastPolledAtMs >= JOB_ABANDONED_MS) {
        jobs.delete(jobId);
        void cancelSlotsBestEffort(job.slots.values());
      }
    }
    if (jobs.size === 0 && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  /** A timer, so abandoned jobs are cancelled even when no other request arrives. */
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  function addJob(job: PendingJob): void {
    jobs.set(job.jobId, job);
    if (sweepTimer) return;
    sweepTimer = setInterval(sweepExpiredJobs, JOB_SWEEP_INTERVAL_MS);
    (sweepTimer as { unref?: () => void }).unref?.();
  }

  function settleExecution(exec: Execution, outcome: NonNullable<Execution["outcome"]>): boolean {
    if (exec.outcome) return false;
    exec.outcome = outcome;
    if (executions.get(exec.key) === exec) executions.delete(exec.key);
    exec.release();
    return true;
  }

  function cancelExecution(exec: Execution): Promise<void> {
    return exec.handle.cancel().catch(() => undefined);
  }

  /** The last hold on an unfinished execution cancels its statement. */
  function dropSlot(slot: PendingSlot): Promise<void> {
    if (slot.dropped) return Promise.resolve();
    slot.dropped = true;
    const exec = slot.exec;
    if (slot.starter) exec.releaseStarterViewer();
    exec.refs -= 1;
    if (exec.refs > 0 || exec.outcome) return Promise.resolve();
    settleExecution(exec, { ok: false, error: new SpecError("Query cancelled.", 404, "job_not_found") });
    return cancelExecution(exec);
  }

  async function cancelSlotsBestEffort(slots: Iterable<JobSlot>): Promise<void> {
    const drops: Promise<void>[] = [];
    for (const slot of slots) if (slot.status === "pending") drops.push(dropSlot(slot));
    await Promise.all(drops);
  }

  function holdExecution(exec: Execution): PendingSlot {
    exec.refs += 1;
    return { status: "pending", exec, dropped: false };
  }

  /** Concurrent callers share one poll. */
  function pollExecution(exec: Execution): Promise<void> {
    if (exec.outcome) return Promise.resolve();
    exec.polling ??= (async () => {
      try {
        const polled = await exec.handle.poll();
        if (polled.status !== "ready") return;
        if (!settleExecution(exec, { ok: true, result: polled.result })) return;
        if (exec.cacheTarget.freshnessSeconds > 0) {
          await exec.backend
            .putCached({ ...exec.cacheTarget, sqlHash: exec.sqlHash, result: polled.result, bytesProcessed: polled.bytesProcessed }, nowFn())
            .catch(() => undefined);
        }
      } catch (err) {
        if (settleExecution(exec, { ok: false, error: err })) void cancelExecution(exec);
      } finally {
        exec.polling = null;
      }
    })();
    return exec.polling;
  }

  async function pollSlot(slot: PendingSlot): Promise<QueryResult | null> {
    await pollExecution(slot.exec);
    const outcome = slot.exec.outcome;
    if (!outcome) return null;
    void dropSlot(slot);
    if (!outcome.ok) throw outcome.error;
    return outcome.result;
  }

  async function ownerStillEdits({ credentialOwner, reportId }: LiveBinding, workspaceId: string): Promise<boolean> {
    return credentialOwner === null || credentialStillEdits(db, deps.editAccess, { credentialOwner, reportId, workspaceId });
  }

  type ExecCtx = {
    backend: LiveBackend;
    target: LiveTarget;
    bypassCache: boolean;
    viewLinkKey?: string;
    ownerStillEdits?: () => Promise<boolean>;
    signal?: AbortSignal;
  };
  type StartOutcome =
    | { kind: "ready"; result: QueryResult }
    | { kind: "pending"; exec: Execution }
    | { kind: "rate_limited"; retryAfterSeconds: number };

  async function startExecution(sql: string, sqlHash: string, key: string, ctx: ExecCtx): Promise<StartOutcome> {
    const { binding } = ctx.target;
    const acquired = await (ctx.backend.rateLimiter ?? rateLimiter).acquireWaiting(
      { bindingKey: `${binding.reportId}:${binding.dataSourceId}`, ...(ctx.viewLinkKey && { viewLinkKey: ctx.viewLinkKey }) },
      inFlightWaitMs,
    );
    if (!acquired.ok) return { kind: "rate_limited", retryAfterSeconds: acquired.retryAfterSeconds };
    const cacheTarget = {
      reportId: binding.reportId,
      dataSourceId: binding.dataSourceId,
      bindingRevision: binding.revision,
      freshnessSeconds: binding.freshnessSeconds,
    };
    try {
      const started = await ctx.target.run(sql, ctx.signal);
      if (started.status === "ready") {
        acquired.release();
        if (cacheTarget.freshnessSeconds > 0) {
          await ctx.backend
            .putCached({ ...cacheTarget, sqlHash, result: started.result, bytesProcessed: started.bytesProcessed }, nowFn())
            .catch(() => undefined);
        }
        return { kind: "ready", result: started.result };
      }
      const exec: Execution = {
        key,
        sqlHash,
        backend: ctx.backend,
        handle: started.handle,
        cacheTarget,
        // Counted from the start, so nobody can cancel it before the starter's continuation runs.
        refs: 1,
        release: acquired.release,
        releaseStarterViewer: acquired.releaseViewer,
        polling: null,
      };
      executions.set(key, exec);
      return { kind: "pending", exec };
    } catch (err) {
      acquired.release();
      throw err;
    }
  }

  /** `led`: this caller owns the new execution's first hold. A joiner takes its own hold when the start settles. */
  async function startOrJoin(sql: string, sqlHash: string, key: string, ctx: ExecCtx): Promise<{ outcome: StartOutcome; led: boolean }> {
    const existing = starting.get(key);
    if (existing) {
      const joined = await existing.outcome.catch((error: unknown) => {
        // Its starter left and stopped it, so this caller starts its own.
        if (existing.signal?.aborted) return null;
        throw error;
      });
      if (joined) return { outcome: joined, led: false };
      return startOrJoin(sql, sqlHash, key, ctx);
    }
    const start = { outcome: startExecution(sql, sqlHash, key, ctx), signal: ctx.signal };
    starting.set(key, start);
    const done = () => {
      if (starting.get(key) === start) starting.delete(key);
    };
    start.outcome.then(done, done);
    return { outcome: await start.outcome, led: true };
  }

  async function startOneSql(
    sql: string,
    ctx: ExecCtx,
  ): Promise<{ ok: true; slot: JobSlot } | { ok: false; rateLimited: { retryAfterSeconds: number } }> {
    const sqlHash = hashLiveSql(sql);
    const { binding } = ctx.target;
    if (!ctx.bypassCache && binding.freshnessSeconds > 0) {
      const cached = await ctx.backend.getCached(
        {
          reportId: binding.reportId,
          dataSourceId: binding.dataSourceId,
          bindingRevision: binding.revision,
          sqlHash,
          freshnessSeconds: binding.freshnessSeconds,
        },
        nowFn(),
      );
      if (cached) return { ok: true, slot: { status: "ready", result: cached, cached: true } };
    }

    if (ctx.ownerStillEdits && !(await ctx.ownerStillEdits())) throw new OwnerCannotEdit();

    const key = [binding.reportId, binding.dataSourceId, binding.revision, ctx.target.runKey, sqlHash].join("\u0000");
    const running = executions.get(key);
    if (running && !running.outcome) return { ok: true, slot: holdExecution(running) };

    let { outcome, led } = await startOrJoin(sql, sqlHash, key, ctx);
    // Joined someone else's start that their own budget refused, or that they dropped before this caller got its
    // hold: start it again under this caller's budget.
    const lostJoin =
      outcome.kind === "rate_limited" || (outcome.kind === "pending" && outcome.exec.outcome !== undefined && !outcome.exec.outcome.ok);
    if (!led && lostJoin) ({ outcome, led } = await startOrJoin(sql, sqlHash, key, ctx));
    switch (outcome.kind) {
      case "ready":
        return { ok: true, slot: { status: "ready", result: outcome.result, cached: false } };
      case "rate_limited":
        return { ok: false, rateLimited: { retryAfterSeconds: outcome.retryAfterSeconds } };
      case "pending":
        if (led) return { ok: true, slot: { status: "pending", exec: outcome.exec, dropped: false, starter: true } };
        if (outcome.exec.outcome?.ok) return { ok: true, slot: { status: "ready", result: outcome.exec.outcome.result, cached: false } };
        if (outcome.exec.outcome) throw outcome.exec.outcome.error;
        return { ok: true, slot: holdExecution(outcome.exec) };
    }
  }

  function buildReadyResponse(job: Pick<PendingJob, "kind" | "comparisonStatus" | "sparklineMeta" | "hasRowCountColumn" | "slots">): LiveServiceResponse {
    let allCached = true;
    for (const slot of job.slots.values()) {
      if (slot.status !== "ready") throw new Error("buildReadyResponse called with pending slot");
      if (!slot.cached) allCached = false;
    }

    if (job.kind === "single") {
      const slot = job.slots.get("single") as ReadySlot | undefined;
      return {
        status: 200,
        body: {
          status: "ready",
          result: slot?.result ?? { columns: [], rows: [] },
          cached: allCached,
        },
      };
    }

    const results: Partial<ChartQueryBundle<QueryResult>> = {};
    for (const [key, slot] of job.slots) {
      const ready = slot as ReadySlot;
      if (key === "main" && job.hasRowCountColumn) {
        const split = splitRowCount(ready.result);
        results.main = split.main;
        if (split.rowCount && !job.slots.has("rowCount")) results.rowCount = split.rowCount;
      } else {
        results[key as ChartQueryKey] = ready.result;
      }
    }

    return {
      status: 200,
      body: {
        status: "ready",
        results,
        ...(job.comparisonStatus && { comparisonStatus: job.comparisonStatus }),
        ...(job.sparklineMeta && { sparklineMeta: job.sparklineMeta }),
        cached: allCached,
      },
    };
  }

  async function maybeRecordBindingError(backend: LiveBackend, binding: Pick<LiveBinding, "reportId" | "dataSourceId">, error: unknown): Promise<void> {
    const reason = error instanceof OwnerCannotEdit ? "not_editor" : backend.brokenReason(error);
    if (reason) await backend.recordError(binding.reportId, binding.dataSourceId, reason, nowFn()).catch(() => undefined);
  }

  /**
   * A cancel, sweep or error can drop the job during any await, so after each one it checks the job is still live and,
   * if not, drops whatever it started instead of leaking its slot.
   */
  async function pollJobOnce(jobId: string, job: PendingJob): Promise<LiveServiceResponse> {
    const live = () => jobs.get(jobId) === job;
    try {
      const pending = [...job.slots].filter((entry): entry is [string, PendingSlot] => entry[1].status === "pending");
      const polled = await Promise.all(pending.map(async ([key, slot]) => [key, await pollSlot(slot)] as const));
      if (!live()) return JOB_NOT_FOUND;
      for (const [key, result] of polled) {
        if (result) job.slots.set(key, { status: "ready", result, cached: false });
      }

      if (job.kind === "widget" && job.rowCountSql && !job.slots.has("rowCount")) {
        const mainSlot = job.slots.get("main");
        if (mainSlot?.status === "ready" && !splitRowCount(mainSlot.result).rowCount) {
          const rc = await startOneSql(job.rowCountSql, {
            backend: job.backend,
            target: job.target,
            bypassCache: false,
            ...(job.viewLinkKey && { viewLinkKey: job.viewLinkKey }),
            ownerStillEdits: () => ownerStillEdits(job.target.binding, job.workspaceId),
          });
          if (!live()) {
            if (rc.ok) await cancelSlotsBestEffort([rc.slot]);
            return JOB_NOT_FOUND;
          }
          if (!rc.ok) {
            jobs.delete(jobId);
            await cancelSlotsBestEffort(job.slots.values());
            return rateLimitedResponse(rc.rateLimited.retryAfterSeconds);
          }
          const previous = job.slots.get("rowCount");
          if (previous) await cancelSlotsBestEffort([previous]);
          job.slots.set("rowCount", rc.slot);
        }
      }
    } catch (err) {
      if (live()) jobs.delete(jobId);
      await cancelSlotsBestEffort(job.slots.values());
      await maybeRecordBindingError(job.backend, job, err);
      return errorResponse(err, job.backend, job.isEditor, log, "poll");
    }

    if ([...job.slots.values()].some((slot) => slot.status === "pending")) {
      return { status: 200, body: { status: "pending", pollAfterMs: DEFAULT_POLL_AFTER_MS } };
    }
    jobs.delete(jobId);
    return readySingle(job);
  }

  return {
    async executeQuery(reportId, request, caller, signal) {
      sweepExpiredJobs();
      if (!request || typeof request !== "object" || typeof request.dataSourceId !== "string" || !request.dataSourceId) {
        return { status: 400, body: { status: "error", error: "Invalid query request.", code: "invalid_spec" } };
      }

      const reportRow = await db.selectFrom("reports").select(["json", "workspace_id"]).where("id", "=", reportId).executeTakeFirst();
      if (!reportRow) {
        return { status: 404, body: { status: "error", error: "Report not found.", code: "invalid_spec" } };
      }
      const versionId = caller.isEditor && typeof request.versionId === "string" ? request.versionId : undefined;
      const versionRow = versionId !== undefined
        ? await db.selectFrom("report_versions").select("json").where("id", "=", versionId).where("report_id", "=", reportId).executeTakeFirst()
        : undefined;
      if (versionId !== undefined && !versionRow) {
        return { status: 404, body: { status: "error", error: "This version no longer exists.", code: "invalid_spec" } };
      }
      const parsedReport = parseReport((versionRow ?? reportRow).json);
      if (!parsedReport.ok) {
        return { status: 500, body: { status: "error", error: "Saved report could not be read.", code: "invalid_spec" } };
      }

      let draft: SourceDraft | null = null;
      if (caller.isEditor) {
        const fields = checkedFields(request.fields);
        if (fields === null) return { status: 400, body: { status: "error", error: "Invalid fields.", code: "invalid_spec" } };
        draft = { ...(fields && { fields }), ...(typeof request.snapshot === "string" && { snapshot: request.snapshot }) };
      }
      let found: { backend: LiveBackend; target: LiveTarget } | null = null;
      const saved = parsedReport.report.dataSources.find((source) => source.id === request.dataSourceId);
      for (const backend of deps.backends) {
        // A binding can outlive the kind of source it was made for, and a viewer gets only what the report shows now.
        if (!caller.isEditor && saved && !backend.serves(saved)) continue;
        const target = await backend.find(reportId, request.dataSourceId, { report: parsedReport.report, workspaceId: reportRow.workspace_id }, draft);
        if (target) {
          found = { backend, target };
          break;
        }
      }
      if (!found) {
        return {
          status: 404,
          body: {
            status: "error",
            error: caller.isEditor
              ? "This data source isn't connected on the server. Reconnect it to run queries."
              : "This data source is currently unavailable.",
            code: "no_access",
          },
        };
      }
      const { backend, target } = found;
      const { binding } = target;
      const refused = backend.refuse?.(binding, caller.isEditor);
      if (refused) return refused;

      const now = nowFn();
      let plan: CompiledPlan;
      try {
        plan = compileRequest(request, target, backend.dialect, parsedReport.report, caller.isEditor, { now });
      } catch (err) {
        return errorResponse(err, backend, caller.isEditor, log, "compile");
      }

      if (plan.kind === "single" && plan.sql === null) {
        return { status: 200, body: { status: "ready", result: { columns: [], rows: [] }, cached: true } };
      }

      const bypassCache = caller.isEditor && request.bypassCache === true;
      let ownerEditCheck: Promise<boolean> | null = null;
      const execCtx: ExecCtx = {
        backend,
        target,
        bypassCache,
        viewLinkKey: caller.viewLinkKey,
        signal,
        ownerStillEdits: () =>
          (ownerEditCheck ??= ownerStillEdits(binding, reportRow.workspace_id)),
      };

      let anchorReachedSource = false;
      if (
        !caller.isEditor &&
        request.kind === "widget" &&
        request.anchors &&
        typeof request.anchors === "object" &&
        plan.kind === "widget" &&
        plan.anchorSql
      ) {
        let anchorResult: Awaited<ReturnType<typeof startOneSql>>;
        const anchorKey = boundsKeyOf(target, plan.anchorSql);
        const recalled = recalledBounds(anchorKey);
        try {
          anchorResult = recalled
            ? { ok: true, slot: { status: "ready", result: recalled, cached: true } }
            : await startOneSql(plan.anchorSql, execCtx);
        } catch (err) {
          await maybeRecordBindingError(backend, binding, err);
          return errorResponse(err, backend, caller.isEditor, log, "query");
        }
        if (!anchorResult.ok) return rateLimitedResponse(anchorResult.rateLimited.retryAfterSeconds);
        if (anchorResult.slot.status === "ready") {
          anchorReachedSource = !anchorResult.slot.cached;
          if (!recalled) rememberBounds(anchorKey, anchorResult.slot.result);
          const row = anchorResult.slot.result.rows[0];
          const resolvedAnchors = {
            earliestDate: toIsoDate(row?.[0]),
            latestDate: toIsoDate(row?.[1]),
          };
          try {
            plan = compileRequest(request, target, backend.dialect, parsedReport.report, caller.isEditor, { now, resolvedAnchors });
          } catch (err) {
            return errorResponse(err, backend, caller.isEditor, log, "compile");
          }
        } else {
          await dropSlot(anchorResult.slot);
        }
      }

      if (plan.kind === "widget" && Object.keys(plan.queries).length === 0) {
        if (anchorReachedSource && clearableError(binding)) {
          await backend.clearError(reportId, binding.dataSourceId, nowFn()).catch(() => undefined);
        }
        return {
          status: 200,
          body: {
            status: "ready",
            results: {},
            comparisonStatus: plan.comparisonStatus,
            ...(plan.sparklineMeta && { sparklineMeta: plan.sparklineMeta }),
            cached: !anchorReachedSource,
          },
        };
      }

      const boundsKey =
        !caller.isEditor && request.kind === "range" && plan.kind === "single" && plan.sql
          ? boundsKeyOf(target, plan.sql)
          : undefined;
      const entries: [string, string][] =
        plan.kind === "single"
          ? [["single", plan.sql!]]
          : Object.entries(plan.queries).filter((e): e is [string, string] => typeof e[1] === "string");

      const slots = new Map<string, JobSlot>();
      try {
        // Started together: each may wait for its first answer (BigQuery's `timeoutMs`, Postgres's start wait).
        const settled = await Promise.allSettled(entries.map(([, sql]) => startOneSql(sql, execCtx)));
        let rateLimited: { retryAfterSeconds: number } | null = null;
        let failure: { error: unknown } | null = null;
        settled.forEach((outcome, i) => {
          if (outcome.status === "rejected") failure ??= { error: outcome.reason };
          else if (!outcome.value.ok) rateLimited ??= outcome.value.rateLimited;
          else slots.set(entries[i]![0], outcome.value.slot);
        });
        if (failure) throw (failure as { error: unknown }).error;
        if (rateLimited) {
          await cancelSlotsBestEffort(slots.values());
          return rateLimitedResponse((rateLimited as { retryAfterSeconds: number }).retryAfterSeconds);
        }

        if (plan.kind === "widget" && plan.rowCountSql && !slots.has("rowCount")) {
          const mainSlot = slots.get("main");
          if (mainSlot?.status === "ready") {
            const split = splitRowCount(mainSlot.result);
            if (!split.rowCount) {
              const rc = await startOneSql(plan.rowCountSql, execCtx);
              if (!rc.ok) {
                await cancelSlotsBestEffort(slots.values());
                return rateLimitedResponse(rc.rateLimited.retryAfterSeconds);
              }
              slots.set("rowCount", rc.slot);
            }
          }
        }
      } catch (err) {
        await cancelSlotsBestEffort(slots.values());
        await maybeRecordBindingError(backend, binding, err);
        return errorResponse(err, backend, caller.isEditor, log, "query");
      }

      const reachedSource = anchorReachedSource || [...slots.values()].some((slot) => slot.status === "pending" || !slot.cached);
      if (reachedSource && clearableError(binding)) {
        await backend.clearError(reportId, binding.dataSourceId, nowFn()).catch(() => undefined);
      }

      const hasPending = [...slots.values()].some((slot) => slot.status === "pending");
      if (!hasPending) {
        return readySingle({
          kind: plan.kind,
          comparisonStatus: plan.kind === "widget" ? plan.comparisonStatus : undefined,
          sparklineMeta: plan.kind === "widget" ? plan.sparklineMeta : undefined,
          hasRowCountColumn: plan.kind === "widget" ? plan.hasRowCountColumn : false,
          slots,
          ...(boundsKey && { boundsKey }),
        });
      }

      const jobId = randomBytes(16).toString("hex");
      addJob({
        jobId,
        reportId,
        dataSourceId: binding.dataSourceId,
        backend,
        target,
        callerKey: caller.callerKey,
        isEditor: caller.isEditor,
        viewLinkKey: caller.viewLinkKey,
        kind: plan.kind,
        comparisonStatus: plan.kind === "widget" ? plan.comparisonStatus : undefined,
        sparklineMeta: plan.kind === "widget" ? plan.sparklineMeta : undefined,
        rowCountSql: plan.kind === "widget" ? plan.rowCountSql : undefined,
        ...(boundsKey && { boundsKey }),
        workspaceId: reportRow.workspace_id,
        hasRowCountColumn: plan.kind === "widget" ? plan.hasRowCountColumn : false,
        expiresAtMs: nowFn().getTime() + JOB_TTL_MS,
        lastPolledAtMs: nowFn().getTime(),
        busy: false,
        slots,
      });

      return {
        status: 202,
        body: { status: "pending", jobId, pollAfterMs: DEFAULT_POLL_AFTER_MS },
      };
    },

    async pollJob(reportId, jobId, caller) {
      sweepExpiredJobs();
      const job = jobs.get(jobId);
      if (!job || job.reportId !== reportId || job.callerKey !== caller.callerKey) return JOB_NOT_FOUND;
      job.lastPolledAtMs = nowFn().getTime();
      if (job.busy) return { status: 200, body: { status: "pending", pollAfterMs: DEFAULT_POLL_AFTER_MS } };
      job.busy = true;
      try {
        return await pollJobOnce(jobId, job);
      } finally {
        job.busy = false;
      }
    },

    async cancelJob(reportId, jobId, caller) {
      sweepExpiredJobs();
      const job = jobs.get(jobId);
      if (!job || job.reportId !== reportId || job.callerKey !== caller.callerKey) return;
      jobs.delete(jobId);
      await cancelSlotsBestEffort(job.slots.values());
    },

    pendingJobCount() {
      sweepExpiredJobs();
      return jobs.size;
    },
  };
}
