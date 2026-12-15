import { useEffect, useEffectEvent, useState } from "react";
import { isLiveSource, type DataSource, type Field, type ParameterState } from "../document/types";
import { fieldParseStats, previewRows } from "../data/csv";
import { query } from "../data/duckdb";
import { useLiveQuery } from "../data/liveQuery";
import type { ParseStats, SourceProfile } from "../data/sourceProfile";
import { fetchSourceProfile, sourceDraftKey } from "../data/sourceQueries";
import type { QueryResult } from "../query/result";
import { tableFor } from "../data/tables";
import type { LiveDistinctValuesRequest } from "../query/liveProtocol";
import { parameterBindings } from "../query/parameters";
import { buildDistinctValuesQuery } from "../query/sql";
import { useDataStatus, type SourceState } from "../data/status";
import { queriesOnServer, useUiStore } from "../ui/store";
import { useSourceRequest } from "./useSourceRequest";

const NO_PARAMS: ParameterState = {};
const MAX_VALUES = 5000;

/** A live source (BigQuery) has no local table, and previews or profiles of it would be billed full-table scans. */
export function shouldQueryTypedTable(ds: Pick<DataSource, "kind">, ready: SourceState | undefined): boolean {
  return !isLiveSource(ds) && ready !== undefined && ready !== "none" && ready !== "needs-file" && ready !== "loading";
}

function useTypedTableQuery<T>(ds: DataSource, fetcher: (ds: DataSource) => Promise<T>, key = ""): T | null {
  const version = useDataStatus((s) => s.versions[ds.id] ?? 0);
  const ready = useDataStatus((s) => s.sources[ds.id]?.state);
  const onServer = useUiStore((s) => queriesOnServer(ds, s));
  const [value, setValue] = useState<T | null>(null);
  const active = !onServer && shouldQueryTypedTable(ds, ready);
  const runFetch = useEffectEvent(() => fetcher(ds));
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    runFetch().then(
      (v) => !cancelled && setValue(v),
      () => !cancelled && setValue(null),
    );
    return () => {
      cancelled = true;
    };
  }, [ds.id, version, active, key]);
  return onServer ? null : value;
}

export type SourceProfileState = { profile: SourceProfile | null; error: string | null; loading: boolean };

/** The last profile stays while the next one loads, as charts keep their last result. */
export function useSourceProfile(ds: DataSource): SourceProfileState {
  const wanted = useUiStore((s) => !isLiveSource(ds) && queriesOnServer(ds, s));
  const ready = useDataStatus((s) => s.sources[ds.id]?.state === "ready");
  const key = wanted && ready ? sourceDraftKey(ds) : "";
  const [settled, setSettled] = useState<{ key: string; dsId: string; profile: SourceProfile | null; error: string | null }>({ key: "", dsId: ds.id, profile: null, error: null });
  const load = useEffectEvent(() => fetchSourceProfile(ds));
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    load().then(
      (profile) => !cancelled && setSettled({ key, dsId: ds.id, profile, error: null }),
      (error: unknown) => !cancelled && setSettled((last) => ({ key, dsId: ds.id, profile: last.dsId === ds.id ? last.profile : null, error: error instanceof Error ? error.message : String(error) })),
    );
    return () => {
      cancelled = true;
    };
  }, [key, ds.id]);
  return {
    profile: settled.dsId === ds.id ? settled.profile : null,
    error: settled.key === key ? settled.error : null,
    loading: key !== "" && settled.key !== key,
  };
}

export function usePreviewRows(ds: DataSource): QueryResult | null {
  const { profile } = useSourceProfile(ds);
  const local = useTypedTableQuery(ds, (d) => previewRows(d, 20));
  return profile ? inFieldOrder(ds, profile.preview) : local;
}

/** Fields are sent to the server sorted by id, so that is the order its columns come back in. */
function inFieldOrder(ds: DataSource, { columns, rows }: QueryResult): QueryResult {
  const order = ds.fields.map((field) => columns.indexOf(field.id)).filter((at) => at >= 0);
  return { columns: order.map((at) => columns[at]!), rows: rows.map((row) => order.map((at) => row[at])) };
}

export function useDistinctValues(ds: DataSource, field: Field, enabled: boolean): (string | null)[] | null {
  const hasParams = Boolean(ds.parameters?.length);
  const paramValues = useUiStore((s) => (hasParams ? s.parameters : NO_PARAMS));
  const bindings = hasParams ? parameterBindings(ds, paramValues) : undefined;
  const paramSig = bindings ? JSON.stringify(bindings.map((b) => [b.id, b.value])) : "";
  const signature = enabled ? `${field.id}:${field.type}:${field.formula ?? ""}:${paramSig}` : "";
  const ready = useDataStatus((s) => s.sources[ds.id]?.state === "ready");
  const asked = useSourceRequest(ds);
  const request: LiveDistinctValuesRequest | null =
    enabled && ready && asked && !isLiveSource(ds) ? asked({ kind: "distinctValues" as const, dimension: { fieldId: field.id }, limit: MAX_VALUES }) : null;
  const { outcome } = useLiveQuery(request);
  const local = useTypedTableQuery(
    ds,
    async (d) => {
      if (!enabled) return null;
      const sql = buildDistinctValuesQuery(
        { fieldId: field.id },
        { table: tableFor(d.id), fields: d.fields, ...(bindings && bindings.length > 0 ? { parameters: bindings } : {}) },
        [],
        MAX_VALUES,
      );
      return (await query(sql)).rows.map(firstText);
    },
    signature,
  );
  if (!enabled) return null;
  return request ? (outcome?.status === "ready" ? outcome.response.result.rows.map(firstText) : null) : local;
}

const firstText = (row: unknown[]): string | null => (row[0] === null || row[0] === undefined ? null : String(row[0]));

export function useParseStats(ds: DataSource): ParseStats | null {
  const { profile } = useSourceProfile(ds);
  const local = useTypedTableQuery(ds, fieldParseStats);
  return profile?.parseStats ?? local;
}
