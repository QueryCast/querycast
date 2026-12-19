/**
 * The browser sends only query specs, never SQL; the server compiles them with the shared planner. For viewers and share
 * links the server ignores inline widget, filters, periods, calendar, fields and parameters and loads its own rows, so a
 * viewer cannot alter queries; editors may send drafts. Imported by the server: no browser, React or DuckDB imports.
 */
import type {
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
  /** `liveQuerySchemaSignature(ds)`, so the server can detect stale schema definitions. */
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

const SHARED_VALUE_KEYS = [
  "sourceRevision",
  "calendar",
  "savedFilters",
  "parameters",
  "sourceParameters",
  "namedPeriods",
  "anchors",
  "snapshot",
  "versionId",
  "filters",
] as const;

type SharedValueKey = (typeof SHARED_VALUE_KEYS)[number];
const SHARED_VALUE_KEY_SET: ReadonlySet<string> = new Set(SHARED_VALUE_KEYS);
const ALLOWED_SHARED_KEYS: ReadonlySet<string> = new Set(["fields", "values"]);
const MIN_SHARED_VALUE_BYTES = 24;

export type LiveBatchItemRequest = {
  id: string;
  request: LiveQueryRequest;
};

export type LiveBatchItemRefs = Partial<Record<SharedValueKey, number>> & {
  fields?: number[];
  interactionFilters?: number;
};

export type LiveBatchShared = {
  fields?: Field[];
  values?: unknown[];
};

export type LiveBatchWireItem = {
  id: string;
  request: Record<string, unknown>;
  refs?: LiveBatchItemRefs;
};

export type LiveBatchRequest = {
  requests: LiveBatchItemRequest[];
};

export type LiveBatchWireRequest = {
  requests: LiveBatchWireItem[];
  shared?: LiveBatchShared;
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

function isValidIndex(value: unknown, length: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < length;
}

/** Deduplicates repeated fields and shared request values once per batch at the HTTP transport boundary. */
export function encodeLiveBatch(items: readonly LiveBatchItemRequest[]): LiveBatchWireRequest {
  if (items.length <= 1) {
    return {
      requests: items.map((item) => ({
        id: item.id,
        request: item.request as unknown as Record<string, unknown>,
      })),
    };
  }

  const fieldCounts = new Map<string, number>();
  const itemFieldKeys: (string[] | null)[] = items.map((item) => {
    const fields = item.request.fields;
    if (!Array.isArray(fields) || fields.length === 0) return null;
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const field of fields) {
      const key = JSON.stringify(field);
      if (seen.has(key)) return null;
      seen.add(key);
      keys.push(key);
    }
    for (const key of keys) fieldCounts.set(key, (fieldCounts.get(key) ?? 0) + 1);
    return keys;
  });

  const valueCounts = new Map<string, number>();
  const countValue = (val: unknown): string | null => {
    if (val === undefined) return null;
    const key = JSON.stringify(val);
    if (typeof key !== "string" || key.length < MIN_SHARED_VALUE_BYTES) return null;
    valueCounts.set(key, (valueCounts.get(key) ?? 0) + 1);
    return key;
  };

  const itemValueKeys: (Partial<Record<SharedValueKey | "interactionFilters", string>>)[] = items.map((item) => {
    const rec = item.request as unknown as Record<string, unknown>;
    const keys: Partial<Record<SharedValueKey | "interactionFilters", string>> = {};
    for (const prop of SHARED_VALUE_KEYS) {
      const key = countValue(rec[prop]);
      if (key !== null) keys[prop] = key;
    }
    if (item.request.kind === "widget" && isPlainObject(item.request.interaction)) {
      const key = countValue(item.request.interaction.filters);
      if (key !== null) keys.interactionFilters = key;
    }
    return keys;
  });

  const sharedFields: Field[] = [];
  const fieldIndexByKey = new Map<string, number>();
  const sharedValues: unknown[] = [];
  const valueIndexByKey = new Map<string, number>();

  const internValue = (key: string, value: unknown): number => {
    let idx = valueIndexByKey.get(key);
    if (idx === undefined) {
      idx = sharedValues.length;
      valueIndexByKey.set(key, idx);
      sharedValues.push(value);
    }
    return idx;
  };

  const wireItems: LiveBatchWireItem[] = items.map((item, i) => {
    const req = item.request as unknown as Record<string, unknown>;
    let wireReq: Record<string, unknown> | null = null;
    const ensureClone = () => (wireReq ??= { ...req });
    const refs: LiveBatchItemRefs = {};
    let hasRefs = false;

    const fKeys = itemFieldKeys[i];
    if (fKeys && fKeys.some((k) => (fieldCounts.get(k) ?? 0) >= 2)) {
      const fields = item.request.fields!;
      const indices: number[] = [];
      for (let j = 0; j < fields.length; j++) {
        const key = fKeys[j]!;
        let idx = fieldIndexByKey.get(key);
        if (idx === undefined) {
          idx = sharedFields.length;
          fieldIndexByKey.set(key, idx);
          sharedFields.push(fields[j]!);
        }
        indices.push(idx);
      }
      delete ensureClone().fields;
      refs.fields = indices;
      hasRefs = true;
    }

    const vKeys = itemValueKeys[i]!;
    for (const prop of SHARED_VALUE_KEYS) {
      const key = vKeys[prop];
      if (key !== undefined && (valueCounts.get(key) ?? 0) >= 2) {
        refs[prop] = internValue(key, req[prop]);
        delete ensureClone()[prop];
        hasRefs = true;
      }
    }

    const filterKey = vKeys.interactionFilters;
    if (filterKey !== undefined && (valueCounts.get(filterKey) ?? 0) >= 2 && item.request.kind === "widget") {
      const { filters, ...restInteraction } = item.request.interaction;
      refs.interactionFilters = internValue(filterKey, filters);
      ensureClone().interaction = restInteraction;
      hasRefs = true;
    }

    return hasRefs
      ? { id: item.id, request: wireReq ?? req, refs }
      : { id: item.id, request: wireReq ?? req };
  });

  if (sharedFields.length === 0 && sharedValues.length === 0) {
    return { requests: wireItems };
  }
  const shared: LiveBatchShared = {
    ...(sharedFields.length > 0 && { fields: sharedFields }),
    ...(sharedValues.length > 0 && { values: sharedValues }),
  };
  return { shared, requests: wireItems };
}

export type DecodedLiveBatch =
  | { ok: true; items: LiveBatchItemRequest[] }
  | { ok: false; error: string };

/** Validates and expands a compact (or legacy inline) batch body back into full `LiveBatchItemRequest` items. */
export function decodeLiveBatch(raw: unknown): DecodedLiveBatch {
  if (!isPlainObject(raw) || !Array.isArray(raw.requests) || raw.requests.length === 0 || raw.requests.length > MAX_LIVE_BATCH_ITEMS) {
    return { ok: false, error: "Expected a non-empty batch of query specs." };
  }

  let sharedFields: Field[] | undefined;
  let sharedValues: unknown[] | undefined;
  if (raw.shared !== undefined) {
    if (!isPlainObject(raw.shared)) {
      return { ok: false, error: "Invalid shared batch data." };
    }
    for (const key of Object.keys(raw.shared)) {
      if (!ALLOWED_SHARED_KEYS.has(key)) {
        return { ok: false, error: "Invalid shared batch data." };
      }
    }
    if (raw.shared.fields !== undefined) {
      if (!Array.isArray(raw.shared.fields) || !raw.shared.fields.every(isPlainObject)) {
        return { ok: false, error: "Invalid shared batch fields." };
      }
      sharedFields = raw.shared.fields as Field[];
    }
    if (raw.shared.values !== undefined) {
      if (!Array.isArray(raw.shared.values)) {
        return { ok: false, error: "Invalid shared batch values." };
      }
      sharedValues = raw.shared.values;
    }
  }

  const fieldSizes = sharedFields ? new Array<number | undefined>(sharedFields.length) : [];
  const valueSizes = sharedValues ? new Array<number | undefined>(sharedValues.length) : [];
  let expandedBytes = 0;

  const chargeSize = (cache: (number | undefined)[], list: readonly unknown[], idx: number): boolean => {
    let size = cache[idx];
    if (size === undefined) {
      const json = JSON.stringify(list[idx]);
      size = json === undefined ? 0 : utf8Encoder.encode(json).byteLength;
      cache[idx] = size;
    }
    expandedBytes += size;
    return expandedBytes <= MAX_LIVE_BATCH_EXPANDED_BYTES;
  };

  const items: LiveBatchItemRequest[] = [];
  const seenIds = new Set<string>();
  for (const entry of raw.requests) {
    if (!isPlainObject(entry) || typeof entry.id !== "string" || !entry.id || seenIds.has(entry.id)) {
      return { ok: false, error: "Each batch item requires a unique id." };
    }
    seenIds.add(entry.id);

    if (entry.refs === undefined) {
      items.push({ id: entry.id, request: entry.request as LiveQueryRequest });
      continue;
    }

    if (!isPlainObject(entry.refs) || !isPlainObject(entry.request)) {
      return { ok: false, error: "Invalid batch item references." };
    }

    const rebuilt: Record<string, unknown> = { ...entry.request };
    for (const refKey of Object.keys(entry.refs)) {
      const refVal = entry.refs[refKey];
      if (refKey === "fields") {
        if (!sharedFields || Object.hasOwn(entry.request, "fields") || !Array.isArray(refVal)) {
          return { ok: false, error: "Invalid batch field reference." };
        }
        const seenIdx = new Set<number>();
        const fields: Field[] = [];
        for (const idx of refVal) {
          if (!isValidIndex(idx, sharedFields.length) || seenIdx.has(idx)) {
            return { ok: false, error: "Invalid batch field reference." };
          }
          seenIdx.add(idx);
          if (!chargeSize(fieldSizes, sharedFields, idx)) {
            return { ok: false, error: "Batch payload exceeds size limit." };
          }
          fields.push(sharedFields[idx]!);
        }
        rebuilt.fields = fields;
      } else if (refKey === "interactionFilters") {
        if (
          !sharedValues ||
          entry.request.kind !== "widget" ||
          !isPlainObject(entry.request.interaction) ||
          Object.hasOwn(entry.request.interaction, "filters") ||
          !isValidIndex(refVal, sharedValues.length) ||
          sharedValues[refVal] === undefined
        ) {
          return { ok: false, error: "Invalid batch filter reference." };
        }
        if (!chargeSize(valueSizes, sharedValues, refVal)) {
          return { ok: false, error: "Batch payload exceeds size limit." };
        }
        rebuilt.interaction = { ...entry.request.interaction, filters: sharedValues[refVal] };
      } else if (SHARED_VALUE_KEY_SET.has(refKey)) {
        if (
          !sharedValues ||
          Object.hasOwn(entry.request, refKey) ||
          !isValidIndex(refVal, sharedValues.length) ||
          sharedValues[refVal] === undefined
        ) {
          return { ok: false, error: "Invalid batch value reference." };
        }
        if (!chargeSize(valueSizes, sharedValues, refVal)) {
          return { ok: false, error: "Batch payload exceeds size limit." };
        }
        rebuilt[refKey] = sharedValues[refVal];
      } else {
        return { ok: false, error: "Invalid batch item references." };
      }
    }

    items.push({ id: entry.id, request: rebuilt as LiveQueryRequest });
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
  ds: Pick<DataSource, "fields" | "parameters" | "bigquery" | "postgres" | "snapshot"> | undefined,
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
  // A refreshed data snapshot is new data under the same schema, so its answers must not be reused.
  const snapshot = ds.snapshot?.hash;
  const canonical = canonicalJson({ fields, ...(parameters && { parameters }), ...(bigquery && { bigquery }), ...(postgres && { postgres }), ...(snapshot && { snapshot }) });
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
  const { showTotals, pageSize, showSparkline, pivotRowTotals, pivotColumnTotals } = widget.style;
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

/** Unrelated filters (other sources, the widget's own cross-filter) must not change the request or bust the cache. */
export function scopeFiltersForWidget(
  widget: Pick<DataWidget, "id" | "dataSourceId">,
  filters: FilterState,
): FilterState {
  const out: FilterState = {};
  for (const key of Object.keys(filters).sort()) {
    const entry = filters[key];
    if (!entry || entry.dataSourceId !== widget.dataSourceId || entry.sourceWidgetId === widget.id) continue;
    out[key] = entry;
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
  const sortOverride = widget.type === "table" && interaction.tableSort && Object.hasOwn(interaction.tableSort, widget.id)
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
