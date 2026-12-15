import { useLiveQuery } from "../../data/liveQuery";
import { useDocumentStore } from "../../document/store";
import type { DataSource, DataWidget, FilterState, ScalarValue } from "../../document/types";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import { useSavedFilters, useShownPageId } from "../../hooks/useSavedFilters";
import { useSourceParameters, useSqlSource } from "../../hooks/useSqlSource";
import { resolveCalendar, toIsoDate, type DateBounds } from "../../query/calendar";
import type { NumberBounds } from "../../query/controlClauses";
import { filtersFromOtherWidgets } from "../../query/effectiveSpec";
import {
  liveQuerySchemaSignature,
  projectFieldsForQuery,
  projectParametersForQuery,
  projectWidgetForQuery,
  scopeControlFilters,
  type LiveControlOptionsRequest,
  type LiveOptionsSearchRequest,
  type LiveRangeRequest,
} from "../../query/liveProtocol";
import { buildControlOptionsQuery, controlSavedFilterError, OPTION_LIMIT } from "../../query/options";
import { buildRangeQuery } from "../../query/sql";
import { useQuery } from "../../query/useQuery";
import { queriesOnServer, sendsDraftQueries, useUiStore } from "../../ui/store";

export type Option = { value: ScalarValue; count: number };

export type OptionsResult = {
  options: Option[];
  /** The first page of values did not cover everything: search runs in the database. */
  truncated: boolean;
  loading: boolean;
  total: number;
  error: string | null;
};

export type BoundsResult<T> = {
  bounds: T | null;
  error: string | null;
  loading: boolean;
};

const NONE: Option[] = [];

function toOptions(rows: unknown[][]): Option[] {
  return rows.map((r) => ({ value: (r[0] ?? null) as ScalarValue, count: Number(r[1] ?? 0) }));
}

function matchingOptions(options: Option[], needle: string): Option[] {
  const lower = needle.toLowerCase();
  return options.filter((o) => (o.value === null ? "(blank)" : String(o.value)).toLowerCase().includes(lower));
}

const NO_FILTERS: FilterState = {};

type Plan = { sql: string | null; error: string | null };

const NO_PLAN: Plan = { sql: null, error: null };

function tryPlan(build: () => string | null): Plan {
  try {
    return { sql: build(), error: null };
  } catch (e) {
    return { sql: null, error: e instanceof Error ? e.message : String(e) };
  }
}

export function useControlPlanError(ds: DataSource | undefined, widget: DataWidget): string | null {
  const source = useSqlSource(ds);
  const savedFilters = useSavedFilters(widget);
  if (!source || savedFilters.length === 0) return null;
  return controlSavedFilterError(source, savedFilters);
}

export function useOptions(ds: DataSource | undefined, widget: DataWidget, search: string): OptionsResult {
  const live = useUiStore((s) => queriesOnServer(ds, s));
  const filters = useUiStore((s) => (widget.cascadeOptions === false ? NO_FILTERS : s.filters));
  // Cross-filters from other widgets may be week or fiscal buckets, and calculated fields may reference parameters.
  const source = useSqlSource(ds);
  const savedFilters = useSavedFilters(widget);
  // A report control shows on several pages: the server applies the shown page's saved filters for a viewer.
  const pageId = useShownPageId();
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const calendar = resolveCalendar({ calendar: savedCalendar });
  const sendsDrafts = useUiStore(sendsDraftQueries);
  const liveParams = useSourceParameters(ds);
  const sourceRevision = live ? liveQuerySchemaSignature(ds) : "";
  const draftFields = live && ds && sendsDrafts ? projectFieldsForQuery(ds.fields) : undefined;
  const draftSourceParams = live && ds && sendsDrafts ? projectParametersForQuery(ds.parameters) : undefined;
  const sf = savedFilters.map((p) => p.filter);

  // Local planning validates dialect compatibility for live sources too (e.g. DialectError) without sending SQL.
  const basePlan = source ? tryPlan(() => buildControlOptionsQuery(widget, source, filters, "", savedFilters)) : NO_PLAN;

  const duckBase = useQuery(!live ? basePlan.sql : null);
  const liveBaseRequest: LiveControlOptionsRequest | null =
    live && ds && basePlan.sql !== null
      ? {
          kind: "controlOptions",
          dataSourceId: ds.id,
          sourceRevision,
          widgetId: widget.id,
          widget: projectWidgetForQuery(widget),
          calendar,
          filters: scopeControlFilters(widget, filters),
          ...(pageId && { pageId }),
          ...(sf.length > 0 && { savedFilters: sf }),
          ...(liveParams && { parameters: liveParams }),
          ...(draftFields && { fields: draftFields }),
          ...(draftSourceParams && { sourceParameters: draftSourceParams }),
        }
      : null;
  const liveBase = useLiveQuery(liveBaseRequest);

  const baseReady = live ? liveBase.outcome?.status === "ready" : duckBase?.status === "ready";
  const baseRows = live
    ? (liveBase.outcome?.status === "ready" ? liveBase.outcome.response.result.rows : null)
    : (duckBase?.status === "ready" ? duckBase.result.rows : null);
  const baseOptions = baseRows ? toOptions(baseRows) : NONE;
  const truncated = baseReady && baseOptions.length >= OPTION_LIMIT;

  const needle = search.trim();
  const debouncedNeedle = useDebouncedValue(needle, 150);
  const searchPlan =
    truncated && needle && needle === debouncedNeedle && source
      ? tryPlan(() => buildControlOptionsQuery(widget, source, filters, needle, savedFilters))
      : NO_PLAN;

  const duckFound = useQuery(!live ? searchPlan.sql : null);
  const dimension = widget.query.dimensions[0];
  // An editor's draft widget brings its own inline filters; a viewer's come from the saved report on the server.
  const dynamic = [
    ...(widget.cascadeOptions === false ? [] : filtersFromOtherWidgets(widget, filters)),
    ...(sendsDrafts ? widget.query.filters : []),
  ];
  const liveSearchRequest: LiveOptionsSearchRequest | null =
    live && ds && dimension && searchPlan.sql !== null
      ? {
          kind: "optionsSearch",
          dataSourceId: ds.id,
          sourceRevision,
          widgetId: widget.id,
          dimension,
          search: needle,
          limit: OPTION_LIMIT,
          calendar,
          ...(dynamic.length > 0 && { filters: dynamic }),
          ...(pageId && { pageId }),
          ...(sf.length > 0 && { savedFilters: sf }),
          ...(liveParams && { parameters: liveParams }),
          ...(draftFields && { fields: draftFields }),
          ...(draftSourceParams && { sourceParameters: draftSourceParams }),
        }
      : null;
  const liveFound = useLiveQuery(liveSearchRequest);

  const foundReady = live ? liveFound.outcome?.status === "ready" : duckFound?.status === "ready";
  const foundRows = live
    ? (liveFound.outcome?.status === "ready" ? liveFound.outcome.response.result.rows : null)
    : (duckFound?.status === "ready" ? duckFound.result.rows : null);
  const foundOptions = foundRows ? toOptions(foundRows) : NONE;

  const baseError = live
    ? (liveBase.outcome?.status === "error" ? liveBase.outcome.error : null)
    : (duckBase?.status === "error" ? duckBase.error : null);
  const foundError = live
    ? (liveFound.outcome?.status === "error" ? liveFound.outcome.error : null)
    : (duckFound?.status === "error" ? duckFound.error : null);
  const error = basePlan.error ?? searchPlan.error ?? baseError ?? foundError;

  const options = error
    ? NONE
    : !needle
      ? baseOptions
      : truncated
        ? (foundReady ? foundOptions : NONE)
        : matchingOptions(baseOptions, needle);

  const searching = truncated && !!needle && !foundReady;
  const total = baseOptions.reduce((n, o) => n + o.count, 0);
  return { options, truncated, loading: !error && (!baseReady || searching), total, error };
}

function useRangeQuery(ds: DataSource | undefined, widget: DataWidget, enabled: boolean) {
  const live = useUiStore((s) => queriesOnServer(ds, s));
  const dimension = widget.query.dimensions[0];
  const source = useSqlSource(enabled ? ds : undefined);
  const savedFilters = useSavedFilters(widget);
  // A report control shows on several pages: the server applies the shown page's saved filters for a viewer.
  const pageId = useShownPageId();
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const calendar = resolveCalendar({ calendar: savedCalendar });
  const sendsDrafts = useUiStore(sendsDraftQueries);
  const liveParams = useSourceParameters(enabled ? ds : undefined);
  const sourceRevision = live && enabled ? liveQuerySchemaSignature(ds) : "";
  const draftFields = live && enabled && ds && sendsDrafts ? projectFieldsForQuery(ds.fields) : undefined;
  const draftSourceParams = live && enabled && ds && sendsDrafts ? projectParametersForQuery(ds.parameters) : undefined;
  const sf = savedFilters.map((p) => p.filter);

  const plan =
    enabled && source && dimension
      ? tryPlan(() => buildRangeQuery({ fieldId: dimension.fieldId }, source, savedFilters))
      : NO_PLAN;

  const duckEntry = useQuery(!live && enabled ? plan.sql : null);
  const liveRequest: LiveRangeRequest | null =
    live && enabled && ds && dimension && plan.sql !== null
      ? {
          kind: "range",
          dataSourceId: ds.id,
          sourceRevision,
          widgetId: widget.id,
          dimension: { fieldId: dimension.fieldId },
          calendar,
          // As the server applies a viewer's saved widget's inline filters, an editor sends its draft's.
          ...(sendsDrafts && widget.query.filters.length > 0 && { filters: widget.query.filters }),
          ...(pageId && { pageId }),
          ...(sf.length > 0 && { savedFilters: sf }),
          ...(liveParams && { parameters: liveParams }),
          ...(draftFields && { fields: draftFields }),
          ...(draftSourceParams && { sourceParameters: draftSourceParams }),
        }
      : null;
  const liveEntry = useLiveQuery(liveRequest);

  const error =
    plan.error ??
    (live
      ? (liveEntry.outcome?.status === "error" ? liveEntry.outcome.error : null)
      : (duckEntry?.status === "error" ? duckEntry.error : null));
  const row = live
    ? (liveEntry.outcome?.status === "ready" ? liveEntry.outcome.response.result.rows[0] : undefined)
    : (duckEntry?.status === "ready" ? duckEntry.result.rows[0] : undefined);
  const ready = live ? liveEntry.outcome?.status === "ready" : duckEntry?.status === "ready";
  const loading = enabled && !error && !ready && (live ? liveRequest !== null : plan.sql !== null);
  return { row, ready, error, loading };
}

export function useNumberBounds(ds: DataSource | undefined, widget: DataWidget, enabled = true): BoundsResult<NumberBounds> {
  const { row, ready, error, loading } = useRangeQuery(ds, widget, enabled);
  if (error) return { bounds: null, error, loading: false };
  if (!ready) return { bounds: null, error: null, loading };
  const min = Number(row?.[0]);
  const max = Number(row?.[1]);
  const bounds = row?.[0] != null && row?.[1] != null && Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
  return { bounds, error: null, loading: false };
}

export function useDateBounds(ds: DataSource | undefined, widget: DataWidget, enabled = true): BoundsResult<DateBounds> {
  const { row, ready, error, loading } = useRangeQuery(ds, widget, enabled);
  if (error) return { bounds: null, error, loading: false };
  if (!ready) return { bounds: null, error: null, loading };
  const min = toIsoDate(row?.[0]);
  const max = toIsoDate(row?.[1]);
  return { bounds: min && max ? { min, max } : null, error: null, loading: false };
}
