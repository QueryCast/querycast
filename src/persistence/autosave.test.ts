import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import type { Report } from "../document/types";
import { startAutosave, type EventTargetLike } from "./autosave";

/** `saved`: what the server has. */
function createFakeStore() {
  const saved: Report[] = [];
  return {
    saved,
    save: vi.fn(async (report: Report): Promise<{ ok: true } | { ok: false; error: string }> => {
      saved.push(report);
      return { ok: true };
    }),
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

describe("startAutosave", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces rapid edits and saves only the latest report", async () => {
    const store = createFakeStore();
    const events = createFakeEventTarget();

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
      save: store.save,
      eventTarget: events,
    });

    emit({ ...current, name: "v1" });
    await vi.advanceTimersByTimeAsync(300);
    expect(store.save).not.toHaveBeenCalled();

    emit({ ...current, name: "v2" });
    await vi.advanceTimersByTimeAsync(300);
    expect(store.save).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);
    expect(store.save).toHaveBeenCalledTimes(1);

    expect(store.saved.at(-1)?.name).toBe("v2");

    stop();
  });

  it("flushes pending changes immediately on pagehide", async () => {
    const store = createFakeStore();
    const events = createFakeEventTarget();

    let current: Report = createEmptyReport("initial");
    const listeners = new Set<() => void>();
    const subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };

    const stop = startAutosave(subscribe, () => current, 500, {
      save: store.save,
      eventTarget: events,
    });

    current = { ...current, name: "unsaved-before-close" };
    for (const fn of listeners) fn();

    await vi.advanceTimersByTimeAsync(100);
    expect(store.save).not.toHaveBeenCalled();

    events.dispatch("pagehide");
    await Promise.resolve();
    expect(store.save).toHaveBeenCalledTimes(1);
    expect(store.saved.at(-1)?.name).toBe("unsaved-before-close");

    await vi.advanceTimersByTimeAsync(1000);
    expect(store.save).toHaveBeenCalledTimes(1);

    stop();
  });

  it("stops saving and detaches listeners after unsubscribe", async () => {
    const store = createFakeStore();
    const events = createFakeEventTarget();

    let current: Report = createEmptyReport("a");
    const listeners = new Set<() => void>();
    const subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };

    const stop = startAutosave(subscribe, () => current, 200, {
      save: store.save,
      eventTarget: events,
    });

    current = { ...current, name: "b" };
    for (const fn of listeners) fn();
    stop();

    await vi.advanceTimersByTimeAsync(500);
    events.dispatch("pagehide");
    await Promise.resolve();
    expect(store.save).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it("surfaces failed saves through onSaveError and clears on a subsequent success", async () => {
    const store = createFakeStore();
    store.save.mockResolvedValueOnce({ ok: false, error: "Could not reach the server." });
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
      save: store.save,
      eventTarget: createFakeEventTarget(),
      onSaveError,
      onSaveSuccess,
    });

    emit({ ...current, name: "v1" });
    await vi.advanceTimersByTimeAsync(100);
    expect(onSaveError).toHaveBeenCalledTimes(1);
    expect(onSaveError).toHaveBeenCalledWith("Could not reach the server.");
    expect(onSaveSuccess).not.toHaveBeenCalled();

    emit({ ...current, name: "v2" });
    await vi.advanceTimersByTimeAsync(100);
    expect(onSaveSuccess).toHaveBeenCalledTimes(1);
    expect(store.saved.at(-1)?.name).toBe("v2");

    stop();
  });

  it("serializes writes when edits arrive while a save is still in flight", async () => {
    const pendingResolvers: Array<() => void> = [];
    const writes: string[] = [];
    const save = (report: Report) => {
      writes.push(report.name);
      return new Promise<{ ok: true }>((resolve) => pendingResolvers.push(() => resolve({ ok: true })));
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
      save,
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

    expect(writes).toEqual(["v1", "v2"]);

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
