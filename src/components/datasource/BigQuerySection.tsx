import { useState, type FormEvent } from "react";
import { bigQueryFailureText, useBigQueryBindings } from "../../app/bigqueryBindings";
import { formatExactTime, formatRelativeTime } from "../../app/formatTime";
import { googleConnectOffered, libraryMode } from "../../app/library";
import { reconnectBigQuerySource, refreshLiveSource, updateBigQuerySourceSettings } from "../../data/actions";
import {
  BIGQUERY_FRESHNESS_OPTIONS,
  BIGQUERY_MAX_BYTES_PRESETS,
  BIGQUERY_PROJECT_ID_RE,
  DEFAULT_BIGQUERY_FRESHNESS_SECONDS,
  DEFAULT_BIGQUERY_MAX_BYTES_BILLED,
  GIB,
  formatMaxBytesBilled,
} from "../../data/bigquery";
import { useDataStatus } from "../../data/status";
import type { DataSource } from "../../document/types";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { useNow } from "../../hooks/useUntracked";
import { bigQueryTablePath } from "../../query/liveProtocol";
import { useUiStore } from "../../ui/store";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Select } from "../ui/Select";
import { Spinner } from "../ui/Spinner";

const FRESHNESS_SELECT_OPTIONS = BIGQUERY_FRESHNESS_OPTIONS.map((o) => ({
  value: String(o.seconds),
  label: o.label,
}));

const CUSTOM_BYTES_VALUE = "__custom__";

const BYTES_SELECT_OPTIONS = [
  ...BIGQUERY_MAX_BYTES_PRESETS.map((p) => ({
    value: p.bytes === null ? "none" : String(p.bytes),
    label: p.label,
  })),
  { value: CUSTOM_BYTES_VALUE, label: "Custom (GB)…" },
];

function customGbText(bytes: number | null): string {
  return bytes !== null ? String(Math.max(1, Math.round((bytes / GIB) * 10) / 10)) : "10";
}

function bytesSelectValue(bytes: number | null): string {
  if (bytes === null) return "none";
  const preset = BIGQUERY_MAX_BYTES_PRESETS.find((p) => p.bytes === bytes);
  return preset ? String(preset.bytes) : CUSTOM_BYTES_VALUE;
}

export function BigQuerySection({ ds }: { ds: DataSource }) {
  const now = useNow();
  const binding = useBigQueryBindings((s) => s.bindings[ds.id]);
  const bindingsLoaded = useBigQueryBindings((s) => s.loaded);
  const status = useDataStatus((s) => s.sources[ds.id]);
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);

  const freshnessSave = useAsyncAction();
  const bytesSave = useAsyncAction();
  const billingSave = useAsyncAction();
  const reconnectAction = useAsyncAction();

  const currentMaxBytes = binding ? binding.maxBytesBilled : DEFAULT_BIGQUERY_MAX_BYTES_BILLED;
  const currentFreshness = binding ? binding.freshnessSeconds : DEFAULT_BIGQUERY_FRESHNESS_SECONDS;
  const currentBilling = binding?.billingProjectId ?? ds.bigquery?.billingProjectId ?? "";

  const [customMode, setCustomMode] = useState(false);
  const [customGb, setCustomGb] = useState(() =>
    customGbText(currentMaxBytes),
  );
  const [editingBilling, setEditingBilling] = useState(false);
  const [billingInput, setBillingInput] = useState(currentBilling);
  const [billingInvalid, setBillingInvalid] = useState(false);

  if (!ds.bigquery) return null;

  const tablePath = bigQueryTablePath(ds.bigquery);
  const location = binding?.location ?? ds.bigquery.location ?? null;
  const canEdit = !shareViewOnly && libraryMode() === "server" && googleConnectOffered();
  const canRebind = binding ? binding.canRebind : true;
  // Live (no cache) bills every view to the owner's account: only they may switch it on.
  const freshnessOptions =
    canRebind || currentFreshness === 0
      ? FRESHNESS_SELECT_OPTIONS
      : FRESHNESS_SELECT_OPTIONS.map((o) =>
          o.value === "0" ? { ...o, disabled: true, title: `Only ${binding?.owner ?? "the connection's owner"} can switch to Live` } : o,
        );
  const refreshingNow = Boolean(status?.refreshingSheet);
  const refreshResult = status?.refreshSheetResult;
  const failure =
    binding?.failure && !shareViewOnly
      ? bigQueryFailureText(binding.failure, { ownConnection: binding.canRebind, ...(binding.owner && { owner: binding.owner }) })
      : undefined;
  const unbound = bindingsLoaded && !binding;

  const selectValue = customMode ? CUSTOM_BYTES_VALUE : bytesSelectValue(currentMaxBytes);
  const showCustomInput = selectValue === CUSTOM_BYTES_VALUE;

  const handleFreshnessChange = (value: string) => {
    const next = Number(value);
    if (freshnessSave.running || next === currentFreshness) return;
    void freshnessSave.run(() => updateBigQuerySourceSettings(ds.id, { freshnessSeconds: next }), {
      successMessage: "Saved",
    });
  };

  const handleBytesSelect = (value: string) => {
    if (bytesSave.running) return;
    if (value === CUSTOM_BYTES_VALUE) {
      setCustomMode(true);
      setCustomGb(customGbText(currentMaxBytes));
      return;
    }
    setCustomMode(false);
    const next = value === "none" ? null : Number(value);
    if (next === currentMaxBytes) return;
    void bytesSave.run(() => updateBigQuerySourceSettings(ds.id, { maxBytesBilled: next }), {
      successMessage: "Saved",
    });
  };

  const handleCustomBytesSubmit = (event: FormEvent) => {
    event.preventDefault();
    const gb = Number(customGb);
    if (!Number.isFinite(gb) || gb <= 0) return;
    const bytes = Math.round(gb * GIB);
    void bytesSave.run(
      async () => {
        await updateBigQuerySourceSettings(ds.id, { maxBytesBilled: bytes });
        setCustomMode(false);
      },
      { successMessage: "Saved" },
    );
  };

  const handleBillingSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = billingInput.trim();
    if (trimmed && !BIGQUERY_PROJECT_ID_RE.test(trimmed)) {
      setBillingInvalid(true);
      return;
    }
    setBillingInvalid(false);
    const nextBilling = trimmed && trimmed !== ds.bigquery!.projectId ? trimmed : null;
    void billingSave.run(
      async () => {
        await updateBigQuerySourceSettings(ds.id, { billingProjectId: nextBilling });
        setEditingBilling(false);
      },
      { successMessage: "Saved" },
    );
  };

  const handleReconnect = () => {
    void reconnectAction.run(
      async () => {
        const res = await reconnectBigQuerySource(ds.id);
        if (res && !res.ok) throw new Error(res.error);
        return res;
      },
      {
        successMessage: (res) => (res ? "Reconnected" : null),
        formatError: (err) => (err instanceof Error ? err.message : "Couldn't reconnect BigQuery. Try again."),
      },
    );
  };

  return (
    <div className="border-b border-zinc-200 bg-zinc-50 px-3 py-3 sm:px-4" data-testid="bigquery-settings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] font-semibold text-indigo-700 ring-1 ring-inset ring-indigo-200">
            BigQuery live
          </span>
          <code className="truncate font-mono text-xs text-zinc-800" title={tablePath}>
            {tablePath}
          </code>
          {location && (
            <span className="rounded-full border border-zinc-200 bg-white px-2 py-0.5 text-[11px] text-zinc-500">
              {location}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {binding?.lastSyncedAt && (
            <span className="inline-flex items-center gap-1 rounded-full border border-zinc-200 bg-white px-2.5 py-0.5 text-xs text-zinc-500">
              <Icon name="clock" size={12} className="shrink-0 text-zinc-400" />
              <span>
                Synced{" "}
                <time
                  dateTime={binding.lastSyncedAt}
                  title={formatExactTime(binding.lastSyncedAt)}
                  className="tabular-nums text-zinc-700"
                >
                  {formatRelativeTime(binding.lastSyncedAt, now)}
                </time>
              </span>
            </span>
          )}
          {!refreshingNow && refreshResult?.kind === "ok" && (
            <span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700"
            >
              <Icon name="check" size={12} className="shrink-0" />
              {refreshResult.message ?? "Refreshed"}
            </span>
          )}
          {canEdit && binding && (
            <Button
              type="button"
              className="shrink-0 whitespace-nowrap"
              onClick={() => void refreshLiveSource(ds.id)}
              disabled={refreshingNow}
              aria-busy={refreshingNow || undefined}
              title="Re-read the table schema from BigQuery and clear cached query results."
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
          {canEdit && (unbound || (failure && (canRebind || binding?.failure?.reason === "not_editor"))) && (
            <Button
              type="button"
              variant="primary"
              className="shrink-0 whitespace-nowrap"
              disabled={reconnectAction.running}
              aria-busy={reconnectAction.running || undefined}
              onClick={handleReconnect}
            >
              {reconnectAction.running ? (
                <>
                  <Spinner size={12} className="shrink-0" /> Reconnecting…
                </>
              ) : (
                <>
                  <Icon name="link" size={14} className="shrink-0" /> Reconnect
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      <p className="mt-2 flex items-center gap-1.5 text-xs text-zinc-500">
        <Icon name="lock" size={12} className="shrink-0 text-zinc-400" />
        <span>
          Every viewer sees what {binding?.owner ? `${binding.owner}'s` : "your"} Google account can read.
        </span>
      </p>

      {failure && (
        <Notice tone="warning" className="mt-2" data-testid="bigquery-binding-failure">
          <span className="font-medium">{failure}</span>
        </Notice>
      )}
      {unbound && canEdit && (
        <Notice tone="warning" className="mt-2" data-testid="bigquery-unbound-notice">
          This BigQuery source isn't connected on the server yet. Click Reconnect to bind it to your Google account.
        </Notice>
      )}
      {!refreshingNow && refreshResult?.kind === "error" && (
        <Notice tone="error" className="mt-2">
          {refreshResult.message}
        </Notice>
      )}
      {reconnectAction.outcome?.kind === "error" && (
        <Notice tone="error" className="mt-2">
          {reconnectAction.outcome.message}
        </Notice>
      )}
      {reconnectAction.outcome?.kind === "success" && (
        <Notice tone="success" className="mt-2">
          {reconnectAction.outcome.message}
        </Notice>
      )}

      {canEdit && binding && (
        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2.5 border-t border-zinc-200 pt-3">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-zinc-700">Data freshness</span>
            <Select
              ariaLabel="BigQuery data freshness"
              value={String(currentFreshness)}
              options={freshnessOptions}
              disabled={freshnessSave.running}
              onChange={handleFreshnessChange}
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

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-zinc-700">Max bytes per query</span>
            {!canRebind ? (
              <span className="text-xs text-zinc-600" data-testid="bigquery-max-bytes-readonly">
                {formatMaxBytesBilled(currentMaxBytes)}
                {binding?.owner && <span className="text-zinc-400"> · only {binding.owner} can change it</span>}
              </span>
            ) : (
              <>
                <Select
                  ariaLabel="Max bytes per query"
                  value={selectValue}
                  options={BYTES_SELECT_OPTIONS}
                  disabled={bytesSave.running}
                  onChange={handleBytesSelect}
                  className="w-32"
                />
                {showCustomInput && (
                  <form onSubmit={handleCustomBytesSubmit} className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min="0.1"
                      step="any"
                      aria-label="Custom max GB per query"
                      value={customGb}
                      disabled={bytesSave.running}
                      onChange={(e) => setCustomGb(e.target.value)}
                      className="h-7 w-20 rounded-md border border-zinc-200 bg-white px-2 text-xs tabular-nums text-zinc-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
                    />
                    <span className="text-xs text-zinc-500">GB</span>
                    <Button
                      type="submit"
                      variant="secondary"
                      size="md-xs"
                      disabled={bytesSave.running || !(Number(customGb) > 0)}
                    >
                      {bytesSave.running ? (
                        <>
                          <Spinner size={11} className="shrink-0" /> Saving…
                        </>
                      ) : (
                        "Apply"
                      )}
                    </Button>
                  </form>
                )}
                {bytesSave.running && !showCustomInput && (
                  <span className="inline-flex items-center gap-1 text-xs text-zinc-500">
                    <Spinner size={11} className="text-indigo-600" /> Saving…
                  </span>
                )}
                {!bytesSave.running && bytesSave.outcome?.kind === "success" && (
                  <span role="status" aria-live="polite" className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                    <Icon name="check" size={12} /> {formatMaxBytesBilled(currentMaxBytes)}
                  </span>
                )}
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-zinc-700">Billing project</span>
            {!editingBilling ? (
              <>
                <code className="rounded bg-white px-1.5 py-0.5 font-mono text-xs text-zinc-700 ring-1 ring-inset ring-zinc-200">
                  {binding.billingProjectId ?? ds.bigquery.projectId}
                </code>
                {!billingSave.running && billingSave.outcome?.kind === "success" && (
                  <span role="status" aria-live="polite" className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                    <Icon name="check" size={12} /> {billingSave.outcome.message}
                  </span>
                )}
                {canRebind && (
                  <button
                    type="button"
                    onClick={() => {
                      setBillingInput(binding.billingProjectId ?? "");
                      setEditingBilling(true);
                    }}
                    className="text-xs font-medium text-indigo-600 hover:text-indigo-700"
                  >
                    Change
                  </button>
                )}
              </>
            ) : (
              <form onSubmit={handleBillingSubmit} className="flex items-center gap-1.5">
                <input
                  aria-label="Billing project ID"
                  value={billingInput}
                  disabled={billingSave.running}
                  onChange={(e) => {
                    setBillingInput(e.target.value);
                    setBillingInvalid(false);
                  }}
                  placeholder={ds.bigquery.projectId}
                  className="h-7 w-40 rounded-md border border-zinc-200 bg-white px-2 font-mono text-xs text-zinc-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
                />
                <Button
                  type="submit"
                  variant="secondary"
                  size="md-xs"
                  disabled={billingSave.running}
                  aria-busy={billingSave.running || undefined}
                >
                  {billingSave.running ? (
                    <>
                      <Spinner size={11} className="shrink-0" /> Saving…
                    </>
                  ) : (
                    "Save"
                  )}
                </Button>
                <Button type="button" variant="ghost" size="md-xs" disabled={billingSave.running} onClick={() => setEditingBilling(false)}>
                  Cancel
                </Button>
              </form>
            )}
          </div>
        </div>
      )}

      {freshnessSave.outcome?.kind === "error" && (
        <Notice tone="error" className="mt-2">
          {freshnessSave.outcome.message}
        </Notice>
      )}
      {bytesSave.outcome?.kind === "error" && (
        <Notice tone="error" className="mt-2">
          {bytesSave.outcome.message}
        </Notice>
      )}
      {billingInvalid && (
        <Notice tone="error" className="mt-2">
          Billing project ID may contain only letters, digits, underscores, hyphens, dots, and colons.
        </Notice>
      )}
      {billingSave.outcome?.kind === "error" && (
        <Notice tone="error" className="mt-2">
          {billingSave.outcome.message}
        </Notice>
      )}
    </div>
  );
}
