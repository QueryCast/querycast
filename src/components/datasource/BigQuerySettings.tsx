import { useState, type FormEvent } from "react";
import type { LiveBindingState } from "../../app/liveBindings";
import { updateLiveSourceSettings } from "../../data/actions";
import { BIGQUERY_MAX_BYTES_PRESETS, BIGQUERY_PROJECT_ID_RE, formatMaxBytesBilled, GIB, readBigQueryDetails } from "../../data/bigquery";
import type { DataSource } from "../../document/types";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Select } from "../ui/Select";
import { Spinner } from "../ui/Spinner";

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

/** What queries on the source may cost, and who pays: only the person whose Google account it runs on may change them. */
export function BigQuerySettings({ ds, binding }: { ds: DataSource; binding: LiveBindingState }) {
  const bytesSave = useAsyncAction();
  const billingSave = useAsyncAction();
  const { canRebind } = binding;
  const details = readBigQueryDetails(binding.details);
  const currentMaxBytes = details.maxBytesBilled;

  const [customMode, setCustomMode] = useState(false);
  const [customGb, setCustomGb] = useState(() => customGbText(currentMaxBytes));
  const [editingBilling, setEditingBilling] = useState(false);
  const [billingInput, setBillingInput] = useState("");
  const [billingInvalid, setBillingInvalid] = useState(false);

  if (!ds.bigquery) return null;

  const selectValue = customMode ? CUSTOM_BYTES_VALUE : bytesSelectValue(currentMaxBytes);
  const showCustomInput = selectValue === CUSTOM_BYTES_VALUE;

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
    void bytesSave.run(() => updateLiveSourceSettings(ds.id, { maxBytesBilled: next }), {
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
        await updateLiveSourceSettings(ds.id, { maxBytesBilled: bytes });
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
        await updateLiveSourceSettings(ds.id, { billingProjectId: nextBilling });
        setEditingBilling(false);
      },
      { successMessage: "Saved" },
    );
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-zinc-700">Max bytes per query</span>
        {!canRebind ? (
          <span className="text-xs text-zinc-600" data-testid="bigquery-max-bytes-readonly">
            {formatMaxBytesBilled(currentMaxBytes)}
            {binding.owner && <span className="text-zinc-400"> · only {binding.owner} can change it</span>}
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
              {details.billingProjectId ?? ds.bigquery.projectId}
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
                  setBillingInput(details.billingProjectId ?? "");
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
      {bytesSave.outcome?.kind === "error" && (
        <Notice tone="error" className="w-full">
          {bytesSave.outcome.message}
        </Notice>
      )}
      {billingInvalid && (
        <Notice tone="error" className="w-full">
          Billing project ID may contain only letters, digits, underscores, hyphens, dots, and colons.
        </Notice>
      )}
      {billingSave.outcome?.kind === "error" && (
        <Notice tone="error" className="w-full">
          {billingSave.outcome.message}
        </Notice>
      )}
    </>
  );
}
