import { useEffect } from "react";
import { useUiStore } from "../../ui/store";
import { Icon } from "../ui/Icon";

const AUTO_DISMISS_MS = 3500;

export function CanvasNoticePill() {
  const notice = useUiStore((s) => s.canvasNotice);
  const clear = useUiStore((s) => s.clearCanvasNotice);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => clear(notice.id), AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [notice, clear]);

  if (!notice) return null;

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-3">
      <div
        data-testid="canvas-notice"
        role="status"
        aria-live="polite"
        className="pointer-events-auto inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--qc-border)] bg-[var(--qc-surface)] py-1.5 pl-3 pr-2 text-xs font-medium text-[var(--qc-text)] shadow-lg shadow-zinc-950/15 ring-1 ring-black/5"
      >
        <Icon name={notice.done ? "check" : "warning"} size={14} className={`shrink-0 ${notice.done ? "text-emerald-600" : "text-amber-500"}`} />
        <span className="truncate">{notice.message}</span>
        <button
          type="button"
          aria-label="Dismiss notice"
          onClick={() => clear(notice.id)}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[var(--qc-muted)] transition-colors hover:bg-[color-mix(in_srgb,var(--qc-text)_9%,transparent)] hover:text-[var(--qc-text)]"
        >
          <Icon name="x" size={11} />
        </button>
      </div>
    </div>
  );
}
