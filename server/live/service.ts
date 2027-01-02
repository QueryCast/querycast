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
import { drillLevels, filterAppliesToWidget } from "../../src/query/effectiveSpec";
import { isIsoDate, resolveCalendar, todayIso, toIsoDate } from "../../src/query/calendar";
import type { ComparisonStatus } from "../../src/query/comparisonSpec";
import { booleanColumns, readBooleans } from "../../src/query/booleans";
import type { SqlDialect } from "../../src/query/dialect";
import { DialectError } from "../../src/query/dialectError";
import { rawValueSlot } from "../../src/query/histogramQuery";
import { isControlType } from "../../src/query/interaction";
import { dateRangeField } from "../../src/query/widgetDateRange";
import {
  type ChartQueryKey,
  type LiveBatchItemRequest,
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
import { keeperOf } from "../sources/links";
import { hashLiveSql, type CachedLiveEntry } from "./cache";
import { coalesceLiveSql, type CoalescedPlan, type CoalesceOptions } from "./coalesce";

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
  /** Present when the request already authenticated a signed-in user and authorised edit access. */
  userId?: string;
  email?: string;
  bypassCache?: boolean;
  viewLinkKey?: string;
};

export type PrefetchedReport = {
  workspaceId: string;
  json: string;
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
  /** The document that keeps the source, which for a saved one is not the report asking. */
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
  /** Folds compatible simple aggregate statements within one request or batch into fewer warehouse scans. */
  readonly coalesce?: CoalesceOptions;
  /** Replaces the shared limits for a source whose queries cost nothing per statement. */
  readonly rateLimiter?: BigQueryRateLimiter;
  readonly bindingOnly?: boolean;
  /** `draft` is `null` for a viewer. */
  find(reportId: string, dataSourceId: string, saved: SavedReport, draft: SourceDraft | null): Promise<LiveTarget | null>;
  /** A refusal before anything runs, such as a connection whose account was replaced. */
  refuse?(binding: LiveBinding, isEditor: boolean): LiveServiceResponse | null;
  getCached(key: LiveCacheKey, now: Date): Promise<QueryResult | null>;
  getCachedMany?(key: LiveCacheManyKey, now: Date): Promise<Map<string, CachedLiveEntry>>;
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
export type LiveCacheManyKey = {
  reportId: string;
  dataSourceId: string;
  bindingRevision: number;
  sqlHashes: readonly string[];
  freshnessSeconds: number;
};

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
  starterRefs: number;
  release: () => void;
  /** Called when the starter drops its hold while others still share the job. */
  releaseStarterViewer: () => void;
  outcome?: { ok: true; result: QueryResult } | { ok: false; error: unknown };
  polling: Promise<void> | null;
  /** Custom caching hook for coalesced executions that split into multiple original SQL entries. */
  onReady?: (result: QueryResult, bytesProcessed: number | null) => Promise<void>;
};
/**
 * Dropping the starter's hold also frees its per-viewer in-flight share, so a viewer who cancels isn't held at its cap
 * by others' polls.
 */
type PendingSlot = {
  status: "pending";
  exec: Execution;
  dropped: boolean;
  starter?: boolean;
  /** Extracts one original statement's result when sharing a coalesced execution. */
  extract?: (result: QueryResult) => QueryResult;
  /** Unmerged statement to retry if a coalesced execution fails on poll with bytes_limit or invalid_spec. */
  fallbackSql?: string;
};
type JobSlot = ReadySlot | PendingSlot;

type PendingJob = {
  jobId: string;
  reportId: string;
  dataSourceId: string;
  backend: LiveBackend;
  target: LiveTarget;
  savedReport: SavedReport;
  draft: SourceDraft | null;
  callerKey: string;
  isEditor: boolean;
  bypassCache?: boolean;
  viewLinkKey?: string;
  kind: "widget" | "single";
  boundsKey?: string;
  comparisonStatus?: ComparisonStatus;
  sparklineMeta?: SparklineMeta;
  rowCountSql?: string;
  /** To re-check the owner still edits before the row-count fallback starts a query. */
  workspaceId: string;
  hasRowCountColumn: boolean;
  /** Result columns to read as true or false. */
  booleans: readonly string[];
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
  /** Optional set tracking background DB cache writes so callers (tests/shutdown) can drain them. */
  liveCacheWrites?: Set<Promise<unknown>>;
};

export class OwnerCannotEdit extends Error {
  constructor() {
    super("The account that connected this table can no longer edit this report.");
    this.name = "OwnerCannotEdit";
  }
}

export type LiveService = {
  executeQuery(
    reportId: string,
    request: LiveQueryRequest,
    caller: LiveCaller,
    signal?: AbortSignal,
    prefetchedReport?: PrefetchedReport,
  ): Promise<LiveServiceResponse>;
  executeBatch(
    reportId: string,
    items: readonly LiveBatchItemRequest[],
    caller: LiveCaller,
    onItem: (id: string, response: LiveServiceResponse) => void,
    signal?: AbortSignal,
    prefetchedReport?: PrefetchedReport,
  ): Promise<void>;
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

function controlAppliesToWidget(control: DataWidget, target: Pick<DataWidget, "id" | "dataSourceId">): boolean {
  if (control.type === "parameter") return false;
  return filterAppliesToWidget(
    { dataSourceId: control.dataSourceId, sourceWidgetId: control.id, targetWidgetIds: control.targetWidgetIds },
    target,
  );
}

/**
 * Only the filters the viewer UI can send: values at a date level a chart, control or drill level uses, text from an
 * input, and ranges from a range control. Anything finer would let a view link split up what the report only shows
 * aggregated (one day of a yearly total, each salary behind a SUM). A histogram's or box plot's value field is raw
 * values, so it only counts when another widget shows it. Controls limited to other widgets never contribute.
 */
function viewerFilters(
  report: Report,
  dataSourceId: string,
  fields: readonly Field[],
  target: Pick<DataWidget, "id" | "dataSourceId">,
): MayFilter {
  const types = new Map(fields.map((f) => [f.id, f.type]));
  const level = (dim: DimensionRef) => `${(types.get(dim.fieldId) === "date" && dim.granularity) || ""}:${dim.fieldId}`;
  const allowed: Record<FilterClause["kind"], Set<string>> = { in: new Set(), contains: new Set(), range: new Set() };
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (!isDataWidget(widget) || widget.dataSourceId !== dataSourceId) continue;
      if (isControlType(widget.type) && !controlAppliesToWidget(widget, target)) continue;
      const [first] = widget.query.dimensions;
      if (first && RANGE_CONTROL_TYPES.has(widget.type)) allowed.range.add(first.fieldId);
      else if (first && widget.type === "input") allowed.contains.add(first.fieldId);
      else {
        const rawSlot = rawValueSlot(widget.type);
        const dims = widget.query.dimensions.filter((_, i) => i !== rawSlot);
        for (const dim of [...dims, ...(drillLevels(widget) ?? [])]) allowed.in.add(level(dim));
      }
    }
  }
  return ({ kind, dimension }) => types.has(dimension.fieldId) && allowed[kind].has(kind === "in" ? level(dimension) : dimension.fieldId);
}

/**
 * A range keyed by its own source widget acts as a date-range control and replaces a chart's saved date range, so it
 * must come from a saved date-range or slider control on that field. A saved control limited to other widgets can never
 * filter this target.
 */
function viewerSourceWidgetOk(
  report: Report,
  dataSourceId: string,
  key: string,
  sourceWidgetId: string,
  clauses: readonly FilterClause[],
  target: Pick<DataWidget, "id" | "dataSourceId">,
): boolean {
  const found = findDataWidget(report, sourceWidgetId);
  if (!found || found.widget.dataSourceId !== dataSourceId) return false;
  if (isControlType(found.widget.type) && found.widget.id !== target.id && !controlAppliesToWidget(found.widget, target)) {
    return false;
  }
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
        ...(clause.toExclusive === true && { toExclusive: true }),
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

/** A viewer's made-up "date-range control" or out-of-scope control must not filter or widen what a chart shows. */
function sanitizeFilterState(
  filters: FilterState | undefined,
  dataSourceId: string,
  mayFilter: MayFilter,
  viewerReport: Report | null,
  target: Pick<DataWidget, "id" | "dataSourceId">,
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
    if (viewerReport && sourceWidgetId !== undefined && !viewerSourceWidgetOk(viewerReport, dataSourceId, key, sourceWidgetId, clean, target)) {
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
    filters: sanitizeFilterState(input.filters, dataSourceId, mayFilter, viewerReport, { id: widgetId, dataSourceId }),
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
  if (context === "compile" && error instanceof Error) {
    return fail(400, "invalid_spec", error.message, "This visualization couldn't be loaded.");
  }
  const own = backend.errorResponse(error, fail, log, context);
  if (own) return own;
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
      booleans: readonly string[];
    }
  | {
      kind: "single";
      sql: string | null;
      booleans: readonly string[];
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
  const mayFilterFor = (target: Pick<DataWidget, "id" | "dataSourceId">): MayFilter =>
    isEditor ? (clause) => validFieldIds.has(clause.dimension.fieldId) : viewerFilters(report, binding.dataSourceId, fields, target);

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

    const interaction = sanitizeInteraction(request.interaction, widget.id, binding.dataSourceId, mayFilterFor(widget), isEditor ? null : report);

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

    const bundle = buildChartQueryBundle(widget, source, interaction, anchors, savedFilterPreds, download);
    const booleans = booleanColumns(bundle.spec.dimensions, source);
    if (!bundle.queries) {
      return {
        kind: "widget",
        queries: {},
        comparisonStatus: bundle.comparisonStatus,
        ...(bundle.sparklineMeta && { sparklineMeta: bundle.sparklineMeta }),
        hasRowCountColumn: false,
        booleans,
      };
    }
    if (download) {
      return { kind: "widget", queries: { main: bundle.queries.main }, comparisonStatus: bundle.comparisonStatus, hasRowCountColumn: false, booleans };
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
      booleans,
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

    const filters = sanitizeFilterState(request.filters, binding.dataSourceId, mayFilterFor(widget), isEditor ? null : report, widget);
    return {
      kind: "single",
      sql: planControlQuery(widget, source, filters, savedFilterPreds),
      booleans: booleanColumns(widget.query.dimensions, source),
    };
  }

  let dim: DimensionRef = request.dimension;
  if (!dim || typeof dim.fieldId !== "string" || !validFieldIds.has(dim.fieldId)) {
    throw new SpecError("Unknown or invalid dimension field.", 400, "invalid_spec");
  }

  let basePredicates: FilterPredicate[];
  let allowDynamicFilters = true;
  let targetForFilters: Pick<DataWidget, "id" | "dataSourceId"> = { id: "", dataSourceId: binding.dataSourceId };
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
    targetForFilters = found.widget;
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

  const dynamicClauses = allowDynamicFilters ? sanitizeFilterClauses(request.filters, mayFilterFor(targetForFilters)) : [];
  const predicates: FilterPredicate[] = [...basePredicates, ...dynamicClauses];

  const booleans = booleanColumns([dim], source);
  if (request.kind === "range") {
    return { kind: "single", sql: buildRangeQuery(dim, source, predicates), booleans };
  }
  if (request.kind === "optionsSearch") {
    if (typeof request.search !== "string") throw new SpecError("search must be a string.", 400, "invalid_spec");
    return {
      kind: "single",
      sql: buildOptionsSearchQuery(dim, source, request.search, clampLimit(request.limit), predicates),
      booleans,
    };
  }
  if (request.kind === "distinctValues") {
    return {
      kind: "single",
      sql: buildDistinctValuesQuery(dim, source, predicates, clampLimit(request.limit, isEditor ? EDITOR_VALUES_LIMIT : OPTION_LIMIT)),
      booleans,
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
  type MemCacheEntry = { result: QueryResult; createdAtMs: number; expiresAtMs: number; bytes: number };
  const MAX_MEM_CACHE_ENTRIES = 1_000;
  const MAX_MEM_CACHE_BYTES = 32 * 1024 * 1024;
  const MAX_PARSED_REPORTS = 16;
  const memCache = new Map<string, MemCacheEntry>();
  const parsedReportCache = new Map<string, Report>();
  const pendingCacheWrites = deps.liveCacheWrites ?? new Set<Promise<unknown>>();
  let memCacheBytes = 0;

  function parseReportCached(reportId: string, json: string): Report | null {
    const key = `${reportId}\u0000${hashLiveSql(json)}`;
    const hit = parsedReportCache.get(key);
    if (hit) {
      parsedReportCache.delete(key);
      parsedReportCache.set(key, hit);
      return hit;
    }
    const parsed = parseReport(json);
    if (!parsed.ok) return null;
    parsedReportCache.set(key, parsed.report);
    while (parsedReportCache.size > MAX_PARSED_REPORTS) {
      const oldest = parsedReportCache.keys().next().value;
      if (oldest === undefined) break;
      parsedReportCache.delete(oldest);
    }
    return parsed.report;
  }

  const memCacheKey = (key: Pick<LiveCacheKey, "reportId" | "dataSourceId" | "bindingRevision" | "sqlHash">) =>
    [key.reportId, key.dataSourceId, key.bindingRevision, key.sqlHash].join("\u0000");

  function memCacheGet(key: LiveCacheKey, nowMs: number): QueryResult | null {
    if (key.freshnessSeconds <= 0) return null;
    const k = memCacheKey(key);
    const entry = memCache.get(k);
    if (!entry) return null;
    if (nowMs >= entry.expiresAtMs) {
      memCache.delete(k);
      memCacheBytes -= entry.bytes;
      return null;
    }
    if (nowMs - entry.createdAtMs >= key.freshnessSeconds * 1000) return null;
    // Promote in LRU order.
    memCache.delete(k);
    memCache.set(k, entry);
    return entry.result;
  }

  function memCachePut(
    key: Pick<LiveCacheKey, "reportId" | "dataSourceId" | "bindingRevision" | "sqlHash" | "freshnessSeconds">,
    result: QueryResult,
    createdAtMs: number,
    expiresAtMs = createdAtMs + key.freshnessSeconds * 1000,
  ): void {
    if (key.freshnessSeconds <= 0) return;
    const approxBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
    const k = memCacheKey(key);
    const prev = memCache.get(k);
    if (prev) {
      memCache.delete(k);
      memCacheBytes -= prev.bytes;
    }
    if (approxBytes > MAX_MEM_CACHE_BYTES / 8) return;
    memCache.set(k, {
      result,
      createdAtMs,
      expiresAtMs,
      bytes: approxBytes,
    });
    memCacheBytes += approxBytes;
    while (memCache.size > MAX_MEM_CACHE_ENTRIES || memCacheBytes > MAX_MEM_CACHE_BYTES) {
      const oldestKey = memCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = memCache.get(oldestKey)!;
      memCache.delete(oldestKey);
      memCacheBytes -= oldest.bytes;
    }
  }

  async function cacheResult(
    backend: LiveBackend,
    cacheTarget: { reportId: string; dataSourceId: string; bindingRevision: number; freshnessSeconds: number },
    sqlHash: string,
    result: QueryResult,
    bytesProcessed: number | null,
  ): Promise<void> {
    if (cacheTarget.freshnessSeconds <= 0) return;
    const at = nowFn();
    // Populate RAM cache immediately so responses stream without waiting on remote DB cache writes.
    memCachePut({ ...cacheTarget, sqlHash }, result, at.getTime());
    const write = backend
      .putCached({ ...cacheTarget, sqlHash, result, bytesProcessed }, at)
      .catch(() => false)
      .finally(() => {
        pendingCacheWrites.delete(write);
      });
    pendingCacheWrites.add(write);
  }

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
    if (slot.starter) {
      exec.starterRefs -= 1;
      if (exec.starterRefs <= 0) exec.releaseStarterViewer();
    }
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

  function holdExecution(exec: Execution, starter = false): PendingSlot {
    exec.refs += 1;
    if (starter) exec.starterRefs += 1;
    return { status: "pending", exec, dropped: false, ...(starter && { starter: true }) };
  }

  /** Concurrent callers share one poll. */
  function pollExecution(exec: Execution): Promise<void> {
    if (exec.outcome) return Promise.resolve();
    exec.polling ??= (async () => {
      try {
        const polled = await exec.handle.poll();
        if (polled.status !== "ready") return;
        if (!settleExecution(exec, { ok: true, result: polled.result })) return;
        if (exec.onReady) {
          await exec.onReady(polled.result, polled.bytesProcessed).catch(() => undefined);
        } else {
          await cacheResult(exec.backend, exec.cacheTarget, exec.sqlHash, polled.result, polled.bytesProcessed);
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
    return slot.extract ? slot.extract(outcome.result) : outcome.result;
  }

  async function ownerStillEdits({ credentialOwner, reportId }: LiveBinding, workspaceId: string, caller?: LiveCaller): Promise<boolean> {
    if (credentialOwner === null) return true;
    // The signed-in editor was just authorised for this report in this request; skip re-querying users & memberships.
    if (
      caller?.isEditor &&
      caller.userId === credentialOwner &&
      (!deps.editAccess.admits || (caller.email !== undefined && deps.editAccess.admits(caller.email)))
    ) {
      return true;
    }
    return credentialStillEdits(db, deps.editAccess, { credentialOwner, reportId, workspaceId });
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

  type StartOpts = {
    initialRefs?: number;
    onReady?: (result: QueryResult, bytesProcessed: number | null) => Promise<void>;
  };

  async function startExecution(
    sql: string,
    sqlHash: string,
    key: string,
    ctx: ExecCtx,
    opts?: StartOpts,
  ): Promise<StartOutcome> {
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
        if (opts?.onReady) {
          await opts.onReady(started.result, started.bytesProcessed);
        } else {
          await cacheResult(ctx.backend, cacheTarget, sqlHash, started.result, started.bytesProcessed);
        }
        return { kind: "ready", result: started.result };
      }
      const initialRefs = opts?.initialRefs ?? 1;
      const exec: Execution = {
        key,
        sqlHash,
        backend: ctx.backend,
        handle: started.handle,
        cacheTarget,
        // Counted from the start, so nobody can cancel it before the starter's continuation runs.
        refs: initialRefs,
        starterRefs: initialRefs,
        release: acquired.release,
        releaseStarterViewer: acquired.releaseViewer,
        polling: null,
        ...(opts?.onReady && { onReady: opts.onReady }),
      };
      executions.set(key, exec);
      return { kind: "pending", exec };
    } catch (err) {
      acquired.release();
      throw err;
    }
  }

  /** `led`: this caller owns the new execution's first hold. A joiner takes its own hold when the start settles. */
  async function startOrJoin(
    sql: string,
    sqlHash: string,
    key: string,
    ctx: ExecCtx,
    opts?: StartOpts,
  ): Promise<{ outcome: StartOutcome; led: boolean }> {
    const existing = starting.get(key);
    if (existing) {
      const joined = await existing.outcome.catch((error: unknown) => {
        // Its starter left and stopped it, so this caller starts its own.
        if (existing.signal?.aborted) return null;
        throw error;
      });
      if (joined) return { outcome: joined, led: false };
      return startOrJoin(sql, sqlHash, key, ctx, opts);
    }
    const start = { outcome: startExecution(sql, sqlHash, key, ctx, opts), signal: ctx.signal };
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
    skipCacheCheck = false,
  ): Promise<{ ok: true; slot: JobSlot } | { ok: false; rateLimited: { retryAfterSeconds: number } }> {
    const sqlHash = hashLiveSql(sql);
    const { binding } = ctx.target;
    if (!skipCacheCheck && !ctx.bypassCache && binding.freshnessSeconds > 0) {
      const cacheKey: LiveCacheKey = {
        reportId: binding.reportId,
        dataSourceId: binding.dataSourceId,
        bindingRevision: binding.revision,
        sqlHash,
        freshnessSeconds: binding.freshnessSeconds,
      };
      const at = nowFn();
      const memHit = memCacheGet(cacheKey, at.getTime());
      if (memHit) return { ok: true, slot: { status: "ready", result: memHit, cached: true } };
      if (ctx.backend.getCachedMany) {
        const hits = await ctx.backend.getCachedMany(
          {
            reportId: binding.reportId,
            dataSourceId: binding.dataSourceId,
            bindingRevision: binding.revision,
            sqlHashes: [sqlHash],
            freshnessSeconds: binding.freshnessSeconds,
          },
          at,
        );
        const hit = hits.get(sqlHash);
        if (hit) {
          memCachePut(cacheKey, hit.result, hit.createdAtMs, hit.expiresAtMs);
          return { ok: true, slot: { status: "ready", result: hit.result, cached: true } };
        }
      } else {
        const cached = await ctx.backend.getCached(cacheKey, at);
        if (cached) return { ok: true, slot: { status: "ready", result: cached, cached: true } };
      }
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

  type SqlOutcome =
    | { ok: true; slot: JobSlot }
    | { ok: false; rateLimited: { retryAfterSeconds: number } }
    | { ok: false; error: unknown };

  function isCoalesceFallbackError(backend: LiveBackend, err: unknown): boolean {
    const mapped = backend.errorResponse(
      err,
      (status, code) => ({ status, body: { status: "error", error: "", code } }),
      log,
      "query",
    );
    return mapped?.body.status === "error" && (mapped.body.code === "bytes_limit" || mapped.body.code === "invalid_spec");
  }

  async function runMergedPlan(plan: CoalescedPlan, ctx: ExecCtx, onSettled: (sql: string, outcome: SqlOutcome) => void): Promise<void> {
    const { binding } = ctx.target;
    const cacheTarget = {
      reportId: binding.reportId,
      dataSourceId: binding.dataSourceId,
      bindingRevision: binding.revision,
      freshnessSeconds: binding.freshnessSeconds,
    };
    const mergedHash = hashLiveSql(plan.sql);
    const mergedKey = [binding.reportId, binding.dataSourceId, binding.revision, ctx.target.runKey, mergedHash].join("\u0000");

    let splitCache: Map<string, QueryResult> | null = null;
    const getSplit = (res: QueryResult) => (splitCache ??= plan.split(res));

    const emitReady = (mergedResult: QueryResult) => {
      const split = getSplit(mergedResult);
      for (const orig of plan.originals) {
        const res = split.get(orig);
        if (res) onSettled(orig, { ok: true, slot: { status: "ready", result: res, cached: false } });
        else onSettled(orig, { ok: false, error: new Error("Coalesced query omitted expected slice.") });
      }
    };

    const emitPending = (exec: Execution, led: boolean) => {
      for (const orig of plan.originals) {
        const extract = (mergedRes: QueryResult) => getSplit(mergedRes).get(orig) ?? { columns: [], rows: [] };
        const slot: PendingSlot = led
          ? { status: "pending", exec, dropped: false, starter: true, extract, fallbackSql: orig }
          : { ...holdExecution(exec), extract, fallbackSql: orig };
        onSettled(orig, { ok: true, slot });
      }
    };

    const running = executions.get(mergedKey);
    if (running && !running.outcome) {
      emitPending(running, false);
      return;
    }

    const startOpts: StartOpts = {
      initialRefs: plan.originals.length,
      onReady: async (mergedResult, bytesProcessed) => {
        const split = getSplit(mergedResult);
        if (cacheTarget.freshnessSeconds <= 0) return;
        let first = true;
        await Promise.all(
          [...split.entries()].map(([origSql, res]) => {
            const bytes = first ? bytesProcessed : null;
            first = false;
            return cacheResult(ctx.backend, cacheTarget, hashLiveSql(origSql), res, bytes);
          }),
        );
      },
    };

    try {
      let { outcome, led } = await startOrJoin(plan.sql, mergedHash, mergedKey, ctx, startOpts);
      const lostJoin =
        outcome.kind === "rate_limited" || (outcome.kind === "pending" && outcome.exec.outcome !== undefined && !outcome.exec.outcome.ok);
      if (!led && lostJoin) ({ outcome, led } = await startOrJoin(plan.sql, mergedHash, mergedKey, ctx, startOpts));

      switch (outcome.kind) {
        case "ready":
          emitReady(outcome.result);
          return;
        case "rate_limited":
          for (const orig of plan.originals) onSettled(orig, { ok: false, rateLimited: { retryAfterSeconds: outcome.retryAfterSeconds } });
          return;
        case "pending":
          if (led) {
            emitPending(outcome.exec, true);
            return;
          }
          if (outcome.exec.outcome?.ok) {
            emitReady(outcome.exec.outcome.result);
            return;
          }
          if (outcome.exec.outcome) throw outcome.exec.outcome.error;
          emitPending(outcome.exec, false);
          return;
      }
    } catch (err) {
      // If combining queries tripped a scan limit or dialect quirk, transparently retry each original SQL on its own.
      if (isCoalesceFallbackError(ctx.backend, err)) {
        await Promise.all(
          plan.originals.map(async (orig) => {
            try {
              const res = await startOneSql(orig, ctx, true);
              onSettled(orig, res);
            } catch (origErr) {
              onSettled(orig, { ok: false, error: origErr });
            }
          }),
        );
        return;
      }
      for (const orig of plan.originals) onSettled(orig, { ok: false, error: err });
    }
  }

  /**
   * Executes a set of SQL statements for one `(backend, target, bypassCache)` group: resolves cache hits in one shot
   * (memory LRU + batched DB lookup), joins any in-flight statements, and coalesces new misses when supported.
   */
  async function runSqlSet(
    sqlList: readonly string[],
    ctx: ExecCtx,
    onSettled: (sql: string, outcome: SqlOutcome) => void,
  ): Promise<void> {
    const unique = [...new Set(sqlList)];
    if (unique.length === 0) return;

    const { binding } = ctx.target;
    const missed: string[] = [];

    if (!ctx.bypassCache && binding.freshnessSeconds > 0) {
      const at = nowFn();
      const nowMs = at.getTime();
      const hashBySql = new Map<string, string>();
      const dbLookupSqls: string[] = [];
      const dbLookupHashes: string[] = [];
      for (const sql of unique) {
        const sqlHash = hashLiveSql(sql);
        hashBySql.set(sql, sqlHash);
        const memHit = memCacheGet(
          { reportId: binding.reportId, dataSourceId: binding.dataSourceId, bindingRevision: binding.revision, sqlHash, freshnessSeconds: binding.freshnessSeconds },
          nowMs,
        );
        if (memHit) {
          onSettled(sql, { ok: true, slot: { status: "ready", result: memHit, cached: true } });
        } else {
          dbLookupSqls.push(sql);
          dbLookupHashes.push(sqlHash);
        }
      }
      if (dbLookupHashes.length > 0) {
        let dbHits: Map<string, CachedLiveEntry>;
        try {
          dbHits = ctx.backend.getCachedMany
            ? await ctx.backend.getCachedMany(
                { reportId: binding.reportId, dataSourceId: binding.dataSourceId, bindingRevision: binding.revision, sqlHashes: dbLookupHashes, freshnessSeconds: binding.freshnessSeconds },
                at,
              )
            : new Map<string, CachedLiveEntry>(
                (
                  await Promise.all(
                    dbLookupHashes.map(async (sqlHash) => {
                      const hit = await ctx.backend.getCached(
                        { reportId: binding.reportId, dataSourceId: binding.dataSourceId, bindingRevision: binding.revision, sqlHash, freshnessSeconds: binding.freshnessSeconds },
                        at,
                      );
                      return hit ? ([sqlHash, { result: hit, createdAtMs: 0, expiresAtMs: 0 }] as [string, CachedLiveEntry]) : null;
                    }),
                  )
                ).filter((x): x is [string, CachedLiveEntry] => x !== null),
              );
        } catch (err) {
          for (const sql of dbLookupSqls) onSettled(sql, { ok: false, error: err });
          return;
        }
        for (const sql of dbLookupSqls) {
          const sqlHash = hashBySql.get(sql)!;
          const hit = dbHits.get(sqlHash);
          if (hit) {
            if (hit.expiresAtMs > 0) {
              memCachePut(
                { reportId: binding.reportId, dataSourceId: binding.dataSourceId, bindingRevision: binding.revision, sqlHash, freshnessSeconds: binding.freshnessSeconds },
                hit.result,
                hit.createdAtMs,
                hit.expiresAtMs,
              );
            }
            onSettled(sql, { ok: true, slot: { status: "ready", result: hit.result, cached: true } });
          } else {
            missed.push(sql);
          }
        }
      }
    } else {
      missed.push(...unique);
    }

    if (missed.length === 0) return;

    try {
      if (ctx.ownerStillEdits && !(await ctx.ownerStillEdits())) throw new OwnerCannotEdit();
    } catch (err) {
      for (const sql of missed) onSettled(sql, { ok: false, error: err });
      return;
    }

    // Statements already in flight join their running execution; only new misses are coalesced.
    const toJoin: string[] = [];
    const newMisses: string[] = [];
    for (const sql of missed) {
      const key = [binding.reportId, binding.dataSourceId, binding.revision, ctx.target.runKey, hashLiveSql(sql)].join("\u0000");
      if (executions.has(key) || starting.has(key)) toJoin.push(sql);
      else newMisses.push(sql);
    }

    const plans: CoalescedPlan[] =
      ctx.backend.coalesce && newMisses.length > 0
        ? coalesceLiveSql([...newMisses].sort(), ctx.backend.coalesce)
        : newMisses.map((sql) => ({ sql, originals: [sql], split: (r) => new Map([[sql, r]]) }));

    const tasks: Promise<void>[] = [
      ...toJoin.map(async (sql) => {
        try {
          onSettled(sql, await startOneSql(sql, ctx, true));
        } catch (err) {
          onSettled(sql, { ok: false, error: err });
        }
      }),
      ...plans.map(async (plan) => {
        if (plan.originals.length === 1 && plan.sql === plan.originals[0]) {
          const sql = plan.originals[0]!;
          try {
            onSettled(sql, await startOneSql(sql, ctx, true));
          } catch (err) {
            onSettled(sql, { ok: false, error: err });
          }
        } else {
          await runMergedPlan(plan, ctx, onSettled);
        }
      }),
    ];
    await Promise.all(tasks);
  }

  function buildReadyResponse(job: Pick<PendingJob, "kind" | "comparisonStatus" | "sparklineMeta" | "hasRowCountColumn" | "booleans" | "slots">): LiveServiceResponse {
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
          result: slot ? readBooleans(slot.result, job.booleans) : { columns: [], rows: [] },
          cached: allCached,
        },
      };
    }

    const results: Partial<ChartQueryBundle<QueryResult>> = {};
    for (const [key, slot] of job.slots) {
      const result = readBooleans((slot as ReadySlot).result, job.booleans);
      if (key === "main" && job.hasRowCountColumn) {
        const split = splitRowCount(result);
        results.main = split.main;
        if (split.rowCount && !job.slots.has("rowCount")) results.rowCount = split.rowCount;
      } else {
        results[key as ChartQueryKey] = result;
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

  async function notConnected(reportId: string, dataSourceId: string, isEditor: boolean): Promise<string> {
    if (!isEditor) return "This data source is currently unavailable.";
    return (await keeperOf(db, reportId, dataSourceId)) === null
      ? "This data was deleted, or its owner stopped sharing it. Ask them to share it again, or connect it with your own connection."
      : "This data source isn't connected on the server. Reconnect it to run queries.";
  }

  const noAccess = async ({ reportId, dataSourceId, isEditor }: PendingJob): Promise<LiveServiceResponse> => ({
    status: 404,
    body: { status: "error", error: await notConnected(reportId, dataSourceId, isEditor), code: "no_access" },
  });

  /** Re-reads the live binding before submitting any fresh statement on poll so account replacement, cap updates, or unbinds take effect. */
  async function refreshPollTarget(jobId: string, job: PendingJob): Promise<{ ok: true; target: LiveTarget } | { ok: false; response: LiveServiceResponse }> {
    const fresh = await job.backend.find(job.reportId, job.dataSourceId, job.savedReport, job.draft);
    if (!fresh) {
      if (jobs.get(jobId) === job) jobs.delete(jobId);
      await cancelSlotsBestEffort(job.slots.values());
      return { ok: false, response: await noAccess(job) };
    }
    if (fresh.binding.reportId !== job.target.binding.reportId || fresh.table !== job.target.table || fresh.binding.revision !== job.target.binding.revision) {
      if (jobs.get(jobId) === job) jobs.delete(jobId);
      await cancelSlotsBestEffort(job.slots.values());
      return { ok: false, response: JOB_NOT_FOUND };
    }
    const refused = job.backend.refuse?.(fresh.binding, job.isEditor);
    if (refused) {
      if (jobs.get(jobId) === job) jobs.delete(jobId);
      await cancelSlotsBestEffort(job.slots.values());
      return { ok: false, response: refused };
    }
    job.target = fresh;
    return { ok: true, target: fresh };
  }

  /**
   * A cancel, sweep or error can drop the job during any await, so after each one it checks the job is still live and,
   * if not, drops whatever it started instead of leaking its slot.
   */
  async function pollJobOnce(jobId: string, job: PendingJob): Promise<LiveServiceResponse> {
    const live = () => jobs.get(jobId) === job;
    try {
      const pending = [...job.slots].filter((entry): entry is [string, PendingSlot] => entry[1].status === "pending");
      const polled = await Promise.all(
        pending.map(async ([key, slot]) => {
          try {
            return { key, kind: "polled" as const, result: await pollSlot(slot) };
          } catch (err) {
            if (slot.fallbackSql && isCoalesceFallbackError(job.backend, err)) {
              return { key, kind: "fallback" as const, sql: slot.fallbackSql };
            }
            throw err;
          }
        }),
      );
      if (!live()) return JOB_NOT_FOUND;

      const fallbacks: { key: string; sql: string }[] = [];
      for (const entry of polled) {
        if (entry.kind === "polled") {
          if (entry.result) job.slots.set(entry.key, { status: "ready", result: entry.result, cached: false });
        } else {
          fallbacks.push({ key: entry.key, sql: entry.sql });
        }
      }

      if (fallbacks.length > 0) {
        const refreshed = await refreshPollTarget(jobId, job);
        if (!refreshed.ok) return refreshed.response;
        if (!live()) return JOB_NOT_FOUND;
        let ownerCheck: Promise<boolean> | null = null;
        const fbCtx: ExecCtx = {
          backend: job.backend,
          target: refreshed.target,
          bypassCache: job.bypassCache === true,
          ...(job.viewLinkKey && { viewLinkKey: job.viewLinkKey }),
          ownerStillEdits: () => (ownerCheck ??= ownerStillEdits(refreshed.target.binding, job.workspaceId)),
        };
        const started = await Promise.all(
          fallbacks.map(async ({ key, sql }) => {
            try {
              return { key, failed: false as const, res: await startOneSql(sql, fbCtx) };
            } catch (err) {
              return { key, failed: true as const, error: err };
            }
          }),
        );
        if (!live()) {
          await cancelSlotsBestEffort(started.flatMap((s) => (!s.failed && s.res.ok ? [s.res.slot] : [])));
          return JOB_NOT_FOUND;
        }
        let rateLimited: { retryAfterSeconds: number } | null = null;
        let failure: { error: unknown } | null = null;
        for (const entry of started) {
          if (entry.failed) {
            failure ??= { error: entry.error };
          } else if (!entry.res.ok) {
            rateLimited ??= entry.res.rateLimited;
          } else {
            job.slots.set(entry.key, entry.res.slot);
          }
        }
        if (failure) throw failure.error;
        if (rateLimited) return rateLimitedResponse(rateLimited.retryAfterSeconds);
      }

      if (job.kind === "widget" && job.rowCountSql && !job.slots.has("rowCount")) {
        const mainSlot = job.slots.get("main");
        if (mainSlot?.status === "ready" && !splitRowCount(mainSlot.result).rowCount) {
          const refreshed = await refreshPollTarget(jobId, job);
          if (!refreshed.ok) return refreshed.response;
          if (!live()) return JOB_NOT_FOUND;
          const rc = await startOneSql(job.rowCountSql, {
            backend: job.backend,
            target: refreshed.target,
            bypassCache: false,
            ...(job.viewLinkKey && { viewLinkKey: job.viewLinkKey }),
            ownerStillEdits: () => ownerStillEdits(refreshed.target.binding, job.workspaceId),
          });
          if (!live()) {
            if (rc.ok) await cancelSlotsBestEffort([rc.slot]);
            return JOB_NOT_FOUND;
          }
          if (!rc.ok) {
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
      await maybeRecordBindingError(job.backend, job.target.binding, err);
      return errorResponse(err, job.backend, job.isEditor, log, "poll");
    }

    if ([...job.slots.values()].some((slot) => slot.status === "pending")) {
      return { status: 200, body: { status: "pending", pollAfterMs: DEFAULT_POLL_AFTER_MS } };
    }
    // It may have taken minutes, and the data been deleted or stopped being shared since.
    const still = await job.backend.find(job.reportId, job.dataSourceId, job.savedReport, job.draft);
    if (!live()) return JOB_NOT_FOUND;
    jobs.delete(jobId);
    if (!still) return noAccess(job);
    return still.binding.reportId === job.target.binding.reportId ? readySingle(job) : JOB_NOT_FOUND;
  }

  async function executeBatch(
    reportId: string,
    items: readonly LiveBatchItemRequest[],
    caller: LiveCaller,
    onItem: (id: string, response: LiveServiceResponse) => void,
    signal?: AbortSignal,
    prefetchedReport?: PrefetchedReport,
  ): Promise<void> {
      sweepExpiredJobs();
      if (items.length === 0) return;

      const reportRow = prefetchedReport
        ? { json: prefetchedReport.json, workspace_id: prefetchedReport.workspaceId }
        : await db.selectFrom("reports").select(["json", "workspace_id"]).where("id", "=", reportId).executeTakeFirst();
      if (!reportRow) {
        const missing: LiveServiceResponse = { status: 404, body: { status: "error", error: "Report not found.", code: "invalid_spec" } };
        for (const item of items) onItem(item.id, missing);
        return;
      }

      const now = nowFn();
      type ReportResolution = { ok: true; report: Report } | { ok: false; response: LiveServiceResponse };
      const corruptReport: ReportResolution = {
        ok: false,
        response: { status: 500, body: { status: "error", error: "Saved report could not be read.", code: "invalid_spec" } },
      };
      let baseResolution: ReportResolution | null = null;
      const versionReports = new Map<string, ReportResolution>();
      const resolveReport = async (versionId: string | undefined): Promise<ReportResolution> => {
        if (versionId === undefined) {
          if (!baseResolution) {
            const parsed = parseReportCached(reportId, reportRow.json);
            baseResolution = parsed ? { ok: true, report: parsed } : corruptReport;
          }
          return baseResolution;
        }
        const cached = versionReports.get(versionId);
        if (cached) return cached;
        const row = await db.selectFrom("report_versions").select("json").where("id", "=", versionId).where("report_id", "=", reportId).executeTakeFirst();
        if (!row) {
          const res: ReportResolution = {
            ok: false,
            response: { status: 404, body: { status: "error", error: "This version no longer exists.", code: "invalid_spec" } },
          };
          versionReports.set(versionId, res);
          return res;
        }
        const parsed = parseReport(row.json);
        const res: ReportResolution = parsed.ok ? { ok: true, report: parsed.report } : corruptReport;
        versionReports.set(versionId, res);
        return res;
      };

      const targetCache = new Map<LiveBackend, Map<string, Promise<LiveTarget | null>>>();
      const resolveTarget = async (report: Report, dataSourceId: string, draft: SourceDraft | null, versionId: string | undefined) => {
        const saved = report.dataSources.find((source) => source.id === dataSourceId);
        for (const backend of deps.backends) {
          if (!caller.isEditor && saved && !backend.serves(saved)) continue;
          let cache = targetCache.get(backend);
          if (!cache) {
            cache = new Map();
            targetCache.set(backend, cache);
          }
          const key = backend.bindingOnly
            ? dataSourceId
            : JSON.stringify([dataSourceId, versionId, draft?.snapshot, draft?.fields && hashLiveSql(JSON.stringify(draft.fields))]);
          let pending = cache.get(key);
          if (!pending) {
            pending = backend.find(reportId, dataSourceId, { report, workspaceId: reportRow.workspace_id }, draft);
            cache.set(key, pending);
          }
          const target = await pending;
          if (target) return { backend, target };
        }
        return null;
      };

      const ownerChecks = new Map<string, Promise<boolean>>();
      const checkOwnerEdits = (binding: LiveBinding) => {
        const k = `${binding.reportId}:${binding.dataSourceId}:${binding.credentialOwner ?? ""}`;
        let p = ownerChecks.get(k);
        if (!p) {
          p = ownerStillEdits(binding, reportRow.workspace_id, caller);
          ownerChecks.set(k, p);
        }
        return p;
      };

      type PreparedItem = {
        id: string;
        request: LiveQueryRequest;
        report: Report;
        draft: SourceDraft | null;
        backend: LiveBackend;
        target: LiveTarget;
        plan: CompiledPlan;
        bypassCache: boolean;
        anchorReachedSource: boolean;
        boundsKey?: string;
        entries: [string, string][];
        groupKey: string;
      };

      const prepared: PreparedItem[] = [];
      const anchorExecs = new Map<string, Promise<{ ok: true; slot: JobSlot } | { ok: false; rateLimited: { retryAfterSeconds: number } }>>();
      const unexpectedPrepareError = (err: unknown): LiveServiceResponse => {
        log.error(`Live prepare unexpected error: ${err instanceof Error ? err.message : String(err)}`);
        return {
          status: 500,
          body: {
            status: "error",
            error: caller.isEditor ? "The query failed unexpectedly." : "This visualization couldn't be loaded.",
            code: "invalid_spec",
          },
        };
      };

      for (const item of items) {
        const request = item.request;
        if (!request || typeof request !== "object" || typeof request.dataSourceId !== "string" || !request.dataSourceId) {
          onItem(item.id, { status: 400, body: { status: "error", error: "Invalid query request.", code: "invalid_spec" } });
          continue;
        }
        const versionId = caller.isEditor && typeof request.versionId === "string" ? request.versionId : undefined;
        let resolved: ReportResolution;
        try {
          resolved = await resolveReport(versionId);
        } catch (err) {
          onItem(item.id, unexpectedPrepareError(err));
          continue;
        }
        if (!resolved.ok) {
          onItem(item.id, resolved.response);
          continue;
        }
        const report = resolved.report;

        let draft: SourceDraft | null = null;
        if (caller.isEditor) {
          const fields = checkedFields(request.fields);
          if (fields === null) {
            onItem(item.id, { status: 400, body: { status: "error", error: "Invalid fields.", code: "invalid_spec" } });
            continue;
          }
          draft = { ...(fields && { fields }), ...(typeof request.snapshot === "string" && { snapshot: request.snapshot }) };
        }

        let found: { backend: LiveBackend; target: LiveTarget } | null;
        try {
          found = await resolveTarget(report, request.dataSourceId, draft, versionId);
        } catch (err) {
          onItem(item.id, unexpectedPrepareError(err));
          continue;
        }
        if (!found) {
          onItem(item.id, {
            status: 404,
            body: {
              status: "error",
              error: await notConnected(reportId, request.dataSourceId, caller.isEditor),
              code: "no_access",
            },
          });
          continue;
        }

        const { backend, target } = found;
        const { binding } = target;
        const refused = backend.refuse?.(binding, caller.isEditor);
        if (refused) {
          onItem(item.id, refused);
          continue;
        }

        let plan: CompiledPlan;
        try {
          plan = compileRequest(request, target, backend.dialect, report, caller.isEditor, { now });
        } catch (err) {
          onItem(item.id, errorResponse(err, backend, caller.isEditor, log, "compile"));
          continue;
        }

        if (plan.kind === "single" && plan.sql === null) {
          onItem(item.id, { status: 200, body: { status: "ready", result: { columns: [], rows: [] }, cached: true } });
          continue;
        }

        const bypassCache = caller.isEditor && request.bypassCache === true;
        let anchorReachedSource = false;

        if (
          !caller.isEditor &&
          request.kind === "widget" &&
          request.anchors &&
          typeof request.anchors === "object" &&
          plan.kind === "widget" &&
          plan.anchorSql
        ) {
          const anchorKey = boundsKeyOf(target, plan.anchorSql);
          const recalled = recalledBounds(anchorKey);
          let anchorResult: { ok: true; slot: JobSlot } | { ok: false; rateLimited: { retryAfterSeconds: number } };
          try {
            if (recalled) {
              anchorResult = { ok: true, slot: { status: "ready", result: recalled, cached: true } };
            } else {
              let p = anchorExecs.get(anchorKey);
              if (!p) {
                p = startOneSql(plan.anchorSql, {
                  backend,
                  target,
                  bypassCache,
                  viewLinkKey: caller.viewLinkKey,
                  signal,
                  ownerStillEdits: () => checkOwnerEdits(binding),
                });
                anchorExecs.set(anchorKey, p);
              }
              anchorResult = await p;
            }
          } catch (err) {
            await maybeRecordBindingError(backend, binding, err);
            onItem(item.id, errorResponse(err, backend, caller.isEditor, log, "query"));
            continue;
          }
          if (!anchorResult.ok) {
            onItem(item.id, rateLimitedResponse(anchorResult.rateLimited.retryAfterSeconds));
            continue;
          }
          if (anchorResult.slot.status === "ready") {
            anchorReachedSource = !anchorResult.slot.cached;
            if (!recalled) rememberBounds(anchorKey, anchorResult.slot.result);
            const row = anchorResult.slot.result.rows[0];
            const resolvedAnchors = { earliestDate: toIsoDate(row?.[0]), latestDate: toIsoDate(row?.[1]) };
            try {
              plan = compileRequest(request, target, backend.dialect, report, caller.isEditor, { now, resolvedAnchors });
            } catch (err) {
              onItem(item.id, errorResponse(err, backend, caller.isEditor, log, "compile"));
              continue;
            }
          } else {
            await dropSlot(anchorResult.slot);
          }
        }

        if (plan.kind === "widget" && Object.keys(plan.queries).length === 0) {
          if (anchorReachedSource && clearableError(binding)) {
            await backend.clearError(binding.reportId, binding.dataSourceId, nowFn()).catch(() => undefined);
          }
          onItem(item.id, {
            status: 200,
            body: {
              status: "ready",
              results: {},
              comparisonStatus: plan.comparisonStatus,
              ...(plan.sparklineMeta && { sparklineMeta: plan.sparklineMeta }),
              cached: !anchorReachedSource,
            },
          });
          continue;
        }

        const boundsKey =
          !caller.isEditor && request.kind === "range" && plan.kind === "single" && plan.sql
            ? boundsKeyOf(target, plan.sql)
            : undefined;
        const entries: [string, string][] =
          plan.kind === "single"
            ? [["single", plan.sql!]]
            : Object.entries(plan.queries).filter((e): e is [string, string] => typeof e[1] === "string");

        prepared.push({
          id: item.id,
          request,
          report,
          draft,
          backend,
          target,
          plan,
          bypassCache,
          anchorReachedSource,
          boundsKey,
          entries,
          groupKey: `${binding.dataSourceId}\u0000${binding.revision}\u0000${target.runKey}\u0000${bypassCache ? "1" : "0"}`,
        });
      }

      if (prepared.length === 0) return;

      // Group prepared items by source target + cache mode so all sibling widgets coalesce together.
      const groups = new Map<string, PreparedItem[]>();
      for (const item of prepared) {
        const list = groups.get(item.groupKey);
        if (list) list.push(item);
        else groups.set(item.groupKey, [item]);
      }

      const clearedSources = new Set<string>();
      const finalizePromises: Promise<void>[] = [];

      await Promise.all(
        [...groups.values()].map(async (groupItems) => {
          const first = groupItems[0]!;
          const { backend, target, bypassCache } = first;
          const { binding } = target;
          const execCtx: ExecCtx = {
            backend,
            target,
            bypassCache,
            viewLinkKey: caller.viewLinkKey,
            signal,
            ownerStillEdits: () => checkOwnerEdits(binding),
          };

          type ItemState = {
            item: PreparedItem;
            slots: Map<string, JobSlot>;
            remaining: number;
            rateLimited: { retryAfterSeconds: number } | null;
            failure: { error: unknown } | null;
            finalized: boolean;
          };

          const statesBySql = new Map<string, { state: ItemState; slotKey: string }[]>();
          const allSqls: string[] = [];

          for (const item of groupItems) {
            const state: ItemState = {
              item,
              slots: new Map(),
              remaining: item.entries.length,
              rateLimited: null,
              failure: null,
              finalized: false,
            };
            for (const [slotKey, sql] of item.entries) {
              allSqls.push(sql);
              const waiters = statesBySql.get(sql);
              if (waiters) waiters.push({ state, slotKey });
              else statesBySql.set(sql, [{ state, slotKey }]);
            }
          }

          const finalizeItem = async (state: ItemState) => {
            if (state.finalized) return;
            state.finalized = true;
            const { item, slots } = state;
            try {
              if (state.failure) throw state.failure.error;
              if (state.rateLimited) {
                await cancelSlotsBestEffort(slots.values());
                onItem(item.id, rateLimitedResponse(state.rateLimited.retryAfterSeconds));
                return;
              }
              if (item.plan.kind === "widget" && item.plan.rowCountSql && !slots.has("rowCount")) {
                const mainSlot = slots.get("main");
                if (mainSlot?.status === "ready" && !splitRowCount(mainSlot.result).rowCount) {
                  const rc = await startOneSql(item.plan.rowCountSql, execCtx);
                  if (!rc.ok) {
                    await cancelSlotsBestEffort(slots.values());
                    onItem(item.id, rateLimitedResponse(rc.rateLimited.retryAfterSeconds));
                    return;
                  }
                  slots.set("rowCount", rc.slot);
                }
              }
            } catch (err) {
              await cancelSlotsBestEffort(slots.values());
              await maybeRecordBindingError(backend, binding, err);
              onItem(item.id, errorResponse(err, backend, caller.isEditor, log, "query"));
              return;
            }

            const reachedSource =
              item.anchorReachedSource || [...slots.values()].some((slot) => slot.status === "pending" || !slot.cached);
            if (reachedSource && clearableError(binding) && !clearedSources.has(binding.dataSourceId)) {
              clearedSources.add(binding.dataSourceId);
              await backend.clearError(binding.reportId, binding.dataSourceId, nowFn()).catch(() => undefined);
            }

            if (![...slots.values()].some((slot) => slot.status === "pending")) {
              onItem(
                item.id,
                readySingle({
                  kind: item.plan.kind,
                  comparisonStatus: item.plan.kind === "widget" ? item.plan.comparisonStatus : undefined,
                  sparklineMeta: item.plan.kind === "widget" ? item.plan.sparklineMeta : undefined,
                  hasRowCountColumn: item.plan.kind === "widget" ? item.plan.hasRowCountColumn : false,
                  booleans: item.plan.booleans,
                  slots,
                  ...(item.boundsKey && { boundsKey: item.boundsKey }),
                }),
              );
              return;
            }

            const jobId = randomBytes(16).toString("hex");
            addJob({
              jobId,
              reportId,
              dataSourceId: binding.dataSourceId,
              backend,
              target,
              savedReport: { report: item.report, workspaceId: reportRow.workspace_id },
              draft: item.draft,
              callerKey: caller.callerKey,
              isEditor: caller.isEditor,
              bypassCache: item.bypassCache,
              viewLinkKey: caller.viewLinkKey,
              kind: item.plan.kind,
              comparisonStatus: item.plan.kind === "widget" ? item.plan.comparisonStatus : undefined,
              sparklineMeta: item.plan.kind === "widget" ? item.plan.sparklineMeta : undefined,
              rowCountSql: item.plan.kind === "widget" ? item.plan.rowCountSql : undefined,
              ...(item.boundsKey && { boundsKey: item.boundsKey }),
              workspaceId: reportRow.workspace_id,
              hasRowCountColumn: item.plan.kind === "widget" ? item.plan.hasRowCountColumn : false,
              booleans: item.plan.booleans,
              expiresAtMs: nowFn().getTime() + JOB_TTL_MS,
              lastPolledAtMs: nowFn().getTime(),
              busy: false,
              slots,
            });
            onItem(item.id, { status: 202, body: { status: "pending", jobId, pollAfterMs: DEFAULT_POLL_AFTER_MS } });
          };

          await runSqlSet(allSqls, execCtx, (sql, outcome) => {
            const waiters = statesBySql.get(sql);
            if (!waiters) return;
            let usedOriginalPending = false;
            for (const { state, slotKey } of waiters) {
              if (!outcome.ok) {
                if ("rateLimited" in outcome) state.rateLimited ??= outcome.rateLimited;
                else state.failure ??= { error: outcome.error };
              } else if (outcome.slot.status === "pending") {
                if (!usedOriginalPending) {
                  usedOriginalPending = true;
                  state.slots.set(slotKey, outcome.slot);
                } else {
                  const extra = holdExecution(outcome.slot.exec, outcome.slot.starter === true);
                  state.slots.set(slotKey, {
                    ...extra,
                    ...(outcome.slot.extract && { extract: outcome.slot.extract }),
                    ...(outcome.slot.fallbackSql && { fallbackSql: outcome.slot.fallbackSql }),
                  });
                }
              } else {
                state.slots.set(slotKey, outcome.slot);
              }
              state.remaining -= 1;
              if (state.remaining === 0) {
                finalizePromises.push(finalizeItem(state));
              }
            }
          });
        }),
      );

      await Promise.all(finalizePromises);
  }

  return {
    async executeQuery(reportId, request, caller, signal, prefetchedReport) {
      sweepExpiredJobs();
      if (!request || typeof request !== "object" || typeof request.dataSourceId !== "string" || !request.dataSourceId) {
        return { status: 400, body: { status: "error", error: "Invalid query request.", code: "invalid_spec" } };
      }
      let response: LiveServiceResponse | null = null;
      await executeBatch(
        reportId,
        [{ id: "single", request }],
        caller,
        (_id, res) => {
          response = res;
        },
        signal,
        prefetchedReport,
      );
      return response ?? { status: 500, body: { status: "error", error: "The query failed unexpectedly.", code: "invalid_spec" } };
    },

    executeBatch,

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
