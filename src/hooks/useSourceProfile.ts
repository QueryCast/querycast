import { useEffect, useEffectEvent, useState } from "react";
import { isLiveSource, type DataSource, type Field } from "../document/types";
import { useLiveQuery } from "../data/liveQuery";
import type { ParseStats, SourceProfile } from "../data/sourceProfile";
import { fetchSourceProfile, sourceDraftKey } from "../data/sourceQueries";
import type { QueryResult } from "../query/result";
import type { LiveDistinctValuesRequest } from "../query/liveProtocol";
import { useDataStatus } from "../data/status";
import { useSourceRequest } from "./useSourceRequest";

const MAX_VALUES = 5000;

export type SourceProfileState = { profile: SourceProfile | null; error: string | null; loading: boolean };

/** The last profile stays while the next one loads, as charts keep their last result. */
export function useSourceProfile(ds: DataSource): SourceProfileState {
  const ready = useDataStatus((s) => s.sources[ds.id]?.state === "ready");
  const key = !isLiveSource(ds) && ready ? sourceDraftKey(ds) : "";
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
  return profile && inFieldOrder(ds, profile.preview);
}

/** Fields are sent to the server sorted by id, so that is the order its columns come back in. */
function inFieldOrder(ds: DataSource, { columns, rows }: QueryResult): QueryResult {
  const order = ds.fields.map((field) => columns.indexOf(field.id)).filter((at) => at >= 0);
  return { columns: order.map((at) => columns[at]!), rows: rows.map((row) => order.map((at) => row[at])) };
}

export function useDistinctValues(ds: DataSource, field: Field, enabled: boolean): (string | null)[] | null {
  const ready = useDataStatus((s) => s.sources[ds.id]?.state === "ready");
  const asked = useSourceRequest(ds);
  const request: LiveDistinctValuesRequest | null =
    enabled && ready && asked && !isLiveSource(ds) ? asked({ kind: "distinctValues" as const, dimension: { fieldId: field.id }, limit: MAX_VALUES }) : null;
  const { outcome } = useLiveQuery(request);
  return request && outcome?.status === "ready" ? outcome.response.result.rows.map(firstText) : null;
}

const firstText = (row: unknown[]): string | null => (row[0] === null || row[0] === undefined ? null : String(row[0]));

export function useParseStats(ds: DataSource): ParseStats | null {
  return useSourceProfile(ds).profile?.parseStats ?? null;
}
