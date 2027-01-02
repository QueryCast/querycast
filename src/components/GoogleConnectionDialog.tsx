import { useEffect, useEffectEvent, useState } from "react";
import { googleConnectFlow, googleConnectionDeps, serverConfig } from "../app/library";
import {
  BIGQUERY_READONLY_SCOPE,
  DRIVE_FILE_SCOPE,
  connectGoogle,
  disconnectGoogle,
  loadGoogleConnection,
  type BrokenSource,
  type ConnectFlow,
  type GoogleConnectPurpose,
  type GoogleConnection,
} from "../app/googleConnection";
import { failureNotice } from "../app/refreshFailure";
import { useLiveBindings } from "../app/liveBindings";
import { useBoundSources } from "../app/sheetBindings";
import { clearGoogleToken } from "../data/googleDrive";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { bigQueryFailureText } from "./connectors/live";
import { ModalShell } from "./datasource/ModalShell";
import { Button, IconButton } from "./ui/Button";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { Icon } from "./ui/Icon";
import { Notice } from "./ui/Notice";
import { Spinner } from "./ui/Spinner";

function BrokenSourcesList({ sources }: { sources: BrokenSource[] }) {
  return (
    <section aria-labelledby="google-broken-sources" className="flex flex-col gap-1.5" data-testid="google-broken-sources">
      <h3 id="google-broken-sources" className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900">
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-amber-500" />
        {sources.length}{" "}
        {sources.some((s) => s.kind === "bigquery")
          ? sources.length === 1
            ? "data source needs attention"
            : "data sources need attention"
          : sources.length === 1
            ? "data source isn't refreshing"
            : "data sources aren't refreshing"}
      </h3>
      <ul className="max-h-48 divide-y divide-zinc-100 overflow-y-auto rounded-lg border border-zinc-200">
        {sources.map((source) => (
          <li key={`${source.reportId}:${source.dataSourceId}`}>
            <a
              href={source.saved ? `/data/${encodeURIComponent(source.reportId)}` : `/r/${encodeURIComponent(source.reportId)}#source=${encodeURIComponent(source.dataSourceId)}`}
              className="group flex items-center gap-2 px-3 py-2 transition-colors duration-200 hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500 motion-reduce:transition-none"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-zinc-900 group-hover:text-indigo-600">
                  {!source.saved && (
                    <>
                      {source.reportName} <span className="font-normal text-subtle-foreground">·</span>{" "}
                    </>
                  )}
                  {source.sourceName}
                </span>
                <span className="block text-xs leading-snug text-zinc-500">{reasonText(source)}</span>
              </span>
              <Icon name="arrowRight" size={14} className="shrink-0 text-zinc-400 group-hover:text-indigo-600" />
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

const reasonText = (source: BrokenSource): string =>
  source.kind === "bigquery"
    ? bigQueryFailureText({ kind: "broken", reason: source.reason, failedAt: null }, { ownConnection: true })
    : failureNotice({ kind: "broken", reason: source.reason, failedAt: null }, { ownConnection: true }).text;

function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function GoogleConnectionDialog({
  onClose,
  flow = googleConnectFlow,
}: {
  onClose: () => void;
  flow?: (purpose?: GoogleConnectPurpose) => ConnectFlow | null;
}) {
  const [connection, setConnection] = useState<GoogleConnection | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const load = useAsyncAction();
  const connect = useAsyncAction({ successMs: 0 });
  const disconnect = useAsyncAction({ successMs: 0 });

  const runLoad = load.run;
  const refresh = () =>
    runLoad(async () => setConnection(await loadGoogleConnection(googleConnectionDeps())), {
      formatError: (err) => (err instanceof Error ? err.message : "Couldn't load the Google connection. Try again."),
    });
  const refreshOnOpen = useEffectEvent(refresh);
  useEffect(() => {
    void refreshOnOpen();
  }, []);

  const startConnect = () => {
    disconnect.clearOutcome();
    void connect.run(
      async () => {
        const isBigQueryOnly =
          Boolean(connection?.connected && connection.scopes.includes(BIGQUERY_READONLY_SCOPE) && !connection.scopes.includes(DRIVE_FILE_SCOPE)) ||
          (!connection?.connected && !serverConfig()?.google?.apiKey);
        const purpose: GoogleConnectPurpose | undefined = isBigQueryOnly ? "bigquery" : undefined;
        const chosen = purpose ? flow(purpose) : flow();
        if (!chosen) throw new Error("Google sign-in isn't set up on this server.");
        const result = purpose ? await connectGoogle(googleConnectionDeps(), chosen, { purpose }) : await connectGoogle(googleConnectionDeps(), chosen);
        if (!result) return null;
        // Connected again: the server cleared the connection failures of every source on it.
        useBoundSources.getState().clearReconnected();
        useLiveBindings.getState().clearReconnected("bigquery");
        setConnection(await loadGoogleConnection(googleConnectionDeps()));
        return result;
      },
      {
        successMessage: (result) => {
          if (!result) return null;
          const connected = result.email ? `Connected as ${result.email}.` : "Google is connected.";
          if (!result.broke) return connected;
          return `${connected} ${result.broke} ${result.broke === 1 ? "data source needs" : "data sources need"} reconnecting.`;
        },
        formatError: (err) => (err instanceof Error ? err.message : "Couldn't connect Google. Try again."),
      },
    );
  };

  const hasSheets = Boolean(connection?.connected && connection.scopes.includes(DRIVE_FILE_SCOPE));
  const hasBigQuery = Boolean(connection?.connected && connection.scopes.includes(BIGQUERY_READONLY_SCOPE));

  const confirmAndDisconnect = () => {
    connect.clearOutcome();
    const successMessage =
      hasBigQuery && !hasSheets
        ? "Google disconnected. BigQuery sources need reconnecting."
        : hasBigQuery
          ? "Google disconnected. Saved Sheet snapshots were kept; BigQuery sources need reconnecting."
          : "Google disconnected. Saved snapshots were kept.";
    void disconnect.run(
      async () => {
        await disconnectGoogle(googleConnectionDeps());
        clearGoogleToken();
        useBoundSources.getState().clearOwned();
        useLiveBindings.getState().clearOwned("bigquery");
        setConnection({ connected: false, shared });
        setConfirmDisconnect(false);
      },
      {
        successMessage,
        formatError: (err) => (err instanceof Error ? err.message : "Couldn't disconnect Google. Try again."),
      },
    );
  };

  const connecting = connect.running;
  const disconnecting = disconnect.running;
  const busy = connecting || disconnecting;
  const loadError = load.outcome?.kind === "error" ? load.outcome.message : null;
  const connectError = connect.outcome?.kind === "error" ? connect.outcome.message : null;
  const disconnectError = disconnect.outcome?.kind === "error" ? disconnect.outcome.message : null;
  const statusMessage =
    connect.outcome?.kind === "success"
      ? connect.outcome.message
      : disconnect.outcome?.kind === "success"
        ? disconnect.outcome.message
        : null;
  const broken = connection?.connected && connection.status === "broken";
  const shared = connection?.shared ?? serverConfig()?.auth !== "accounts";

  return (
    <>
      <ModalShell
        label="Google connection"
        className="max-w-md"
        onClose={() => {
          if (!busy && !confirmDisconnect) onClose();
        }}
      >
        <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3.5">
          <h2 className="text-sm font-semibold text-zinc-900">Google connection</h2>
          <IconButton label="Close Google connection" onClick={onClose} disabled={busy}>
            <Icon name="x" size={16} />
          </IconButton>
        </div>

        <div className="flex flex-col gap-4 px-5 py-4 text-[13px] leading-5 text-zinc-600">
          <p className="text-pretty">Connect Google so the server can refresh your private Sheets and run BigQuery queries.</p>

          {connection === null && !loadError && (
            <div aria-busy="true" className="flex h-14 items-center gap-2 rounded-lg border border-zinc-200 px-3 text-zinc-500">
              <Spinner size={14} className="shrink-0 text-indigo-600" />
              Loading…
            </div>
          )}

          {loadError && (
            <Notice
              tone="error"
              size="md"
              action={
                <Button variant="secondary" className="shrink-0" disabled={load.running} aria-busy={load.running || undefined} onClick={() => void refresh()}>
                  {load.running ? <Spinner size={12} className="shrink-0" /> : null}
                  {load.running ? "Retrying…" : "Retry"}
                </Button>
              }
            >
              {loadError}
            </Notice>
          )}

          {connection?.connected && (
            <div className="flex flex-col gap-2.5 rounded-lg border border-zinc-200 px-3 py-2.5" data-testid="google-connected-account">
              <div className="flex items-center gap-3">
                <span
                  aria-hidden
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-indigo-50 text-xs font-semibold uppercase text-indigo-700 ring-1 ring-inset ring-indigo-200/80"
                >
                  {connection.email?.[0] ?? "G"}
                </span>
                <div className="min-w-0 flex-1">
                  <span title={connection.email} className="block truncate text-sm font-medium text-zinc-900">
                    {connection.email || "Google account"}
                  </span>
                  <span className="block text-xs text-zinc-500">
                    {broken ? "Google connection expired" : `Connected${connection.connectedAt ? ` ${formatDate(connection.connectedAt)}` : ""}`}
                  </span>
                </div>
                {broken ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800 ring-1 ring-inset ring-amber-200">
                    <Icon name="warning" size={12} className="shrink-0" />
                    Expired
                  </span>
                ) : (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200">
                    <Icon name="check" size={12} className="shrink-0" />
                    Connected
                  </span>
                )}
              </div>
              {(hasSheets || hasBigQuery) && (
                <div className="flex flex-wrap gap-1.5 border-t border-zinc-100 pt-2">
                  {hasSheets && (
                    <span className="inline-flex items-center rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] font-medium text-zinc-600">
                      Sheets · picked files
                    </span>
                  )}
                  {hasBigQuery && (
                    <span className="inline-flex items-center rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] font-medium text-zinc-600">
                      BigQuery · read-only
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {connection?.connected && connection.brokenSources.length > 0 && <BrokenSourcesList sources={connection.brokenSources} />}

          {connection && shared && (
            <p className="flex items-start gap-2 text-xs leading-snug text-zinc-500">
              <Icon name="lock" size={14} className="mt-px shrink-0 text-zinc-400" />
              This server has no user accounts, so everyone who uses it shares this Google connection and can change which Sheets and BigQuery tables it reads.
            </p>
          )}

          {connectError && (
            <Notice tone="error" size="md">
              {connectError}
            </Notice>
          )}
          {statusMessage && (
            <Notice tone="success" size="md">
              {statusMessage}
            </Notice>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-zinc-100 bg-zinc-50 px-5 py-3">
          <div>
            {connection?.connected && (
              <Button
                variant="ghost-danger"
                size="lg"
                disabled={busy}
                onClick={() => {
                  disconnect.clearOutcome();
                  setConfirmDisconnect(true);
                }}
              >
                Disconnect Google
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="lg" onClick={onClose} disabled={busy}>
              {connection?.connected && !broken ? "Done" : "Close"}
            </Button>
            {connection && (!connection.connected || broken) && (
              <Button variant="primary" size="lg" onClick={startConnect} disabled={busy} aria-busy={connecting || undefined}>
                {connecting ? <Spinner size={12} className="shrink-0" /> : null}
                {connecting ? (broken ? "Reconnecting…" : "Connecting…") : broken ? "Reconnect Google" : "Connect Google"}
              </Button>
            )}
            {connection?.connected && !broken && (
              <Button variant="secondary" size="lg" onClick={startConnect} disabled={busy} aria-busy={connecting || undefined}>
                {connecting ? <Spinner size={12} className="shrink-0" /> : null}
                {connecting ? "Switching…" : "Use another account"}
              </Button>
            )}
          </div>
        </div>
      </ModalShell>

      {confirmDisconnect && (
        <ConfirmDialog
          title="Disconnect Google"
          confirmLabel="Disconnect Google"
          busyLabel="Disconnecting…"
          busy={disconnecting}
          error={disconnectError}
          onConfirm={confirmAndDisconnect}
          onCancel={() => setConfirmDisconnect(false)}
        >
          Disconnect{connection?.connected && connection.email ? <> <span className="font-medium text-zinc-900">{connection.email}</span></> : " Google"}?{" "}
          {hasBigQuery && !hasSheets
            ? "BigQuery sources will stop querying until you reconnect."
            : hasBigQuery
              ? "Private Sheets will stop refreshing (saved snapshots stay), and BigQuery sources will stop querying until you reconnect."
              : "Private Sheets will stop refreshing, but saved snapshots stay in your reports."}
        </ConfirmDialog>
      )}
    </>
  );
}
