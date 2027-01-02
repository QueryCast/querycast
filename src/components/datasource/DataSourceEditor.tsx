import { useRef, type ReactNode } from "react";
import { formatExactTime, formatRelativeTime } from "../../app/formatTime";
import { useBoundSources } from "../../app/sheetBindings";
import { savedSourcePath, useSavedInReport } from "../../app/savedSources";
import { attachFile, columnsWarning, refreshDataSourceFields, refreshSheet, savedColumnNames } from "../../data/actions";
import { FILE_ACCEPT } from "../../data/fileFormats";
import { useDataStatus } from "../../data/status";
import { MAX_DESCRIPTION_LENGTH } from "../../document/fieldSemantics";
import { useDocumentStore } from "../../document/store";
import { useSavedInReportLoaded } from "../../hooks/useSavedInReport";
import { useSourceProfile } from "../../hooks/useSourceProfile";
import { useNow } from "../../hooks/useUntracked";
import { isLiveSource, type DataSource } from "../../document/types";
import { useUiStore } from "../../ui/store";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Spinner } from "../ui/Spinner";
import { LiveSourceSection } from "./LiveSourceSection";
import { ReconnectButton, useBoundFailure, useReconnect, useSourcePrompt } from "./boundSourceHooks";
import { FieldTable } from "./FieldTable";
import { FreshnessSection } from "./FreshnessSection";
import { ModalShell } from "./ModalShell";
import { ParametersSection } from "./ParametersSection";
import { PreviewTable } from "./PreviewTable";
import { refreshFieldsMessage } from "./refreshFieldsMessage";
import { SheetTabSection } from "./SheetTabSection";

export function DataSourceEditor() {
  const id = useUiStore((s) => s.activeDataSourceId);
  const section = useUiStore((s) => s.activeDataSourceSection);
  const close = useUiStore((s) => s.closeDataSource);
  const ds = useDocumentStore((s) => s.report.dataSources.find((d) => d.id === id));
  const updateDataSource = useDocumentStore((s) => s.updateDataSource);

  if (!ds) return null;
  return (
    <ModalShell label={`Data source: ${ds.name}`} onClose={close} liveEdits>
      <DataSourceSettings
        ds={ds}
        section={section}
        name={
          <input value={ds.name} onChange={(e) => updateDataSource(ds.id, { name: e.target.value })} aria-label="Data source name" className={SOURCE_NAME_INPUT} />
        }
        onClose={close}
      />
    </ModalShell>
  );
}

export const SOURCE_NAME_INPUT =
  "h-6 w-full max-w-sm rounded border border-transparent bg-transparent px-1 text-sm font-semibold text-foreground outline-none hover:border-border focus:border-primary-border focus:bg-background focus:ring-2 focus:ring-primary-soft";

/** A source's fields, connection and preview: in a report's editor, and on a saved source's own page (which has nothing to close). */
export function DataSourceSettings({ ds, section, name, onClose }: { ds: DataSource; section: "fields" | "parameters"; name: ReactNode; onClose?: () => void }) {
  const status = useDataStatus((s) => s.sources[ds.id]);
  const binding = useBoundSources((s) => s.bound[ds.id]);
  const failure = useBoundFailure(ds.id);
  const reconnect = useReconnect(ds.id);
  const now = useNow();
  const updateDataSource = useDocumentStore((s) => s.updateDataSource);
  const prompt = useSourcePrompt(ds);
  const { profile, error: profileError, loading: profileLoading } = useSourceProfile(ds);
  const rebuilding = profileLoading && profile !== null;
  const refreshing = Boolean(status?.refreshingFields);
  const refreshResult = status?.refreshFieldsResult;
  const needsFile = status?.state === "needs-file" || status?.state === "none";
  const isPrivateSheet = ds.kind === "sheets" && ds.sheet?.private === true;
  const isSheet = ds.kind === "sheets";
  const boundState = isSheet ? binding : undefined;
  const bound = boundState !== undefined;
  // A lasting failure of the connection shows here; one of the sheet shows under its tab.
  const credentialFailure = failure?.area === "credentials" && failure.lasting ? failure : undefined;
  const refreshingNow = Boolean(status?.refreshingSheet);
  const refreshNowResult = bound ? status?.refreshSheetResult : undefined;
  const busy = status?.state === "loading";
  const changeError = status?.error ?? profileError;
  const columnsNotice = profile && !rebuilding ? columnsWarning(profile.columns, savedColumnNames(ds)) : undefined;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 px-3 py-2.5 sm:flex-nowrap sm:gap-3 sm:px-4 sm:py-3">
        <div className="hidden size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-600 sm:flex">
          <Icon name="table" size={16} />
        </div>
        <div className="min-w-0 flex-1">
          {name}
          <div className="truncate px-1 text-xs text-zinc-500">
            {ds.fileName} · {ds.rowCount !== undefined ? `${ds.rowCount.toLocaleString()} rows` : "rows unknown"} ·{" "}
            {ds.fields.length} fields
          </div>
        </div>
        {onClose && (
          <IconButton label="Close" className="shrink-0 sm:order-last" onClick={onClose}>
            <Icon name="x" />
          </IconButton>
        )}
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
          {!isLiveSource(ds) && !isSheet && !needsFile && <ReplaceFileButton ds={ds} busy={busy} />}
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

      <div className="border-b border-border px-3 py-2 sm:px-4">
        <textarea
          value={ds.description ?? ""}
          onChange={(e) => updateDataSource(ds.id, { description: e.target.value || undefined })}
          maxLength={MAX_DESCRIPTION_LENGTH}
          rows={1}
          aria-label="Description"
          placeholder="Describe this data for your team and AI tools, such as what one row is, or which currency amounts are in"
          className="field-sizing-content max-h-24 min-h-6 w-full resize-none rounded border border-transparent bg-transparent px-1 py-0.5 text-xs leading-5 text-secondary-foreground outline-none placeholder:text-subtle-foreground hover:border-border focus:border-primary-border focus:bg-background focus:ring-2 focus:ring-primary-soft"
        />
      </div>

      {onClose && <SavedSourceNote ds={ds} />}

      {isLiveSource(ds) && <LiveSourceSection key={ds.id} ds={ds} />}

      {isPrivateSheet && <SheetTabSection key={ds.id} ds={ds} disabled={busy} pickTab={prompt?.kind === "pick-tab"} failure={failure} />}

      {isSheet && (
        <div className="border-b border-zinc-200 bg-zinc-50 px-3 py-3 sm:px-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-700">
              <Icon name="clock" size={14} className="shrink-0 text-zinc-500" />
              <span>Data snapshot</span>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {status?.snapshotting ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
                  <Spinner size={11} className="shrink-0 text-indigo-600" />
                  <span>Saving data snapshot…</span>
                </span>
              ) : ds.snapshot ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-white px-2.5 py-0.5 text-xs text-zinc-500">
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
                  title={isPrivateSheet ? "Read the sheet again now, on the server, with the owner's Google connection." : "Read the sheet again now."}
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
          {status?.snapshotError && (
            <Notice tone="warning" className="mb-2">
              {status.snapshotError}
            </Notice>
          )}
          <p className="text-xs text-zinc-500 text-pretty">
            {isPrivateSheet
              ? "Viewers see the saved data snapshot, so they don't need a Google account."
              : "The server reads this sheet from Google and keeps a copy, which is what viewers see."}
          </p>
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

      {(refreshResult?.kind === "error" || changeError) && (
        <div role="alert" className="flex items-start gap-2 border-b border-red-100 bg-red-50 px-3 py-2 text-xs text-red-700 sm:px-4">
          <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">
            {refreshResult?.kind === "error"
              ? `Could not refresh fields: ${refreshResult.message}`
              : `Could not apply the last change: ${changeError}`}
          </span>
        </div>
      )}

      {columnsNotice && (
        <Notice tone="warning" role="none" className="mx-3 my-2 sm:mx-4" data-testid="columns-notice">
          {columnsNotice}
        </Notice>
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
        {onClose && (
          <Button variant="primary" className="shrink-0 whitespace-nowrap" onClick={onClose}>
            Done
          </Button>
        )}
      </div>
    </>
  );
}

function ReplaceFileButton({ ds, busy }: { ds: DataSource; busy: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <Button
        className="shrink-0 whitespace-nowrap"
        disabled={busy}
        aria-busy={busy || undefined}
        title="Use the rows of another file. Columns are matched by name, and your field settings are kept."
        onClick={() => input.current?.click()}
      >
        {busy ? <Spinner size={12} className="shrink-0 text-primary" /> : <Icon name="upload" size={14} className="shrink-0" />}
        {busy ? "Replacing…" : "Replace file"}
      </Button>
      <input
        ref={input}
        type="file"
        accept={FILE_ACCEPT}
        aria-label="Choose the new file"
        hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void attachFile(ds, file, { replaces: true });
        }}
      />
    </>
  );
}

/** What changing this source here does elsewhere. */
function SavedSourceNote({ ds }: { ds: DataSource }) {
  const reportId = useDocumentStore((s) => s.report.id);
  useSavedInReportLoaded();
  const saved = useSavedInReport((s) => (s.reportId === reportId ? s.available.find((source) => source.id === s.used[ds.id]) : undefined));
  if (!saved) return null;
  const others = saved.reports.filter((report) => report.id !== reportId).length;
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 border-b border-border px-4 py-2 text-xs text-muted-foreground sm:px-5" data-testid="saved-source-note">
      <span>
        Saved as{" "}
        <a href={savedSourcePath(saved.id)} className="font-medium text-primary-strong hover:underline">
          {saved.name}
        </a>
        {others > 0 ? ` and used in ${others} other ${others === 1 ? "report" : "reports"}. New data and connection changes show in all of them; names, fields and formulas change only here.` : "."}
      </span>
    </div>
  );
}
