import { useEffect } from "react";
import { formatClockTime } from "../../app/formatTime";
import { useBoundSources } from "../../app/sheetBindings";
import { applyBoundUpdates } from "../../data/actions";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { Icon } from "../ui/Icon";
import { Spinner } from "../ui/Spinner";

export function NewDataPill() {
  const bound = useBoundSources((s) => s.bound);
  const generation = useBoundSources((s) => s.generation);
  const hasPending = Object.values(bound).some((b) => b.pendingUpdate !== null);
  const action = useAsyncAction({ successMs: 4500 });
  const { clearOutcome } = action;

  useEffect(() => {
    clearOutcome();
  }, [generation, clearOutcome]);

  const onUpdate = () => {
    void action.run(async () => applyBoundUpdates(), {
      successMessage: (res) => (res.updated > 0 ? (res.asOf ? `Updated to ${formatClockTime(res.asOf)}` : "Updated") : null),
      formatError: () => "Couldn't load new data",
    });
  };

  const showError = !action.running && action.outcome?.kind === "error" && hasPending;
  const showSuccess = !action.running && !hasPending && action.outcome?.kind === "success";
  const showPrompt = action.running || (hasPending && !showError);

  if (!showPrompt && !showError && !showSuccess) return null;

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-3">
      {showError ? (
        <div
          data-testid="new-data-pill"
          role="alert"
          className="pointer-events-auto inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--qc-border)] bg-[var(--qc-surface)] py-1 pl-3 pr-1.5 text-xs text-[var(--qc-text)] shadow-lg shadow-zinc-950/15 ring-1 ring-black/5"
        >
          <Icon name="warning" size={14} className="shrink-0 text-[var(--qc-negative)]" />
          <span className="truncate font-medium">{action.outcome!.message}</span>
          <button
            type="button"
            onClick={onUpdate}
            className="inline-flex h-6 shrink-0 items-center rounded-full bg-[var(--qc-accent)] px-2.5 text-xs font-medium text-white transition-all duration-200 hover:brightness-110 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--qc-accent)] motion-reduce:transition-none motion-reduce:transform-none"
          >
            Try again
          </button>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={clearOutcome}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[var(--qc-muted)] transition-colors hover:bg-[color-mix(in_srgb,var(--qc-text)_9%,transparent)] hover:text-[var(--qc-text)]"
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      ) : showSuccess ? (
        <div
          data-testid="new-data-pill"
          role="status"
          aria-live="polite"
          className="pointer-events-auto inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--qc-border)] bg-[var(--qc-surface)] px-3 py-1.5 text-xs font-medium text-[var(--qc-text)] shadow-lg shadow-zinc-950/15 ring-1 ring-black/5"
        >
          <Icon name="check" size={13} className="shrink-0 text-[var(--qc-positive)]" />
          <span className="truncate tabular-nums">{action.outcome!.message}</span>
        </div>
      ) : (
        <div
          data-testid="new-data-pill"
          role="status"
          aria-live="polite"
          className="pointer-events-auto inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--qc-border)] bg-[var(--qc-surface)] py-1 pl-3 pr-1.5 text-xs text-[var(--qc-text)] shadow-lg shadow-zinc-950/15 ring-1 ring-black/5"
        >
          <span className="size-2 shrink-0 rounded-full bg-[var(--qc-accent)]" aria-hidden />
          <span className="truncate font-medium">New data available</span>
          <span aria-hidden className="text-[var(--qc-muted)] opacity-50">
            ·
          </span>
          <button
            type="button"
            disabled={action.running}
            aria-busy={action.running || undefined}
            onClick={onUpdate}
            className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-[var(--qc-accent)] px-2.5 text-xs font-medium text-white shadow-xs transition-all duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] hover:brightness-110 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--qc-accent)] disabled:opacity-75 disabled:hover:brightness-100 disabled:active:scale-100 motion-reduce:transition-none motion-reduce:transform-none"
          >
            {action.running ? (
              <>
                <Spinner size={12} className="shrink-0 text-white" />
                <span>Updating…</span>
              </>
            ) : (
              "Update"
            )}
          </button>
        </div>
      )}
    </div>
  );
}
