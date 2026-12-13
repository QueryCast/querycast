import { useEffect, useEffectEvent, useState } from "react";
import { isLiveSource, type DataSource, type Field, type ParameterState } from "../document/types";
import { previewRows, type ParseStats } from "../data/csv";
import { query } from "../data/duckdb";
import type { QueryResult } from "../query/result";
import { tableFor } from "../data/tables";
import { parameterBindings } from "../query/parameters";
import { buildDistinctValuesQuery } from "../query/sql";
import { parseStatsWithRawTable } from "../data/rawTable";
import { useDataStatus, type SourceState } from "../data/status";
import { useUiStore } from "../ui/store";

const NO_PARAMS: ParameterState = {};

/** A live source (BigQuery) has no local table, and previews or profiles of it would be billed full-table scans. */
export function shouldQueryTypedTable(ds: Pick<DataSource, "kind">, ready: SourceState | undefined): boolean {
  return !isLiveSource(ds) && ready !== undefined && ready !== "none" && ready !== "needs-file" && ready !== "loading";
}

function useTypedTableQuery<T>(ds: DataSource, fetcher: (ds: DataSource) => Promise<T>, key = ""): T | null {
  const version = useDataStatus((s) => s.versions[ds.id] ?? 0);
  const ready = useDataStatus((s) => s.sources[ds.id]?.state);
  const [value, setValue] = useState<T | null>(null);
  const live = isLiveSource(ds);
  const active = shouldQueryTypedTable(ds, ready);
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
  return live ? null : value;
}

export function usePreviewRows(ds: DataSource): QueryResult | null {
  return useTypedTableQuery(ds, (d) => previewRows(d, 20));
}

export function useDistinctValues(ds: DataSource, field: Field, enabled: boolean): (string | null)[] | null {
  const hasParams = Boolean(ds.parameters?.length);
  const paramValues = useUiStore((s) => (hasParams ? s.parameters : NO_PARAMS));
  const bindings = hasParams ? parameterBindings(ds, paramValues) : undefined;
  const paramSig = bindings ? JSON.stringify(bindings.map((b) => [b.id, b.value])) : "";
  const signature = enabled ? `${field.id}:${field.type}:${field.formula ?? ""}:${paramSig}` : "";
  const values = useTypedTableQuery(
    ds,
    async (d) => {
      if (!enabled) return null;
      const sql = buildDistinctValuesQuery(
        { fieldId: field.id },
        { table: tableFor(d.id), fields: d.fields, ...(bindings && bindings.length > 0 ? { parameters: bindings } : {}) },
        [],
        5000,
      );
      const result = await query(sql);
      return result.rows.map((row) => (row[0] === null || row[0] === undefined ? null : String(row[0])));
    },
    signature,
  );
  return enabled ? values : null;
}

export function useParseStats(ds: DataSource): ParseStats | null {
  return useTypedTableQuery(ds, parseStatsWithRawTable);
}
