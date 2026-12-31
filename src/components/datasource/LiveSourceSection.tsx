import { useState } from "react";
import { createPortal } from "react-dom";
import { formatExactTime, formatRelativeTime } from "../../app/formatTime";
import { liveConnectorOffered } from "../../app/library";
import { useLiveBindings } from "../../app/liveBindings";
import { refreshLiveSource, updateLiveSourceSettings } from "../../data/actions";
import { DEFAULT_LIVE_FRESHNESS_SECONDS, LIVE_FRESHNESS_OPTIONS } from "../../data/liveSources";
import { useDataStatus } from "../../data/status";
import type { DataSource } from "../../document/types";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { useNow } from "../../hooks/useUntracked";
import { useUiStore } from "../../ui/store";
import { liveSourceUi } from "../connectors/live";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Select } from "../ui/Select";
import { Spinner } from "../ui/Spinner";

const FRESHNESS_OPTIONS = LIVE_FRESHNESS_OPTIONS.map((o) => ({ value: String(o.seconds), label: o.label }));

export function LiveSourceSection({ ds }: { ds: DataSource }) {
  const now = useNow();
  const binding = useLiveBindings((s) => s.bindings[ds.id]);
  const loaded = useLiveBindings((s) => s.loaded);
  const status = useDataStatus((s) => s.sources[ds.id]);
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);
  const freshnessSave = useAsyncAction();
  const reconnectAction = useAsyncAction();
  const [reconnecting, setReconnecting] = useState(false);

  const source = liveSourceUi(ds);
  if (!source) return null;
  const { kind } = source;
  const { reconnect, Settings } = source;
  const path = source.path(ds);
  const tag = source.tag(ds, binding);
  const canEdit = !shareViewOnly && liveConnectorOffered(kind);
  const canRebind = binding ? binding.canRebind : true;
  const freshness = binding?.freshnessSeconds ?? DEFAULT_LIVE_FRESHNESS_SECONDS;
  // Live runs every view's queries on the owner's access: only they may switch it on.
  const freshnessOptions =
    canRebind || freshness === 0
      ? FRESHNESS_OPTIONS
      : FRESHNESS_OPTIONS.map((o) => (o.value === "0" ? { ...o, disabled: true, title: `Only ${binding?.owner ?? "the connection's owner"} can switch to Live` } : o));
  const refreshing = Boolean(status?.refreshingSheet);
  const refreshResult = status?.refreshSheetResult;
  const failure =
    binding?.failure && !shareViewOnly
      ? source.failureText(binding.failure, { ownConnection: binding.canRebind, ...(binding.owner && { owner: binding.owner }) })
      : undefined;
  const unbound = loaded && !binding;
  const offerReconnect = canEdit && (unbound || (binding?.failure && (binding.failure.reason === "not_editor" || (canRebind && reconnect.fixesOwn))));

  const changeFreshness = (value: string) => {
    const next = Number(value);
    if (freshnessSave.running || next === freshness) return;
    void freshnessSave.run(() => updateLiveSourceSettings(ds.id, { freshnessSeconds: next }), { successMessage: "Saved" });
  };

  const startReconnect = () => {
    if (reconnect.kind === "dialog") return setReconnecting(true);
    void reconnectAction.run(
      async () => {
        const res = await reconnect.run(ds.id);
        if (res && !res.ok) throw new Error(res.error);
        return res;
      },
      {
        successMessage: (res) => (res ? "Reconnected" : null),
        formatError: (err) => (err instanceof Error ? err.message : `Couldn't reconnect ${source.name}. Try again.`),
      },
    );
  };

  return (
    <div className="border-b border-zinc-200 bg-zinc-50 px-3 py-3 sm:px-4" data-testid={`${kind}-settings`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] font-semibold text-indigo-700 ring-1 ring-inset ring-indigo-200">
            {source.name} live
          </span>
          <code className="truncate font-mono text-xs text-zinc-800" title={path}>
            {path}
          </code>
          {tag && (
            <span className="truncate rounded-full border border-zinc-200 bg-white px-2 py-0.5 text-[11px] text-zinc-500" title={tag.title}>
              {tag.text}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {binding?.lastSyncedAt && (
            <span className="inline-flex items-center gap-1 rounded-full border border-zinc-200 bg-white px-2.5 py-0.5 text-xs text-zinc-500">
              <Icon name="clock" size={12} className="shrink-0 text-zinc-400" />
              <span>
                Synced{" "}
                <time dateTime={binding.lastSyncedAt} title={formatExactTime(binding.lastSyncedAt)} className="tabular-nums text-zinc-700">
                  {formatRelativeTime(binding.lastSyncedAt, now)}
                </time>
              </span>
            </span>
          )}
          {!refreshing && refreshResult?.kind === "ok" && (
            <span role="status" aria-live="polite" className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
              <Icon name="check" size={12} className="shrink-0" />
              {refreshResult.message ?? "Refreshed"}
            </span>
          )}
          {canEdit && binding && (
            <Button
              type="button"
              className="shrink-0 whitespace-nowrap"
              onClick={() => void refreshLiveSource(ds.id)}
              disabled={refreshing}
              aria-busy={refreshing || undefined}
              title="Re-read the table's columns and clear cached query results."
            >
              {refreshing ? (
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
          {offerReconnect && (
            <Button
              type="button"
              variant="primary"
              className="shrink-0 whitespace-nowrap"
              disabled={reconnectAction.running}
              aria-busy={reconnectAction.running || undefined}
              onClick={startReconnect}
            >
              {reconnectAction.running ? (
                <>
                  <Spinner size={12} className="shrink-0" /> Reconnecting…
                </>
              ) : (
                <>
                  <Icon name="link" size={14} className="shrink-0" /> {reconnect.label}
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      <p className="mt-2 flex items-center gap-1.5 text-xs text-zinc-500">
        <Icon name="lock" size={12} className="shrink-0 text-zinc-400" />
        <span>Every viewer sees what {binding?.owner ? `${binding.owner}'s` : "your"} {source.credential} can read.</span>
      </p>

      {failure && (
        <Notice tone="warning" className="mt-2" data-testid={`${kind}-binding-failure`}>
          <span className="font-medium">{failure}</span>
        </Notice>
      )}
      {unbound && canEdit && (
        <Notice tone="warning" className="mt-2" data-testid={`${kind}-unbound-notice`}>
          {source.unboundText}
        </Notice>
      )}
      {!refreshing && refreshResult?.kind === "error" && (
        <Notice tone="error" className="mt-2">
          {refreshResult.message}
        </Notice>
      )}

      {reconnectAction.outcome && (
        <Notice tone={reconnectAction.outcome.kind} className="mt-2">
          {reconnectAction.outcome.message}
        </Notice>
      )}

      {canEdit && binding && (
        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2.5 border-t border-zinc-200 pt-3">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-zinc-700">Data freshness</span>
            <Select
              ariaLabel={`${source.name} data freshness`}
              value={String(freshness)}
              options={freshnessOptions}
              disabled={freshnessSave.running}
              onChange={changeFreshness}
              className="w-36"
            />
            {freshnessSave.running && (
              <span className="inline-flex items-center gap-1 text-xs text-zinc-500">
                <Spinner size={11} className="text-indigo-600" /> Saving…
              </span>
            )}
            {!freshnessSave.running && freshnessSave.outcome?.kind === "success" && (
              <span role="status" aria-live="polite" className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                <Icon name="check" size={12} /> {freshnessSave.outcome.message}
              </span>
            )}
          </div>
          {Settings && <Settings ds={ds} binding={binding} />}
        </div>
      )}
      {freshnessSave.outcome?.kind === "error" && (
        <Notice tone="error" className="mt-2">
          {freshnessSave.outcome.message}
        </Notice>
      )}
      {reconnecting && reconnect.kind === "dialog" && createPortal(<reconnect.Dialog ds={ds} onClose={() => setReconnecting(false)} />, document.body)}
    </div>
  );
}
