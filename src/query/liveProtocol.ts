/**
 * The browser sends only query specs, never SQL; the server compiles them with the shared planner. For viewers and share
 * links the server ignores inline widget, filters, periods, calendar, fields and parameters and loads its own rows, so a
 * viewer cannot alter queries; editors may send drafts. Imported by the server: no browser, React or DuckDB imports.
 */
import type {
  ActiveFilter,
  BigQueryTableRef,
  CalendarSettings,
  DataSource,
  DataWidget,
  DimensionRef,
  Field,
  FilterClause,
  FilterState,
  NamedPeriod,
  Parameter,
  ParameterState,
  QuerySpec,
  SavedFilter,
} from "../document/types";
import { semanticOf } from "../document/fieldSemantics";
import { sha256HexFallback } from "../persistence/sha256";
import type { ComparisonStatus } from "./comparisonSpec";
import { filterAppliesToWidget } from "./effectiveSpec";
import { resolveParameterValue } from "./parameters";
import type { QueryResult } from "./result";
import type { WidgetQueryInteraction } from "./widgetData";
import type { DateRangeAnchors } from "./widgetDateRange";
import type { ChartQueryBundle, SparklineMeta } from "./widgetQueryBundle";

export function bigQueryTablePath(ref: Pick<BigQueryTableRef, "projectId" | "datasetId" | "tableId">): string {
  return `${ref.projectId}.${ref.datasetId}.${ref.tableId}`;
}

export type LiveErrorCode =
  | "auth_required"
  | "no_access"
  | "quota_exceeded"
  | "bytes_limit"
  | "timeout"
  | "job_not_found"
  | "server_required"
  | "rate_limited"
  | "schema_mismatch"
  | "invalid_spec"
  /** The Google account the source runs on belongs to someone who can no longer edit the report. */
  | "not_editor";

export const LIVE_ERROR_CODES: ReadonlySet<string> = new Set<LiveErrorCode>([
  "auth_required",
  "no_access",
  "quota_exceeded",
  "bytes_limit",
  "timeout",
  "job_not_found",
  "server_required",
  "rate_limited",
  "schema_mismatch",
  "invalid_spec",
  "not_editor",
]);

export function isLiveErrorCode(value: unknown): value is LiveErrorCode {
  return typeof value === "string" && LIVE_ERROR_CODES.has(value);
}

export type ChartQueryKey = keyof ChartQueryBundle<unknown>;

export type LiveRequestBase = {
  dataSourceId: string;
  /** `liveQuerySchemaSignature(ds)`, an opaque token that changes when the schema does. */
  sourceRevision: string;
  calendar?: CalendarSettings;
  savedFilters?: SavedFilter[];
  parameters?: ParameterState;
  /** Editor drafts before autosave reaches the server; ignored for viewers, like `sourceParameters`. */
  fields?: Field[];
  sourceParameters?: Parameter[];
  /** A local source's data snapshot in the editor's draft; the server only picks it among those it recorded for the source. */
  snapshot?: string;
  /** An editor previewing an earlier version: the server reads the report from it. */
  versionId?: string;
  bypassCache?: boolean;
};

export type LiveWidgetQueryRequest = LiveRequestBase & {
  kind: "widget";
  /** The server looks up the authoritative widget by this for share-link viewers. */
  widgetId?: string;
  widget: DataWidget;
  interaction: WidgetQueryInteraction;
  namedPeriods?: NamedPeriod[];
  anchors?: DateRangeAnchors;
  onlyKeys?: readonly ChartQueryKey[];
  /** Only the `main` result, over every row a paged table can show (`widgetForDownload`). */
  download?: boolean;
  /** In the report's calendar timezone so client and server agree on relative periods. */
  today: string;
};

export type LiveControlOptionsRequest = LiveRequestBase & {
  kind: "controlOptions";
  widgetId?: string;
  widget: DataWidget;
  filters: FilterState;
  /**
   * The page the control is shown on, for its page's saved filters: a report control appears on several. The server uses
   * it only when the widget is shown there (its own page, or a report control not hidden there); else its own page.
   */
  pageId?: string;
};

export type LiveOptionsSearchRequest = LiveRequestBase & {
  kind: "optionsSearch";
  widgetId?: string;
  dimension: DimensionRef;
  search: string;
  limit?: number;
  filters?: FilterClause[];
  /** See `LiveControlOptionsRequest.pageId`. */
  pageId?: string;
};

export type LiveRangeRequest = LiveRequestBase & {
  kind: "range";
  widgetId?: string;
  dimension: DimensionRef;
  filters?: FilterClause[];
  /** See `LiveControlOptionsRequest.pageId`. */
  pageId?: string;
};

export type LiveDistinctValuesRequest = LiveRequestBase & {
  kind: "distinctValues";
  dimension: DimensionRef;
  limit?: number;
  filters?: FilterClause[];
};

export type LiveSingleQueryRequest =
  | LiveControlOptionsRequest
  | LiveOptionsSearchRequest
  | LiveRangeRequest
  | LiveDistinctValuesRequest;

export type LiveQueryRequest = LiveWidgetQueryRequest | LiveSingleQueryRequest;

export type LiveWidgetReadyResponse = {
  status: "ready";
  /** Only the `onlyKeys` subset when the request sent one. */
  results: Partial<ChartQueryBundle<QueryResult>>;
  comparisonStatus?: ComparisonStatus;
  sparklineMeta?: SparklineMeta;
  cached?: boolean;
};

export type LiveSingleReadyResponse = {
  status: "ready";
  result: QueryResult;
  cached?: boolean;
};

export type LivePendingResponse = {
  status: "pending";
  jobId: string;
  pollAfterMs?: number;
};

export type LiveErrorResponse = {
  status: "error";
  error: string;
  code?: LiveErrorCode;
};

export type LiveWidgetStartResponse = LiveWidgetReadyResponse | LivePendingResponse;
export type LiveSingleStartResponse = LiveSingleReadyResponse | LivePendingResponse;
export type LiveAnyStartResponse = LiveWidgetStartResponse | LiveSingleStartResponse;

export type LiveWidgetPollResponse =
  | LiveWidgetReadyResponse
  | { status: "pending"; pollAfterMs?: number }
  | LiveErrorResponse;

export type LiveSinglePollResponse =
  | LiveSingleReadyResponse
  | { status: "pending"; pollAfterMs?: number }
  | LiveErrorResponse;

export type LiveAnyPollResponse = LiveWidgetPollResponse | LiveSinglePollResponse;

export type LiveReadyResponse<R extends LiveQueryRequest> = R extends LiveWidgetQueryRequest
  ? LiveWidgetReadyResponse
  : LiveSingleReadyResponse;

export type LiveStartResponse<R extends LiveQueryRequest> = R extends LiveWidgetQueryRequest
  ? LiveWidgetStartResponse
  : LiveSingleStartResponse;

export type LivePollResponse<R extends LiveQueryRequest> = R extends LiveWidgetQueryRequest
  ? LiveWidgetPollResponse
  : LiveSinglePollResponse;

export const MAX_LIVE_BATCH_ITEMS = 32;
/** Matches the server's JSON body limit so compact batch references cannot amplify a small payload into unbounded work. */
export const MAX_LIVE_BATCH_EXPANDED_BYTES = 10 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

export type LiveBatchItemRequest = {
  id: string;
  request: LiveQueryRequest;
};

/** `fieldRefs` are indexes into the batch's `sharedFields`, standing in for `request.fields`. */
export type LiveBatchWireItem = {
  id: string;
  request: object;
  fieldRefs?: number[];
};

export type LiveBatchWireRequest = {
  requests: LiveBatchWireItem[];
  sharedFields?: Field[];
};

export type LiveBatchItemResponse = {
  id: string;
  status: number;
  body: LiveAnyStartResponse | LiveErrorResponse;
  retryAfterSeconds?: number;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Sends each field once per batch: a wide table's fields repeated for every chart make a slow upload. Pooled one by one
 * because charts on a source leave out different calculated fields.
 */
export function encodeLiveBatch(items: readonly LiveBatchItemRequest[]): LiveBatchWireRequest {
  const sharedFields: Field[] = [];
  const indexes = new Map<string, number>();
  const requests = items.map(({ id, request }): LiveBatchWireItem => {
    if (!request.fields) return { id, request };
    const { fields, ...rest } = request;
    const fieldRefs = fields.map((field) => {
      const key = JSON.stringify(field);
      let index = indexes.get(key);
      if (index === undefined) {
        index = sharedFields.push(field) - 1;
        indexes.set(key, index);
      }
      return index;
    });
    return { id, request: rest, fieldRefs };
  });
  return { requests, ...(sharedFields.length > 0 && { sharedFields }) };
}

export type DecodedLiveBatch = { ok: true; items: LiveBatchItemRequest[] } | { ok: false; error: string };

/** Rebuilds full items. Those with their `fields` inline, as older browser tabs send them, pass through. */
export function decodeLiveBatch(raw: unknown): DecodedLiveBatch {
  if (!isPlainObject(raw) || !Array.isArray(raw.requests) || raw.requests.length === 0 || raw.requests.length > MAX_LIVE_BATCH_ITEMS) {
    return { ok: false, error: "Expected a non-empty batch of query specs." };
  }
  const invalidFields = { ok: false, error: "Invalid batch fields." } as const;
  const shared = raw.sharedFields ?? [];
  if (!Array.isArray(shared) || !shared.every(isPlainObject)) return invalidFields;
  const sizes = shared.map((field) => utf8Encoder.encode(JSON.stringify(field)).byteLength);

  const items: LiveBatchItemRequest[] = [];
  const seenIds = new Set<string>();
  let expandedBytes = 0;
  for (const entry of raw.requests as unknown[]) {
    if (!isPlainObject(entry) || typeof entry.id !== "string" || !entry.id || seenIds.has(entry.id)) {
      return { ok: false, error: "Each batch item requires a unique id." };
    }
    seenIds.add(entry.id);
    const { id, request, fieldRefs } = entry;
    if (fieldRefs === undefined) {
      items.push({ id, request: request as LiveQueryRequest });
      continue;
    }
    if (!isPlainObject(request) || !Array.isArray(fieldRefs) || fieldRefs.length > shared.length) return invalidFields;
    const fields: unknown[] = [];
    for (const index of fieldRefs as unknown[]) {
      if (typeof index !== "number" || !Object.hasOwn(shared, index)) return invalidFields;
      expandedBytes += sizes[index]!;
      if (expandedBytes > MAX_LIVE_BATCH_EXPANDED_BYTES) return { ok: false, error: "The batch is too large." };
      fields.push(shared[index]);
    }
    items.push({ id, request: { ...request, fields } as LiveQueryRequest });
  }
  return { ok: true, items };
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const v = obj[key];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(",")}}`;
}

/** How a local source's text is read as the field's type. */
const parsing = (f: Field) => ({
  ...(f.dateFormat !== undefined && { dateFormat: f.dateFormat }),
  ...(f.decimalSeparator !== undefined && { decimalSeparator: f.decimalSeparator }),
  ...(semanticOf(f) === "percent" && { semantic: "percent" as const }),
});

/** Only what affects SQL generation, so cosmetic edits never invalidate live caches or re-query BigQuery. */
export function liveQuerySchemaSignature(
  ds: Pick<DataSource, "fields" | "parameters" | "bigquery" | "postgres" | "liveTable" | "snapshot"> | undefined,
): string {
  if (!ds) return "";
  const fields = [...ds.fields]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((f) => ({
      id: f.id,
      type: f.type,
      ...parsing(f),
      ...(f.nativeType !== undefined && { nativeType: f.nativeType }),
      ...(f.formula !== undefined && { formula: f.formula }),
      ...(f.defaultAgg !== undefined && { defaultAgg: f.defaultAgg }),
    }));
  const parameters = ds.parameters?.length
    ? [...ds.parameters]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((p) => ({
          id: p.id,
          type: p.type,
          defaultValue: p.defaultValue,
          ...(p.allowed !== undefined && { allowed: p.allowed }),
        }))
    : undefined;
  const bigquery = ds.bigquery
    ? {
        projectId: ds.bigquery.projectId,
        datasetId: ds.bigquery.datasetId,
        tableId: ds.bigquery.tableId,
        ...(ds.bigquery.billingProjectId !== undefined && { billingProjectId: ds.bigquery.billingProjectId }),
        ...(ds.bigquery.location !== undefined && { location: ds.bigquery.location }),
      }
    : undefined;
  const postgres = ds.postgres ? { schema: ds.postgres.schema, table: ds.postgres.table } : undefined;
  const liveTable = ds.liveTable
    ? { ...(ds.liveTable.catalog !== undefined && { catalog: ds.liveTable.catalog }), schema: ds.liveTable.schema, table: ds.liveTable.table }
    : undefined;
  // A refreshed data snapshot is new data under the same schema, so its answers must not be reused.
  const snapshot = ds.snapshot?.hash;
  const canonical = canonicalJson({ fields, ...(parameters && { parameters }), ...(bigquery && { bigquery }), ...(postgres && { postgres }), ...(liveTable && { liveTable }), ...(snapshot && { snapshot }) });
  return sha256HexFallback(utf8Encoder.encode(canonical));
}

export function projectFieldsForQuery(fields: readonly Field[]): Field[] {
  return [...fields]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((f) => ({
      id: f.id,
      sourceName: f.sourceName,
      name: f.id,
      type: f.type,
      role: f.role,
      ...parsing(f),
      ...(f.nativeType !== undefined && { nativeType: f.nativeType }),
      ...(f.formula !== undefined && { formula: f.formula }),
      ...(f.defaultAgg !== undefined && { defaultAgg: f.defaultAgg }),
    }));
}

export function projectParametersForQuery(parameters: readonly Parameter[] | undefined): Parameter[] | undefined {
  if (!parameters || parameters.length === 0) return undefined;
  return [...parameters]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((p) => ({
      id: p.id,
      name: p.id,
      type: p.type,
      defaultValue: p.defaultValue,
      ...(p.allowed !== undefined && { allowed: p.allowed }),
    }));
}

export const unlabelled = <T extends { label?: string }>(ref: T): T => {
  const { label: _label, ...rest } = ref;
  return rest as T;
};

/** Renaming a dimension or metric changes only what the chart shows, never what it queries. */
export function queryWithoutLabels(query: QuerySpec): QuerySpec {
  if (!query.dimensions.some((d) => d.label !== undefined) && !query.metrics.some((m) => m.label !== undefined)) return query;
  return { ...query, dimensions: query.dimensions.map(unlabelled), metrics: query.metrics.map(unlabelled) };
}

/** Style, layout and label edits produce an identical projection, so live charts never re-query on them. */
export function projectWidgetForQuery(widget: DataWidget): DataWidget {
  const {
    showTotals,
    pageSize,
    showSparkline,
    pivotRowTotals,
    pivotColumnTotals,
    histogramBinCount,
    histogramBinWidth,
    boxplotOutliers,
  } = widget.style;
  return {
    id: widget.id,
    type: widget.type,
    dataSourceId: widget.dataSourceId,
    layout: { x: 0, y: 0, w: 1, h: 1 },
    query: queryWithoutLabels(widget.query),
    style: {
      ...(showTotals !== undefined && { showTotals }),
      ...(pageSize !== undefined && { pageSize }),
      ...(showSparkline !== undefined && { showSparkline }),
      ...(pivotRowTotals !== undefined && { pivotRowTotals }),
      ...(pivotColumnTotals !== undefined && { pivotColumnTotals }),
      ...(histogramBinCount !== undefined && { histogramBinCount }),
      ...(histogramBinWidth !== undefined && { histogramBinWidth }),
      ...(boxplotOutliers !== undefined && { boxplotOutliers }),
    },
    ...(widget.drill !== undefined && { drill: widget.drill }),
    ...(widget.cascadeOptions !== undefined && { cascadeOptions: widget.cascadeOptions }),
    ...(widget.dateRangeDimension !== undefined && { dateRangeDimension: widget.dateRangeDimension }),
    ...(widget.dateRange !== undefined && { dateRange: widget.dateRange }),
    ...(widget.comparison !== undefined && { comparison: widget.comparison }),
    ...(widget.optionalMetrics !== undefined && { optionalMetrics: widget.optionalMetrics.map(unlabelled) }),
  };
}

export function liveQueryCacheKey(reportId: string, request: LiveQueryRequest): string {
  const { bypassCache: _bypass, ...stable } = request;
  return canonicalJson({ reportId, request: stable });
}

export function liveWidgetBaseKey(request: Omit<LiveWidgetQueryRequest, "anchors" | "onlyKeys" | "bypassCache">): string {
  return canonicalJson(request);
}

/**
 * Once an all-time sparkline's date anchor resolves, the follow-up asks only for the sparkline keys when a settled result
 * for the same unanchored request exists, so the server does not re-run `main`; otherwise the full bundle.
 */
export function selectSparklineOnlyKeys(input: {
  baseKey: string;
  snapshotBaseKey: string | null;
  snapshotUsedSparklineOnlyKeys: boolean;
  onlyAddsSparkline: boolean;
  plannedSparkline: boolean;
  plannedSparklineComparison: boolean;
}): readonly ChartQueryKey[] | undefined {
  if (!input.plannedSparkline) return undefined;
  if (input.snapshotBaseKey !== input.baseKey) return undefined;
  if (!input.onlyAddsSparkline && !input.snapshotUsedSparklineOnlyKeys) return undefined;
  return input.plannedSparklineComparison ? ["sparkline", "sparklineComparison"] : ["sparkline"];
}

export function mergeLiveWidgetResults(
  previous: ChartQueryBundle<QueryResult> | null,
  incoming: Partial<ChartQueryBundle<QueryResult>>,
  onlyKeys?: readonly ChartQueryKey[],
): ChartQueryBundle<QueryResult> | null {
  if (onlyKeys && onlyKeys.length > 0) {
    if (!previous) return incoming.main ? (incoming as ChartQueryBundle<QueryResult>) : null;
    if (onlyKeys.every((k) => previous[k] === incoming[k])) return previous;
    return { ...previous, ...incoming, main: incoming.main ?? previous.main };
  }
  return incoming.main ? (incoming as ChartQueryBundle<QueryResult>) : null;
}

/** Unrelated filters (other sources, the widget's own cross-filter, controls targeting other widgets) must not change the request or bust the cache. */
export function scopeFiltersForWidget(
  widget: Pick<DataWidget, "id" | "dataSourceId">,
  filters: FilterState,
): FilterState {
  const out: FilterState = {};
  for (const key of Object.keys(filters).sort()) {
    const entry = filters[key];
    if (!entry || !filterAppliesToWidget(entry, widget)) continue;
    if (entry.targetWidgetIds !== undefined) {
      const { targetWidgetIds: _targets, ...scoped } = entry;
      out[key] = scoped as ActiveFilter;
    } else {
      out[key] = entry;
    }
  }
  return out;
}

export function scopeWidgetInteraction(
  widget: Pick<DataWidget, "id" | "dataSourceId" | "type" | "style">,
  interaction: WidgetQueryInteraction,
): WidgetQueryInteraction {
  const filters = scopeFiltersForWidget(widget, interaction.filters);
  const path = interaction.drill[widget.id];
  const drill = path && path.length > 0 ? { [widget.id]: path } : {};
  const sortOverride = (widget.type === "table" || widget.type === "pivot") && interaction.tableSort && Object.hasOwn(interaction.tableSort, widget.id)
    ? { [widget.id]: interaction.tableSort[widget.id]! }
    : undefined;
  const tablePage = widget.type === "table" && widget.style.pageSize !== undefined
    ? (interaction.tablePage ?? 0)
    : undefined;
  const choice = interaction.metricChoice?.[widget.id];
  const metricChoice = choice !== undefined ? { [widget.id]: choice } : undefined;
  return {
    filters,
    drill,
    ...(sortOverride !== undefined && { tableSort: sortOverride }),
    ...(tablePage !== undefined && { tablePage }),
    ...(metricChoice !== undefined && { metricChoice }),
  };
}

export function scopeControlFilters(
  widget: Pick<DataWidget, "id" | "dataSourceId" | "cascadeOptions">,
  filters: FilterState,
): FilterState {
  if (widget.cascadeOptions === false) return {};
  return scopeFiltersForWidget(widget, filters);
}

export function resolveSourceParameters(
  ds: Pick<DataSource, "parameters"> | undefined,
  values: ParameterState,
): ParameterState | undefined {
  const params = ds?.parameters;
  if (!params || params.length === 0) return undefined;
  const out: ParameterState = {};
  for (const param of [...params].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    out[param.id] = resolveParameterValue(param, values);
  }
  return out;
}
