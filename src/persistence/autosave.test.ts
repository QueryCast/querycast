import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { serializeReport } from "../document/serialize";
import type { Report } from "../document/types";
import {
  clearDraft,
  DRAFT_STORAGE_KEY,
  loadDraft,
  saveDraft,
  startAutosave,
  type DraftStore,
  type EventTargetLike,
  type StorageLike,
} from "./autosave";

function createFakeDraftStore(opts?: {
  failOnSet?: Error;
  failOnGet?: Error;
  failOnClear?: Error;
}): DraftStore & { value: string | null; setCount: number } {
  const state = {
    value: null as string | null,
    setCount: 0,
    async get() {
      if (opts?.failOnGet) throw opts.failOnGet;
      return state.value;
    },
    async set(value: string) {
      state.setCount += 1;
      if (opts?.failOnSet) throw opts.failOnSet;
      state.value = value;
    },
    async clear() {
      if (opts?.failOnClear) throw opts.failOnClear;
      state.value = null;
    },
  };
  return state;
}

function createFakeStorage(opts?: { throwOnSet?: boolean; throwOnGet?: boolean }): StorageLike & {
  map: Map<string, string>;
} {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string) {
      if (opts?.throwOnGet) throw new Error("SecurityError");
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (opts?.throwOnSet) throw new Error("QuotaExceededError");
      map.set(key, value);
    },
    removeItem(key: string) {
      if (opts?.throwOnSet) throw new Error("SecurityError");
      map.delete(key);
    },
  };
}

function createFakeEventTarget(): EventTargetLike & { dispatch: (type: string) => void } {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  return {
    addEventListener(type, listener) {
      if (!listener) return;
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      if (!listener) return;
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string) {
      const set = listeners.get(type);
      if (!set) return;
      const evt = new Event(type);
      for (const l of set) {
        if (typeof l === "function") l(evt);
        else l.handleEvent(evt);
      }
    },
  };
}

describe("saveDraft / loadDraft / clearDraft", () => {
  it("round-trips a report through the async draft store", async () => {
    const store = createFakeDraftStore();
    const legacy = createFakeStorage();
    const report = createEmptyReport("Draft Report");

    expect(await loadDraft({ store, legacyStorage: legacy })).toBeNull();
    expect(await saveDraft(report, store)).toEqual({ ok: true });
    expect(store.value).not.toBeNull();
    expect(legacy.map.has(DRAFT_STORAGE_KEY)).toBe(false);

    const loaded = await loadDraft({ store, legacyStorage: legacy });
    expect(loaded).not.toBeNull();
    expect(loaded?.ok).toBe(true);
    if (!loaded?.ok) throw new Error("expected loaded draft");
    expect(loaded.report).toEqual(report);

    await clearDraft({ store, legacyStorage: legacy });
    expect(await loadDraft({ store, legacyStorage: legacy })).toBeNull();
  });

  it("round-trips a ~10 MB report without truncation", async () => {
    const store = createFakeDraftStore();
    const legacy = createFakeStorage();
    const report = createEmptyReport("Large Report");
    const chunk = "A".repeat(512 * 1024); // 512 KB per widget
    report.pages[0]!.widgets = Array.from({ length: 20 }, (_, i) => ({
      id: `w_${i}`,
      type: "scorecard" as const,
      dataSourceId: "ds_1",
      layout: { x: 0, y: i * 4, w: 6, h: 4 },
      query: { dimensions: [], metrics: [{ fieldId: "*", agg: "count" as const }], filters: [], sort: [] },
      style: { title: `${i}:${chunk}` },
    }));

    const result = await saveDraft(report, store);
    expect(result).toEqual({ ok: true });
    expect(store.value!.length).toBeGreaterThan(10 * 1024 * 1024);

    const loaded = await loadDraft({ store, legacyStorage: legacy });
    expect(loaded?.ok).toBe(true);
    if (!loaded?.ok) throw new Error("expected loaded draft");
    expect(loaded.report).toEqual(report);
  });

  it("keeps embedded images through a draft save and reload", async () => {
    const store = createFakeDraftStore();
    const report = createEmptyReport("With images");
    const src = `data:image/jpeg;base64,${"A".repeat(Math.floor((500 * 1024 * 4) / 3 / 4) * 4)}`;
    report.pages[0]!.widgets = [0, 1, 2].map((i) => ({
      id: `img_${i}`,
      kind: "image" as const,
      layout: { x: i * 8, y: 0, w: 8, h: 6 },
      image: { src, fit: "fill" as const, alt: `Image ${i}` },
    }));

    expect(await saveDraft(report, store)).toEqual({ ok: true });
    const loaded = await loadDraft({ store, legacyStorage: null });
    expect(loaded?.ok).toBe(true);
    if (!loaded?.ok) throw new Error("expected loaded draft");
    expect(loaded.report).toStrictEqual(report);
  });

  it("handles corrupt stored JSON gracefully", async () => {
    const store = createFakeDraftStore();
    store.value = "{corrupt";
    const loaded = await loadDraft({ store, legacyStorage: null });
    expect(loaded).not.toBeNull();
    expect(loaded?.ok).toBe(false);
  });

  it("returns an error result when saving fails instead of swallowing it", async () => {
    const quotaError = new DOMException("Storage quota exceeded", "QuotaExceededError");
    const broken = createFakeDraftStore({
      failOnSet: quotaError,
      failOnGet: new Error("IDB unavailable"),
      failOnClear: new Error("IDB unavailable"),
    });
    const report = createEmptyReport("Blocked");

    const res = await saveDraft(report, broken);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected save failure");
    expect(res.error).toMatch(/storage|quota/i);
    expect(await loadDraft({ store: broken, legacyStorage: null })).toBeNull();
    await expect(clearDraft({ store: broken, legacyStorage: null })).resolves.toBeUndefined();
  });
});

describe("one-time localStorage migration", () => {
  it("migrates an existing localStorage draft into the draft store once and removes it from localStorage", async () => {
    const store = createFakeDraftStore();
    const legacy = createFakeStorage();
    const report = createEmptyReport("Legacy Draft");
    legacy.map.set(DRAFT_STORAGE_KEY, serializeReport(report));

    const loaded = await loadDraft({ store, legacyStorage: legacy });
    expect(loaded?.ok).toBe(true);
    if (!loaded?.ok) throw new Error("expected loaded draft");
    expect(loaded.report).toEqual(report);
    expect(store.setCount).toBe(1);
    expect(store.value).toBe(serializeReport(report));
    expect(legacy.map.has(DRAFT_STORAGE_KEY)).toBe(false);

    const reloaded = await loadDraft({ store, legacyStorage: legacy });
    expect(reloaded?.ok).toBe(true);
    if (!reloaded?.ok) throw new Error("expected reloaded draft");
    expect(reloaded.report).toEqual(report);
    expect(store.setCount).toBe(1);
  });

  it("prefers an existing draft store entry over a stale localStorage draft and removes the legacy key", async () => {
    const store = createFakeDraftStore();
    const legacy = createFakeStorage();
    const newer = createEmptyReport("Newer IDB Draft");
    const older = createEmptyReport("Older Legacy Draft");
    store.value = serializeReport(newer);
    legacy.map.set(DRAFT_STORAGE_KEY, serializeReport(older));

    const loaded = await loadDraft({ store, legacyStorage: legacy });
    expect(loaded?.ok).toBe(true);
    if (!loaded?.ok) throw new Error("expected loaded draft");
    expect(loaded.report).toEqual(newer);
    expect(store.setCount).toBe(0);
    expect(legacy.map.has(DRAFT_STORAGE_KEY)).toBe(false);
  });

  it("keeps the localStorage draft intact if writing to the draft store fails during migration", async () => {
    const store = createFakeDraftStore({ failOnSet: new Error("QuotaExceededError") });
    const legacy = createFakeStorage();
    const report = createEmptyReport("Preserve Me");
    const json = serializeReport(report);
    legacy.map.set(DRAFT_STORAGE_KEY, json);

    const loaded = await loadDraft({ store, legacyStorage: legacy });
    expect(loaded?.ok).toBe(true);
    if (!loaded?.ok) throw new Error("expected loaded draft");
    expect(loaded.report).toEqual(report);
    expect(legacy.map.get(DRAFT_STORAGE_KEY)).toBe(json);
  });

  it("removes a corrupt legacy localStorage draft without writing it to the draft store", async () => {
    const store = createFakeDraftStore();
    const legacy = createFakeStorage();
    legacy.map.set(DRAFT_STORAGE_KEY, "{not valid json");

    const loaded = await loadDraft({ store, legacyStorage: legacy });
    expect(loaded).not.toBeNull();
    expect(loaded?.ok).toBe(false);
    expect(store.setCount).toBe(0);
    expect(store.value).toBeNull();
    expect(legacy.map.has(DRAFT_STORAGE_KEY)).toBe(false);
  });

  it("clearDraft also removes any legacy localStorage draft", async () => {
    const store = createFakeDraftStore();
    const legacy = createFakeStorage();
    const json = serializeReport(createEmptyReport("Old"));
    store.value = json;
    legacy.map.set(DRAFT_STORAGE_KEY, json);

    await clearDraft({ store, legacyStorage: legacy });
    expect(store.value).toBeNull();
    expect(legacy.map.has(DRAFT_STORAGE_KEY)).toBe(false);
  });
});

describe("startAutosave", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces rapid edits and saves only the latest report", async () => {
    const store = createFakeDraftStore();
    const events = createFakeEventTarget();
    const setSpy = vi.spyOn(store, "set");

    let current: Report = createEmptyReport("v0");
    const listeners = new Set<() => void>();
    const subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    const emit = (next: Report) => {
      current = next;
      for (const fn of listeners) fn();
    };

    const stop = startAutosave(subscribe, () => current, 500, {
      save: (report) => saveDraft(report, store),
      eventTarget: events,
    });

    emit({ ...current, name: "v1" });
    await vi.advanceTimersByTimeAsync(300);
    expect(setSpy).not.toHaveBeenCalled();

    emit({ ...current, name: "v2" });
    await vi.advanceTimersByTimeAsync(300);
    expect(setSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);
    expect(setSpy).toHaveBeenCalledTimes(1);

    const loaded = await loadDraft({ store, legacyStorage: null });
    expect(loaded?.ok && loaded.report.name).toBe("v2");

    stop();
  });

  it("flushes pending changes immediately on pagehide", async () => {
    const store = createFakeDraftStore();
    const events = createFakeEventTarget();
    const setSpy = vi.spyOn(store, "set");

    let current: Report = createEmptyReport("initial");
    const listeners = new Set<() => void>();
    const subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };

    const stop = startAutosave(subscribe, () => current, 500, {
      save: (report) => saveDraft(report, store),
      eventTarget: events,
    });

    current = { ...current, name: "unsaved-before-close" };
    for (const fn of listeners) fn();

    await vi.advanceTimersByTimeAsync(100);
    expect(setSpy).not.toHaveBeenCalled();

    events.dispatch("pagehide");
    await Promise.resolve();
    expect(setSpy).toHaveBeenCalledTimes(1);
    const loaded = await loadDraft({ store, legacyStorage: null });
    expect(loaded?.ok && loaded.report.name).toBe("unsaved-before-close");

    await vi.advanceTimersByTimeAsync(1000);
    expect(setSpy).toHaveBeenCalledTimes(1);

    stop();
  });

  it("stops saving and detaches listeners after unsubscribe", async () => {
    const store = createFakeDraftStore();
    const events = createFakeEventTarget();
    const setSpy = vi.spyOn(store, "set");

    let current: Report = createEmptyReport("a");
    const listeners = new Set<() => void>();
    const subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };

    const stop = startAutosave(subscribe, () => current, 200, {
      save: (report) => saveDraft(report, store),
      eventTarget: events,
    });

    current = { ...current, name: "b" };
    for (const fn of listeners) fn();
    stop();

    await vi.advanceTimersByTimeAsync(500);
    events.dispatch("pagehide");
    await Promise.resolve();
    expect(setSpy).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it("surfaces failed saves through onSaveError and clears on a subsequent success", async () => {
    let shouldFail = true;
    let stored: string | null = null;
    const store: DraftStore = {
      async get() {
        return stored;
      },
      async set(value: string) {
        if (shouldFail) throw new DOMException("Quota exceeded", "QuotaExceededError");
        stored = value;
      },
      async clear() {
        stored = null;
      },
    };
    const onSaveError = vi.fn();
    const onSaveSuccess = vi.fn();

    let current: Report = createEmptyReport("v0");
    const listeners = new Set<() => void>();
    const subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    const emit = (next: Report) => {
      current = next;
      for (const fn of listeners) fn();
    };

    const stop = startAutosave(subscribe, () => current, 100, {
      save: (report) => saveDraft(report, store),
      eventTarget: createFakeEventTarget(),
      onSaveError,
      onSaveSuccess,
    });

    emit({ ...current, name: "v1" });
    await vi.advanceTimersByTimeAsync(100);
    expect(onSaveError).toHaveBeenCalledTimes(1);
    expect(onSaveError.mock.calls[0]![0]).toMatch(/storage is full/i);
    expect(onSaveSuccess).not.toHaveBeenCalled();

    shouldFail = false;
    emit({ ...current, name: "v2" });
    await vi.advanceTimersByTimeAsync(100);
    expect(onSaveSuccess).toHaveBeenCalledTimes(1);
    const loaded = await loadDraft({ store, legacyStorage: null });
    expect(loaded?.ok && loaded.report.name).toBe("v2");

    stop();
  });

  it("serializes writes when edits arrive while a save is still in flight", async () => {
    const pendingResolvers: Array<() => void> = [];
    let stored: string | null = null;
    const writes: string[] = [];
    const store: DraftStore = {
      async get() {
        return stored;
      },
      set(value: string) {
        writes.push(value);
        return new Promise<void>((resolve) => {
          pendingResolvers.push(() => {
            stored = value;
            resolve();
          });
        });
      },
      async clear() {
        stored = null;
      },
    };

    let current: Report = createEmptyReport("v0");
    const listeners = new Set<() => void>();
    const subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    const emit = (next: Report) => {
      current = next;
      for (const fn of listeners) fn();
    };

    const stop = startAutosave(subscribe, () => current, 100, {
      save: (report) => saveDraft(report, store),
      eventTarget: createFakeEventTarget(),
    });

    emit({ ...current, name: "v1" });
    await vi.advanceTimersByTimeAsync(100);
    expect(writes).toHaveLength(1);

    emit({ ...current, name: "v2" });
    await vi.advanceTimersByTimeAsync(100);
    expect(writes).toHaveLength(1);

    pendingResolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(writes).toHaveLength(2);

    pendingResolvers.shift()!();
    await Promise.resolve();

    const loaded = await loadDraft({ store, legacyStorage: null });
    expect(loaded?.ok && loaded.report.name).toBe("v2");

    stop();
  });

  it("flushes pending edits on beforeunload and calls onUnload even while a save is in flight", async () => {
    const events = createFakeEventTarget();
    let resolveFirst!: () => void;
    const onUnload = vi.fn();

    let current: Report = createEmptyReport("v0");
    const listeners = new Set<() => void>();
    const subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    const emit = (next: Report) => {
      current = next;
      for (const fn of listeners) fn();
    };

    const handle = startAutosave(subscribe, () => current, 500, {
      save: () => new Promise((resolve) => (resolveFirst = () => resolve({ ok: true }))),
      onUnload,
      eventTarget: events,
    });

    emit({ ...current, name: "v1" });
    handle.flush();
    emit({ ...current, name: "v2" });
    events.dispatch("beforeunload");
    events.dispatch("pagehide"); // already flushed once on beforeunload

    expect(onUnload).toHaveBeenCalledTimes(1);
    expect(onUnload.mock.calls[0]![0].name).toBe("v2");

    resolveFirst();
    handle();
  });
});
