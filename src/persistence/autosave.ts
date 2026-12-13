import { parseReport, serializeReport, type ParseReportResult } from "../document/serialize";
import type { Report } from "../document/types";
import { DRAFT_STORE, runStoreTx } from "./idb";

export const DRAFT_STORAGE_KEY = "querycast:draft:v1";

export const DRAFT_RECORD_KEY = "current";

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type DraftStore = {
  get(): Promise<string | null>;
  set(value: string): Promise<void>;
  clear(): Promise<void>;
};

export type SaveDraftResult = { ok: true } | { ok: false; error: string };

export type DraftStoreOptions = {
  store?: DraftStore;
  legacyStorage?: StorageLike | null;
};

export type EventTargetLike = Pick<EventTarget, "addEventListener" | "removeEventListener">;

export type AutosaveOptions = {
  save: (report: Report) => Promise<SaveDraftResult>;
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

const idbDraftStore: DraftStore = {
  async get() {
    const raw = await runStoreTx<unknown>(DRAFT_STORE, "readonly", (store) =>
      store.get(DRAFT_RECORD_KEY),
    );
    return typeof raw === "string" ? raw : null;
  },
  async set(value: string) {
    await runStoreTx(DRAFT_STORE, "readwrite", (store) => store.put(value, DRAFT_RECORD_KEY));
  },
  async clear() {
    await runStoreTx(DRAFT_STORE, "readwrite", (store) => store.delete(DRAFT_RECORD_KEY));
  },
};

function getDefaultLegacyStorage(): StorageLike | null {
  try {
    if (
      typeof globalThis !== "undefined" &&
      "localStorage" in globalThis &&
      globalThis.localStorage
    ) {
      return globalThis.localStorage;
    }
  } catch {
    // Accessing localStorage can throw SecurityError in restricted iframes / privacy modes.
  }
  return null;
}

function getDefaultEventTarget(): EventTargetLike | null {
  if (typeof window !== "undefined") return window;
  return null;
}

export function formatSaveError(err: unknown): string {
  const name =
    err && typeof err === "object" && "name" in err && typeof err.name === "string" ? err.name : "";
  const message =
    err instanceof Error && err.message
      ? err.message
      : typeof err === "string" && err
        ? err
        : "";
  if (name === "QuotaExceededError" || /quota/i.test(message)) {
    return "Browser storage is full. Export your report to keep a copy.";
  }
  if (message) return message;
  return "Could not write draft to browser storage.";
}

export async function saveDraft(report: Report, store?: DraftStore): Promise<SaveDraftResult> {
  const target = store ?? idbDraftStore;
  let json: string;
  try {
    json = serializeReport(report);
  } catch (err) {
    return { ok: false, error: formatSaveError(err) };
  }
  try {
    await target.set(json);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: formatSaveError(err) };
  }
}

function readLegacyDraft(storage: StorageLike | null): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(DRAFT_STORAGE_KEY);
    return raw !== null && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

function removeLegacyDraft(storage: StorageLike | null): void {
  if (!storage) return;
  try {
    storage.removeItem(DRAFT_STORAGE_KEY);
  } catch {
  }
}

export async function loadDraft(options?: DraftStoreOptions): Promise<ParseReportResult | null> {
  const target = options?.store ?? idbDraftStore;
  const legacy =
    options?.legacyStorage === undefined ? getDefaultLegacyStorage() : options.legacyStorage;

  let raw: string | null = null;
  let storeAvailable = true;
  try {
    raw = await target.get();
  } catch {
    storeAvailable = false;
  }

  if (raw !== null && raw.length > 0) {
    if (readLegacyDraft(legacy) !== null) removeLegacyDraft(legacy);
    return parseReport(raw);
  }

  const legacyRaw = readLegacyDraft(legacy);
  if (legacyRaw === null) return null;

  const parsed = parseReport(legacyRaw);
  if (storeAvailable) {
    if (parsed.ok) {
      try {
        await target.set(legacyRaw);
        removeLegacyDraft(legacy);
      } catch {
        // Keep the legacy draft intact if writing to IndexedDB failed.
      }
    } else {
      removeLegacyDraft(legacy);
    }
  }
  return parsed;
}

export async function clearDraft(options?: DraftStoreOptions): Promise<void> {
  const target = options?.store ?? idbDraftStore;
  try {
    await target.clear();
  } catch {
  }
  const legacy =
    options?.legacyStorage === undefined ? getDefaultLegacyStorage() : options.legacyStorage;
  if (legacy) {
    try {
      legacy.removeItem(DRAFT_STORAGE_KEY);
    } catch {
    }
  }
}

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
