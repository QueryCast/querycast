import { useState } from "react";
import { FRESHNESS_OPTIONS, freshnessStatus } from "../../app/freshness";
import type { BoundState } from "../../app/sheetBindings";
import { changeBindingFreshness } from "../../data/actions";
import { DEFAULT_FRESHNESS_SECONDS } from "../../data/refreshRules";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Select } from "../ui/Select";
import { Spinner } from "../ui/Spinner";

const OPTIONS = FRESHNESS_OPTIONS.map((o) => ({ value: String(o.seconds), label: o.label }));

// Saved on the server's binding at once, not in the report, so a change is no undo step.
export function FreshnessSection({
  dsId,
  state,
  asOf,
  failure,
}: {
  dsId: string;
  state: BoundState;
  asOf: string | null;
  /** The last refresh failed (`text`, retried on a later view), or a lasting failure `stopped` it until fixed. */
  failure?: { text: string } | { stopped: true };
}) {
  const save = useAsyncAction();
  const saving = save.running;
  // The choice being saved shows at once; it goes back to the saved one if the server refuses it.
  const [pending, setPending] = useState<{ seconds: number | null } | null>(null);
  const freshnessSeconds = pending ? pending.seconds : state.freshnessSeconds;
  const kept = freshnessSeconds !== null;
  // The data freshness to go back to when "Keep data up to date" is ticked again (manual only keeps the last choice).
  const [lastFreshness, setLastFreshness] = useState(state.freshnessSeconds ?? DEFAULT_FRESHNESS_SECONDS);
  const shownFreshness = freshnessSeconds ?? lastFreshness;

  const change = (seconds: number | null) => {
    if (saving) return;
    if (seconds !== null) setLastFreshness(seconds);
    setPending({ seconds });
    void save.run(() => changeBindingFreshness(dsId, seconds), { successMessage: "Saved" }).finally(() => setPending(null));
  };

  return (
    <div className="mt-3 border-t border-zinc-200 pt-3" data-testid="data-freshness">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className={`flex items-center gap-2 text-xs font-medium text-zinc-800 ${saving ? "cursor-default opacity-70" : "cursor-pointer"}`}>
          <input
            type="checkbox"
            checked={kept}
            disabled={saving}
            onChange={(e) => change(e.target.checked ? shownFreshness : null)}
            className="size-3.5 accent-indigo-600"
          />
          Keep data up to date
        </label>
        <div className="flex items-center gap-2">
          <span className={`text-xs ${kept ? "text-zinc-600" : "text-zinc-400"}`}>Data freshness</span>
          <Select
            ariaLabel="Data freshness"
            value={String(shownFreshness)}
            options={OPTIONS}
            disabled={!kept || saving}
            onChange={(value) => change(Number(value))}
            className="w-32"
          />
        </div>
        {saving && (
          <span className="flex items-center gap-1.5 text-xs text-zinc-500">
            <Spinner size={12} className="text-indigo-600" /> Saving…
          </span>
        )}
        {!saving && save.outcome?.kind === "success" && (
          <span role="status" aria-live="polite" className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
            <Icon name="check" size={12} className="shrink-0" /> {save.outcome.message}
          </span>
        )}
      </div>
      {failure && "text" in failure ? (
        <p className="mt-1.5 flex items-start gap-1.5 text-xs text-amber-800" data-testid="freshness-status">
          <Icon name="warning" size={12} className="mt-0.5 shrink-0 text-amber-600" />
          <span className="min-w-0 break-words">{failure.text}</span>
        </p>
      ) : (
        <p className="mt-1.5 text-xs text-zinc-500" data-testid="freshness-status">
          {freshnessStatus({ asOf, freshnessSeconds, refreshing: state.refreshing, stopped: Boolean(failure) })}
        </p>
      )}
      {!saving && save.outcome?.kind === "error" && (
        <Notice tone="error" className="mt-2">
          Couldn't save the data freshness: {save.outcome.message}
        </Notice>
      )}
    </div>
  );
}
