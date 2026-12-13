import { useState } from "react";
import { createPortal } from "react-dom";
import { CalculatedFieldDialog } from "./datasource/CalculatedFieldDialog";
import { isLiveSource, type DataSource } from "../document/types";
import { useUiStore } from "../ui/store";
import { refreshLiveSource, refreshSheet, removeDataSource } from "../data/actions";
import { useDataStatus } from "../data/status";
import { bigQueryFailureText, useBigQueryBindings } from "../app/bigqueryBindings";
import { postgresFailureText, usePostgresBindings } from "../app/postgresBindings";
import { useBoundSources } from "../app/sheetBindings";
import { bigQueryTablePath } from "../query/liveProtocol";
import { writeDraggedField } from "./canvas/fieldDrag";
import { FieldTypeIcon } from "./FieldTypeIcon";
import { semanticOf, TYPE_OPTION_LABELS, typeOptionOf } from "../document/fieldSemantics";
import { ReattachButton } from "./ReattachButton";
import { ReconnectButton, useBoundFailure, useReconnect, useSourcePrompt } from "./datasource/boundSourceHooks";
import { Button, IconButton } from "./ui/Button";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { Icon } from "./ui/Icon";
import { Notice } from "./ui/Notice";
import { Spinner } from "./ui/Spinner";

const LIVE_BADGES: Partial<Record<DataSource["kind"], string>> = { bigquery: "BQ", postgres: "PG" };

/** Where a live source's rows live, as its editors know it. */
function livePath(ds: DataSource): string | undefined {
  if (ds.bigquery) return bigQueryTablePath(ds.bigquery);
  if (ds.postgres) return `${ds.postgres.schema}.${ds.postgres.table}`;
  return undefined;
}

export function DataSourceItem({ ds }: { ds: DataSource }) {
  const [open, setOpen] = useState(true);
  const [addingField, setAddingField] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const openEditor = useUiStore((s) => s.openDataSource);
  const status = useDataStatus((s) => s.sources[ds.id]);
  const state = status?.state;
  const refreshingSheet = Boolean(status?.refreshingSheet);
  const sheetResult = status?.refreshSheetResult;
  const sheetBusy = refreshingSheet || state === "loading";
  // Kept up to date by the server: its refresh goes through the server.
  const bound = useBoundSources((s) => Boolean(s.bound[ds.id]));
  const bqBinding = useBigQueryBindings((s) => (ds.kind === "bigquery" ? s.bindings[ds.id] : undefined));
  const pgBinding = usePostgresBindings((s) => (ds.kind === "postgres" ? s.bindings[ds.id] : undefined));
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);
  const live = isLiveSource(ds);
  const bqFailure = shareViewOnly
    ? undefined
    : bqBinding?.failure
      ? bigQueryFailureText(bqBinding.failure, { ownConnection: bqBinding.canRebind, ...(bqBinding.owner && { owner: bqBinding.owner }) })
      : pgBinding?.failure
        ? postgresFailureText(pgBinding.failure, { ownConnection: pgBinding.canRebind, ...(pgBinding.owner && { owner: pgBinding.owner }) })
        : undefined;
  // Editors only: a lasting failure stopped its refresh (the data editor and the banner say why).
  const cantRefresh = Boolean(useBoundFailure(ds.id)?.lasting || bqFailure);
  const prompt = useSourcePrompt(ds);
  const reconnect = useReconnect(ds.id);
  const refreshLabel = bound || live ? "Refresh now" : "Refresh sheet";
  const bqPath = livePath(ds);
  const badge = LIVE_BADGES[ds.kind];

  return (
    <div className="mb-1">
      <div className="group flex items-center gap-1 rounded-md pr-1 hover:bg-zinc-50">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left"
          aria-expanded={open}
        >
          <Icon name="chevron" size={12} className={`shrink-0 text-zinc-400 transition-transform ${open ? "rotate-90" : ""}`} />
          <Icon name={ds.kind === "bigquery" ? "layers" : ds.kind === "postgres" ? "server" : "table"} size={14} className={`shrink-0 ${live ? "text-indigo-500" : "text-zinc-500"}`} />
          <span className="truncate text-[13px] font-medium text-zinc-800" title={bqPath ?? ds.name}>
            {ds.name}
          </span>
          {badge && (
            <span className="shrink-0 rounded bg-indigo-50 px-1 py-px text-[10px] font-semibold uppercase tracking-wide text-indigo-700 ring-1 ring-inset ring-indigo-200/80">
              {badge}
            </span>
          )}
          {cantRefresh && (
            <span title="Can't refresh: open the data source to see why" data-testid="sidebar-refresh-failure" className="shrink-0 text-amber-600">
              <Icon name="warning" size={12} />
              <span className="sr-only">Can't refresh</span>
            </span>
          )}
          {(state === "rebuilding" || (state === "loading" && !refreshingSheet)) && <Spinner size={11} className="shrink-0 text-indigo-600" />}
        </button>
        <span className={`hidden text-[11px] tabular-nums text-zinc-400 ${refreshingSheet ? "" : "lg:block lg:group-hover:hidden"}`}>
          {ds.rowCount !== undefined ? compact(ds.rowCount) : ""}
        </span>
        <div className={`flex shrink-0 items-center ${refreshingSheet ? "" : "lg:hidden lg:group-hover:flex"}`}>
          {(ds.kind === "sheets" || live) && (
            <IconButton
              label={refreshingSheet ? (live ? "Refreshing…" : "Refreshing sheet…") : refreshLabel}
              size="sm"
              disabled={sheetBusy}
              aria-busy={refreshingSheet || undefined}
              onClick={() => void (live ? refreshLiveSource(ds.id) : refreshSheet(ds.id))}
            >
              {refreshingSheet ? <Spinner size={12} className="text-indigo-600" /> : <Icon name="refresh" size={14} />}
            </IconButton>
          )}
          <IconButton label="Edit fields" size="sm" onClick={() => openEditor(ds.id)}>
            <Icon name="edit" size={14} />
          </IconButton>
          <IconButton
            label="Remove data source"
            size="sm"
            tone="destructive"
            onClick={() => setConfirmingRemove(true)}
          >
            <Icon name="trash" size={14} />
          </IconButton>
        </div>
      </div>
      {bqPath && (
        <div className="mx-2 mb-1 truncate font-mono text-[11px] text-zinc-400" title={bqPath}>
          {bqPath}
        </div>
      )}
      {bqFailure && (
        <Notice tone="warning" className="mx-2 mb-1" data-testid="sidebar-bigquery-failure">
          {bqFailure}
        </Notice>
      )}
      {refreshingSheet && (
        <Notice tone="info" className="mx-2 mb-1" icon={<Spinner size={12} className="shrink-0 text-indigo-600" />}>
          <span className="font-medium">Refreshing…</span>
        </Notice>
      )}
      {!refreshingSheet && sheetResult?.kind === "ok" && (
        <Notice tone="success" className="mx-2 mb-1">
          <span className="font-medium">
            {sheetResult.message ?? (sheetResult.rowCount !== undefined ? `Refreshed · ${compact(sheetResult.rowCount)}` : "Sheet up to date")}
          </span>
        </Notice>
      )}
      {!refreshingSheet && sheetResult?.kind === "error" && (
        <Notice tone="error" className="mx-2 mb-1">
          {sheetResult.message}
        </Notice>
      )}
      {state === "needs-file" && (
        <div className="mx-2 mb-1 rounded bg-amber-50 p-2 text-amber-800">
          <ReattachButton source={ds} />
        </div>
      )}
      {prompt && state !== "needs-file" && (
        <Notice
          tone={prompt.kind === "bind-failed" ? "error" : "warning"}
          role={prompt.kind === "bind-failed" ? "alert" : "none"}
          className="mx-2 mb-1"
          data-testid="sidebar-reconnect"
          action={
            prompt.kind === "pick-tab" ? (
              <Button variant="secondary" size="sm-xs" className="shrink-0" disabled={sheetBusy} onClick={() => openEditor(ds.id)}>
                Pick the tab
              </Button>
            ) : (
              <ReconnectButton reconnect={reconnect} disabled={sheetBusy} retry={prompt.kind === "bind-failed"} compact />
            )
          }
        >
          <span className="font-medium">
            {prompt.kind === "pick-tab" ? "Pick the tab to keep this data up to date" : prompt.kind === "bind-failed" ? "Not kept up to date" : "Not connected"}
          </span>
          {prompt.kind === "bind-failed" && <span className="block text-[11px]">{prompt.error}</span>}
        </Notice>
      )}
      {reconnect.outcome?.kind === "error" && (
        <Notice tone="error" className="mx-2 mb-1">
          {reconnect.outcome.message}
        </Notice>
      )}
      {reconnect.outcome?.kind === "success" && (
        <Notice tone="success" className="mx-2 mb-1" data-testid="sidebar-reconnected">
          <span className="font-medium">{reconnect.outcome.message}</span>
        </Notice>
      )}
      {open && (
        <ul className="ml-3 border-l border-zinc-100 py-0.5 pl-1.5">
          {ds.fields.map((f) => (
            <li key={f.id}>
              <button
                type="button"
                draggable
                onDragStart={(e) => writeDraggedField(e.dataTransfer, { dataSourceId: ds.id, fieldId: f.id })}
                onClick={() => openEditor(ds.id)}
                className="flex w-full cursor-grab items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-zinc-50 active:cursor-grabbing"
                title={`${f.name}: ${TYPE_OPTION_LABELS[typeOptionOf(f)].toLowerCase()}, ${f.role}.${f.description ? `\n${f.description}` : ""}\nDrag onto the page to create a chart.`}
              >
                <FieldTypeIcon type={f.type} role={f.role} semantic={semanticOf(f)} />
                <span className="truncate text-[13px] text-zinc-700">{f.name}</span>
              </button>
            </li>
          ))}
          <li>
            <button
              type="button"
              onClick={() => setAddingField(true)}
              className="flex w-full items-center gap-2 whitespace-nowrap rounded px-1.5 py-1 text-left text-[13px] text-indigo-700 hover:bg-zinc-50"
            >
              <Icon name="plus" size={14} className="shrink-0" />
              New calculated field
            </button>
          </li>
        </ul>
      )}
      {addingField && createPortal(
        <CalculatedFieldDialog sourceId={ds.id} onClose={() => setAddingField(false)} />,
        document.body,
      )}
      {confirmingRemove &&
        createPortal(
          <ConfirmDialog
            title="Remove data source"
            confirmLabel="Remove"
            busyLabel="Removing…"
            busy={false}
            onCancel={() => setConfirmingRemove(false)}
            onConfirm={() => {
              setConfirmingRemove(false);
              removeDataSource(ds.id);
            }}
          >
            Remove "<span className="font-medium text-zinc-800">{ds.name}</span>" and any widgets that use it?
          </ConfirmDialog>,
          document.body,
        )}
    </div>
  );
}

function compact(n: number): string {
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n) + " rows";
}
