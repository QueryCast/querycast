import { useEffect, useState } from "react";
import { fetchBigQueryPreview, useBigQueryBindings } from "../../app/bigqueryBindings";
import { fetchPostgresPreview, usePostgresBindings } from "../../app/postgresBindings";
import { googleConnectionDeps, libraryMode } from "../../app/library";
import { semanticOf } from "../../document/fieldSemantics";
import { isLiveSource, type DataSource } from "../../document/types";
import { usePreviewRows } from "../../hooks/useTypedTableInfo";
import { useActiveReportId } from "../../hooks/useUntracked";
import type { QueryResult } from "../../query/result";
import { FieldTypeIcon } from "../FieldTypeIcon";
import { Spinner } from "../ui/Spinner";

function formatCell(v: unknown): { text: string; muted?: boolean; right?: boolean } {
  if (v === null || v === undefined) return { text: "—", muted: true };
  if (typeof v === "number") return { text: v.toLocaleString(undefined, { maximumFractionDigits: 6 }), right: true };
  if (typeof v === "boolean") return { text: String(v) };
  if (typeof v === "string") return { text: v.replace(/T00:00:00$/, "") };
  return { text: String(v) };
}

function useLivePreviewRows(ds: DataSource): { preview: QueryResult | null; error: string | null; loading: boolean } {
  const live = isLiveSource(ds);
  const postgres = ds.kind === "postgres";
  const bqRevision = useBigQueryBindings((s) => (live && !postgres ? (s.bindings[ds.id]?.revision ?? 0) : 0));
  const pgRevision = usePostgresBindings((s) => (postgres ? (s.bindings[ds.id]?.revision ?? 0) : 0));
  const revision = postgres ? pgRevision : bqRevision;
  const [state, setState] = useState<{ key: string; preview: QueryResult | null; error: string | null }>({
    key: "",
    preview: null,
    error: null,
  });

  const reportId = useActiveReportId();
  const key = live && reportId && libraryMode() === "server" ? `${reportId}:${ds.id}:${revision}` : "";

  useEffect(() => {
    if (!key || !reportId) return;
    let cancelled = false;
    const fetchPreview = postgres ? fetchPostgresPreview : fetchBigQueryPreview;
    void fetchPreview(googleConnectionDeps(), reportId, ds.id).then((res) => {
      if (cancelled) return;
      if (res.ok) setState({ key, preview: res.result, error: null });
      else {
        if (res.code === "not_editor") {
          if (postgres) usePostgresBindings.getState().markNotEditor(ds.id);
          else useBigQueryBindings.getState().markNotEditor(ds.id);
        }
        setState({ key, preview: null, error: res.error });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [key, reportId, ds.id, postgres]);

  if (!live) return { preview: null, error: null, loading: false };
  if (!key) return { preview: null, error: "Connect this report to a server to preview its rows.", loading: false };
  if (state.key !== key) return { preview: null, error: null, loading: true };
  return { preview: state.preview, error: state.error, loading: false };
}

export function PreviewTable({ ds }: { ds: DataSource }) {
  const duckPreview = usePreviewRows(ds);
  const bq = useLivePreviewRows(ds);

  if (isLiveSource(ds)) {
    if (bq.loading) {
      return (
        <div className="flex items-center gap-2 px-4 py-6 text-xs text-zinc-400">
          <Spinner size={12} className="text-indigo-600" /> Loading preview…
        </div>
      );
    }
    if (bq.error) {
      return (
        <div role="alert" className="px-4 py-4 text-xs text-zinc-500">
          {bq.error}
        </div>
      );
    }
    if (!bq.preview) return <div className="px-4 py-6 text-xs text-zinc-400">No preview rows available.</div>;
    return <PreviewGrid ds={ds} preview={bq.preview} />;
  }

  if (!duckPreview) return <div className="px-4 py-6 text-xs text-zinc-400">Loading preview…</div>;
  return <PreviewGrid ds={ds} preview={duckPreview} />;
}

function PreviewGrid({ ds, preview }: { ds: DataSource; preview: QueryResult }) {
  const fieldById = new Map(ds.fields.map((f) => [f.id, f]));
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-xs">
        <thead>
          <tr className="border-b border-zinc-200 bg-zinc-50">
            {preview.columns.map((c) => {
              const f = fieldById.get(c);
              return (
                <th key={c} className={`whitespace-nowrap px-3 py-1.5 font-medium text-zinc-600 ${f?.type === "number" ? "text-right" : "text-left"}`}>
                  <span className="inline-flex items-center gap-1.5 text-left">
                    {f && <FieldTypeIcon type={f.type} role={f.role} semantic={semanticOf(f)} size={12} />}
                    {f?.name ?? c}
                  </span>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {preview.rows.map((row, i) => (
            <tr key={i} className="border-b border-zinc-100 last:border-0">
              {row.map((v, j) => {
                const cell = formatCell(v);
                return (
                  <td
                    key={j}
                    className={`whitespace-nowrap px-3 py-1 tabular-nums ${cell.muted ? "text-zinc-300" : "text-zinc-700"} ${cell.right ? "text-right" : ""}`}
                  >
                    {cell.text}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
