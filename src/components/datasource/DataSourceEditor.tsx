import type { KeyboardEvent } from "react";
import { formatExactTime, formatRelativeTime } from "../../app/formatTime";
import { useBoundSources } from "../../app/sheetBindings";
import { changeSheetCredentials, refreshDataSourceFields, refreshSheet } from "../../data/actions";
import { useDataStatus } from "../../data/status";
import { sheetDataCredentials } from "../../document/sheets";
import { useDocumentStore } from "../../document/store";
import { useNow } from "../../hooks/useUntracked";
import { isLiveSource, type DataCredentials, type DataSource } from "../../document/types";
import type { FailureNotice } from "../../app/refreshFailure";
import type { BoundState } from "../../app/sheetBindings";
import type { SourceStatus } from "../../data/status";
import { useUiStore } from "../../ui/store";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Spinner } from "../ui/Spinner";
import { BigQuerySection } from "./BigQuerySection";
import { PostgresSection } from "./PostgresSection";
import { ReconnectButton, useBoundFailure, useReconnect, useSourcePrompt, type Reconnect } from "./boundSourceHooks";
import { FieldTable } from "./FieldTable";
import { FreshnessSection } from "./FreshnessSection";
import { ModalShell } from "./ModalShell";
import { ParametersSection } from "./ParametersSection";
import { PreviewTable } from "./PreviewTable";
import { refreshFieldsMessage } from "./refreshFieldsMessage";
import { SheetTabSection } from "./SheetTabSection";

const CREDENTIAL_OPTIONS: { value: DataCredentials; label: string; description: string }[] = [
  {
    value: "owner",
    label: "Owner's",
    description: "Viewers see a saved data snapshot from your Google account.",
  },
  {
    value: "viewer",
    label: "Viewer's",
    description: "Each viewer signs in with Google to load live data they can access.",
  },
];

export function DataSourceEditor() {
  const id = useUiStore((s) => s.activeDataSourceId);
  const section = useUiStore((s) => s.activeDataSourceSection);
  const close = useUiStore((s) => s.closeDataSource);
  const ds = useDocumentStore((s) => s.report.dataSources.find((d) => d.id === id));
  const status = useDataStatus((s) => (id ? s.sources[id] : undefined));
  const binding = useBoundSources((s) => (id ? s.bound[id] : undefined));
  const failure = useBoundFailure(id ?? undefined);
  const reconnect = useReconnect(id ?? "");

  if (!id || !ds) return null;
  return <DataSourceEditorBody ds={ds} section={section} status={status} binding={binding} failure={failure} reconnect={reconnect} close={close} />;
}

function DataSourceEditorBody({
  ds,
  section,
  status,
  binding,
  failure,
  reconnect,
  close,
}: {
  ds: DataSource;
  section: "fields" | "parameters";
  status: SourceStatus | undefined;
  binding: BoundState | undefined;
  failure: FailureNotice | undefined;
  reconnect: Reconnect;
  close: () => void;
}) {
  const now = useNow();
  const updateDataSource = useDocumentStore((s) => s.updateDataSource);
  const prompt = useSourcePrompt(ds);
  const rebuilding = status?.state === "rebuilding";
  const refreshing = Boolean(status?.refreshingFields);
  const refreshResult = status?.refreshFieldsResult;
  const needsFile = status?.state === "needs-file" || status?.state === "none";
  const isPrivateSheet = ds.kind === "sheets" && ds.sheet?.private === true;
  const credentials = isPrivateSheet && ds.sheet ? sheetDataCredentials(ds.sheet) : undefined;
  const boundState = credentials === "owner" ? binding : undefined;
  const bound = boundState !== undefined;
  const lockedByOther = Boolean(boundState && !boundState.canRebind);
  // A lasting failure of the connection shows here; one of the sheet shows under its tab.
  const credentialFailure = failure?.area === "credentials" && failure.lasting ? failure : undefined;
  const refreshingNow = Boolean(status?.refreshingSheet);
  const refreshNowResult = bound ? status?.refreshSheetResult : undefined;
  const busy = status?.state === "loading" || rebuilding;

  return (
    <ModalShell label={`Data source: ${ds.name}`} onClose={close} liveEdits>
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 px-3 py-2.5 sm:flex-nowrap sm:gap-3 sm:px-4 sm:py-3">
        <div className="hidden size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-600 sm:flex">
          <Icon name="table" size={16} />
        </div>
        <div className="min-w-0 flex-1">
          <input
            value={ds.name}
            onChange={(e) => updateDataSource(ds.id, { name: e.target.value })}
            aria-label="Data source name"
            className="h-6 w-full max-w-sm rounded border border-transparent bg-transparent px-1 text-sm font-semibold text-zinc-900 outline-none hover:border-zinc-200 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100"
          />
          <div className="truncate px-1 text-xs text-zinc-500">
            {ds.fileName} · {ds.rowCount !== undefined ? `${ds.rowCount.toLocaleString()} rows` : "rows unknown"} ·{" "}
            {ds.fields.length} fields
          </div>
        </div>
        <IconButton label="Close" className="shrink-0 sm:order-last" onClick={close}>
          <Icon name="x" />
        </IconButton>
        <div className="flex w-full items-center justify-end gap-2 sm:w-auto sm:gap-3">
          {rebuilding && (
            <span className="flex shrink-0 items-center gap-1.5 text-xs text-zinc-500">
              <Spinner size={12} className="text-indigo-600" /> Applying…
            </span>
          )}
          {!rebuilding && !refreshing && refreshResult?.kind === "ok" && (
            <span
              role="status"
              aria-live="polite"
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700"
            >
              <Icon name="check" size={12} className="shrink-0" />
              {refreshFieldsMessage(refreshResult)}
            </span>
          )}
          {!isLiveSource(ds) && (
            <Button
              className="shrink-0 whitespace-nowrap"
              onClick={() => void refreshDataSourceFields(ds.id)}
              disabled={refreshing || rebuilding || needsFile}
              aria-busy={refreshing || undefined}
              title="Re-detect types from the data. Your overrides are kept."
            >
              {refreshing ? (
                <>
                  <Spinner size={12} className="shrink-0 text-indigo-600" /> Refreshing…
                </>
              ) : (
                <>
                  <Icon name="refresh" size={14} className="shrink-0" /> Refresh fields
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      {ds.kind === "bigquery" && <BigQuerySection key={ds.id} ds={ds} />}
      {ds.kind === "postgres" && <PostgresSection key={ds.id} ds={ds} />}

      {isPrivateSheet && <SheetTabSection key={ds.id} ds={ds} disabled={busy} pickTab={prompt?.kind === "pick-tab"} failure={failure} />}

      {isPrivateSheet && credentials && (
        <div className="border-b border-zinc-200 bg-zinc-50 px-3 py-3 sm:px-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-700">
              <Icon name="lock" size={14} className="shrink-0 text-zinc-500" />
              <span>Data credentials</span>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {credentials === "owner" && status?.snapshotting ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
                  <Spinner size={11} className="shrink-0 text-indigo-600" />
                  <span>Saving data snapshot…</span>
                </span>
              ) : credentials === "owner" && ds.snapshot ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-white px-2.5 py-0.5 text-xs text-zinc-500">
                  <Icon name="clock" size={12} className="shrink-0 text-zinc-400" />
                  <span>
                    Data as of{" "}
                    <time dateTime={ds.snapshot.createdAt} title={formatExactTime(ds.snapshot.createdAt)} className="tabular-nums text-zinc-700">
                      {formatRelativeTime(ds.snapshot.createdAt, now)}
                    </time>
                  </span>
                </span>
              ) : null}
              {bound && !refreshingNow && refreshNowResult?.kind === "ok" && (
                <span
                  role="status"
                  aria-live="polite"
                  className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700"
                >
                  <Icon name="check" size={12} className="shrink-0" />
                  {refreshNowResult.message ?? (refreshNowResult.rowCount !== undefined ? `Refreshed · ${refreshNowResult.rowCount.toLocaleString()} rows` : "Refreshed")}
                </span>
              )}
              {bound && (
                <Button
                  className="shrink-0 whitespace-nowrap"
                  onClick={() => void refreshSheet(ds.id)}
                  disabled={refreshingNow || busy}
                  aria-busy={refreshingNow || undefined}
                  title="Read the sheet again now, on the server, with the owner's Google connection."
                >
                  {refreshingNow ? (
                    <>
                      <Spinner size={12} className="shrink-0 text-indigo-600" /> Refreshing…
                    </>
                  ) : (
                    <>
                      <Icon name="refresh" size={14} className="shrink-0" /> Refresh now
                    </>
                  )}
                </Button>
              )}
              {prompt?.kind === "reconnect" && <ReconnectButton reconnect={reconnect} disabled={busy} />}
            </div>
          </div>
          {prompt?.kind === "reconnect" && (
            <Notice tone="warning" role="none" className="mb-2" data-testid="sheet-reconnect-notice">
              Not connected to a Google account, so this shows the last data snapshot. Reconnect to keep this data source up to date.
            </Notice>
          )}
          {prompt?.kind === "bind-failed" && (
            <Notice tone="error" className="mb-2" data-testid="sheet-bind-error" action={<ReconnectButton reconnect={reconnect} disabled={busy} retry />}>
              The server can't keep this data source up to date: {prompt.error}
            </Notice>
          )}
          {credentialFailure && (
            <Notice
              tone="warning"
              className="mb-2"
              data-testid="refresh-failure"
              action={credentialFailure.action === "reconnect" ? <ReconnectButton reconnect={reconnect} disabled={busy} /> : undefined}
            >
              <span className="font-medium">{credentialFailure.text}</span>
            </Notice>
          )}
          {reconnect.outcome?.kind === "error" && (
            <Notice tone="error" className="mb-2">
              {reconnect.outcome.message}
            </Notice>
          )}
          {reconnect.outcome?.kind === "success" && (
            <Notice tone="success" className="mb-2">
              {reconnect.outcome.message}
            </Notice>
          )}
          {bound && !refreshingNow && refreshNowResult?.kind === "error" && (
            <Notice tone="error" className="mb-2">
              {refreshNowResult.message}
            </Notice>
          )}
          {credentials === "owner" && status?.snapshotError && (
            <Notice tone="warning" className="mb-2">
              {status.snapshotError}
            </Notice>
          )}
          <div
            role="radiogroup"
            aria-label="Data credentials"
            onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
              if (lockedByOther) return;
              if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowUp") {
                e.preventDefault();
                const next: DataCredentials = credentials === "owner" ? "viewer" : "owner";
                changeSheetCredentials(ds.id, next);
                const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                buttons[next === "owner" ? 0 : 1]?.focus();
              }
            }}
            className="grid grid-cols-1 gap-2 sm:grid-cols-2"
          >
            {CREDENTIAL_OPTIONS.map((option) => {
              const selected = option.value === credentials;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={lockedByOther}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => changeSheetCredentials(ds.id, option.value)}
                  className={`flex items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-60 ${
                    selected
                      ? "border-indigo-500 bg-white ring-1 ring-indigo-500/20"
                      : "border-zinc-200 bg-white/70 hover:border-zinc-300 hover:bg-white"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                      selected ? "border-indigo-600 bg-indigo-600" : "border-zinc-300 bg-white"
                    }`}
                  >
                    {selected && <span className="size-1.5 rounded-full bg-white" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-semibold text-zinc-900">{option.label}</span>
                    <span className="mt-0.5 block text-xs text-zinc-500 text-pretty">{option.description}</span>
                  </span>
                </button>
              );
            })}
          </div>
          {boundState && (
            <FreshnessSection
              key={ds.id}
              dsId={ds.id}
              state={boundState}
              asOf={ds.snapshot?.createdAt ?? null}
              failure={failure && (failure.lasting ? { stopped: true } : { text: failure.text })}
            />
          )}
        </div>
      )}

      {(refreshResult?.kind === "error" || status?.error) && (
        <div role="alert" className="flex items-start gap-2 border-b border-red-100 bg-red-50 px-3 py-2 text-xs text-red-700 sm:px-4">
          <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">
            {refreshResult?.kind === "error"
              ? `Could not refresh fields: ${refreshResult.message}`
              : `Could not apply the last change: ${status?.error}`}
          </span>
        </div>
      )}

      <div className="qc-scroll-shadow min-h-0 flex-1 overflow-y-auto">
        <FieldTable ds={ds} />
        <ParametersSection ds={ds} focus={section === "parameters"} />
        <div className="border-t border-zinc-200">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 bg-zinc-50 px-3 py-2 sm:px-4">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Preview · first 20 rows</span>
            <span className="text-[11px] text-zinc-500">Shows the data as parsed with the settings above</span>
          </div>
          <div className={rebuilding ? "opacity-50 transition-opacity" : "transition-opacity"}>
            <PreviewTable ds={ds} />
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-zinc-200 bg-zinc-50 px-3 py-2.5 sm:px-4">
        <span className="min-w-0 truncate text-xs text-zinc-500">
          {ds.rowCount !== undefined ? `${ds.rowCount.toLocaleString()} rows` : "Rows unknown"} · {ds.fields.length} fields · changes are saved as you make them
        </span>
        <Button variant="primary" className="shrink-0 whitespace-nowrap" onClick={close}>Done</Button>
      </div>
    </ModalShell>
  );
}
