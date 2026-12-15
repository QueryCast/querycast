import type { Report } from "../document/types";

export type EventTargetLike = Pick<EventTarget, "addEventListener" | "removeEventListener">;

export type AutosaveOptions = {
  save: (report: Report) => Promise<{ ok: true } | { ok: false; error: string }>;
  onUnload?: (report: Report) => void;
  eventTarget?: EventTargetLike;
  onSaveError?: (error: string) => void;
  onSaveSuccess?: () => void;
};

export type AutosaveHandle = (() => void) & {
  flush: () => void;
  /** A change not yet handed to `save`; one already handed over may still be in flight. */
  hasUnsaved: () => boolean;
};

function getDefaultEventTarget(): EventTargetLike | null {
  if (typeof window !== "undefined") return window;
  return null;
}

export const formatSaveError = (err: unknown): string => (err instanceof Error && err.message ? err.message : "Could not save the report.");

export function startAutosave(
  subscribe: (listener: () => void) => () => void,
  getReport: () => Report,
  delayMs = 500,
  options: AutosaveOptions,
): AutosaveHandle {
  const save = options.save;
  const onUnloadFlush = options.onUnload;
  const eventTarget = options.eventTarget ?? getDefaultEventTarget();
  const onSaveError = options.onSaveError;
  const onSaveSuccess = options.onSaveSuccess;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastSeenReport: Report = getReport();
  let dirty = false;
  let saving = false;
  let flushRequested = false;
  let stopped = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    clearTimer();
    if (!dirty || stopped) return;
    if (saving) {
      flushRequested = true;
      return;
    }
    saving = true;
    dirty = false;
    flushRequested = false;
    void save(getReport()).then((result) => {
      saving = false;
      if (stopped) return;
      if (result.ok) {
        onSaveSuccess?.();
      } else {
        onSaveError?.(result.error);
      }
      if (dirty && flushRequested) {
        flush();
      }
    });
  };

  const onChange = () => {
    if (stopped) return;
    const current = getReport();
    if (current === lastSeenReport) return;
    lastSeenReport = current;
    dirty = true;
    clearTimer();
    if (delayMs <= 0) {
      flush();
      return;
    }
    timer = setTimeout(flush, delayMs);
  };

  const onUnload = () => {
    if (stopped) return;
    const current = getReport();
    if (current !== lastSeenReport) {
      lastSeenReport = current;
      dirty = true;
    }
    if (!dirty) return;
    if (onUnloadFlush) {
      clearTimer();
      dirty = false;
      onUnloadFlush(current);
      return;
    }
    flush();
  };

  const unsubscribeStore = subscribe(onChange);
  eventTarget?.addEventListener("beforeunload", onUnload);
  eventTarget?.addEventListener("pagehide", onUnload);

  const stop = (() => {
    if (stopped) return;
    stopped = true;
    clearTimer();
    unsubscribeStore();
    eventTarget?.removeEventListener("beforeunload", onUnload);
    eventTarget?.removeEventListener("pagehide", onUnload);
  }) as AutosaveHandle;

  stop.flush = () => {
    if (stopped) return;
    const current = getReport();
    if (current !== lastSeenReport) {
      lastSeenReport = current;
      dirty = true;
    }
    flush();
  };

  stop.hasUnsaved = () => dirty || getReport() !== lastSeenReport;

  return stop;
}
