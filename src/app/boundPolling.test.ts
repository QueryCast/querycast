import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBoundPolling, POLL_INTERVAL_MS, POLL_MAX_MS, type VisibilityTarget } from "./boundPolling";
import { useBoundSources, type BindingStatus } from "./sheetBindings";

const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const H3 = "c".repeat(64);
const T1 = "2026-11-28T09:00:00.000Z";
const T2 = "2026-11-28T10:05:00.000Z";

function fakeVisibility(initial: "visible" | "hidden" = "visible") {
  let state: "visible" | "hidden" = initial;
  const listeners = new Set<() => void>();
  const target: VisibilityTarget = {
    get visibilityState() {
      return state;
    },
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
  };
  return {
    target,
    set(next: "visible" | "hidden") {
      state = next;
      for (const fn of listeners) fn();
    },
  };
}

describe("bound-sheet status polling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T10:00:00.000Z"));
    useBoundSources.getState().reset(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(opts: {
    reportId?: string | null;
    loaded?: Record<string, string | null>;
    fetchStatus?: (reportId: string, opts: { asView: boolean }) => Promise<Record<string, BindingStatus> | null>;
    visibility?: ReturnType<typeof fakeVisibility>;
  } = {}) {
    const loaded = opts.loaded ?? { ds1: H1 };
    const calls: { reportId: string; asView: boolean; at: number }[] = [];
    const start = Date.now();
    const fetchStatus = vi.fn(async (reportId: string, o: { asView: boolean }) => {
      calls.push({ reportId, asView: o.asView, at: Date.now() - start });
      return opts.fetchStatus ? opts.fetchStatus(reportId, o) : { ds1: { hash: H1, rowCount: 2, status: "idle" as const, asOf: T1 } };
    });
    const visibility = opts.visibility ?? fakeVisibility();
    const handle = createBoundPolling({
      fetchStatus,
      getReportId: () => ("reportId" in opts ? opts.reportId! : "r1"),
      getBoundSources: () => useBoundSources.getState().bound,
      getGeneration: () => useBoundSources.getState().generation,
      getLoadedHashes: () => loaded,
      updateBound: (dsId, state) => useBoundSources.getState().update(dsId, state),
      subscribeBound: (listener) => useBoundSources.subscribe(listener),
      now: () => Date.now(),
      visibilityTarget: visibility.target,
    });
    return { handle, fetchStatus, calls, visibility, loaded };
  }

  it("polls every 5 s while refreshing, sets pendingUpdate when a newer hash publishes, clears refreshing, and stops", async () => {
    let reply: Record<string, BindingStatus> = { ds1: { hash: H1, rowCount: 2, status: "refreshing", asOf: T1 } };
    useBoundSources.getState().reset({ ds1: { snapshot: null, refreshing: true, freshnessSeconds: 3600 } });
    const { handle, calls } = setup({ fetchStatus: async () => reply });

    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(calls).toEqual([{ reportId: "r1", asView: false, at: 5_000 }]);
    expect(useBoundSources.getState().bound.ds1).toMatchObject({ refreshing: true, pendingUpdate: null });

    reply = { ds1: { hash: H2, rowCount: 2, status: "idle", asOf: T2 } };
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(calls).toHaveLength(2);
    expect(useBoundSources.getState().bound.ds1).toMatchObject({
      refreshing: false,
      pendingUpdate: { hash: H2, rowCount: 2, asOf: T2 },
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(2);
    handle.stop();
  });

  it("stops polling after 2 min (24 polls at 5 s) if the source stays refreshing", async () => {
    useBoundSources.getState().reset({ ds1: { snapshot: null, refreshing: true, freshnessSeconds: 3600 } });
    const { handle, calls } = setup({
      fetchStatus: async () => ({ ds1: { hash: H1, rowCount: 2, status: "refreshing", asOf: T1 } }),
    });

    await vi.advanceTimersByTimeAsync(POLL_MAX_MS + 60_000);
    expect(calls).toHaveLength(POLL_MAX_MS / POLL_INTERVAL_MS); // 24 polls (5 s .. 120 s)
    expect(calls[0]!.at).toBe(5_000);
    expect(calls.at(-1)!.at).toBe(120_000);
    expect(calls.every((c) => !c.asView)).toBe(true);
    handle.stop();
  });

  it("shows no pill when the hash is unchanged, and clears the editor's refreshing flag", async () => {
    useBoundSources.getState().reset({ ds1: { snapshot: null, refreshing: true, freshnessSeconds: 3600 } });
    const { handle } = setup({
      fetchStatus: async () => ({ ds1: { hash: H1, rowCount: 2, status: "idle", asOf: T2 } }),
    });

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(useBoundSources.getState().bound.ds1).toMatchObject({ refreshing: false, pendingUpdate: null });
    handle.stop();
  });

  it("re-checks when the tab becomes visible (and ignores hidden transitions)", async () => {
    useBoundSources.getState().reset({ ds1: { snapshot: null, refreshing: false, freshnessSeconds: 3600 } });
    let reply: Record<string, BindingStatus> = { ds1: { hash: H2, rowCount: 2, status: "idle", asOf: T2 } };
    const { handle, calls, visibility } = setup({ fetchStatus: async () => reply });

    visibility.set("hidden");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(0);

    visibility.set("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([{ reportId: "r1", asView: false, at: 0 }]);
    expect(useBoundSources.getState().bound.ds1!.pendingUpdate).toEqual({ hash: H2, rowCount: 2, asOf: T2 });

    reply = { ds1: { hash: H2, rowCount: 2, status: "refreshing", asOf: T2 } };
    visibility.set("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(useBoundSources.getState().bound.ds1!.refreshing).toBe(true);

    reply = { ds1: { hash: H3, rowCount: 2, status: "idle", asOf: T2 } };
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(useBoundSources.getState().bound.ds1).toMatchObject({ refreshing: false, pendingUpdate: { hash: H3, rowCount: 2, asOf: T2 } });
    handle.stop();
  });

  it("re-checks once per freshness interval with asView=true (counts as a view) and polls when that starts a refresh", async () => {
    useBoundSources.getState().reset({
      ds1: { snapshot: null, refreshing: false, freshnessSeconds: 3600 },
      ds2: { snapshot: null, refreshing: false, freshnessSeconds: 900 }, // 15 min is shortest
    });
    let step = 0;
    const { handle, calls } = setup({
      loaded: { ds1: H1, ds2: H1 },
      fetchStatus: async (_id, opts) => {
        step++;
        if (opts.asView && step === 1) {
          return { ds1: { hash: H1, rowCount: 2, status: "idle", asOf: T1 }, ds2: { hash: H1, rowCount: 2, status: "refreshing", asOf: T1 } };
        }
        return { ds1: { hash: H1, rowCount: 2, status: "idle", asOf: T1 }, ds2: { hash: H2, rowCount: 2, status: "idle", asOf: T2 } };
      },
    });

    await vi.advanceTimersByTimeAsync(899_000);
    expect(calls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toEqual([{ reportId: "r1", asView: true, at: 900_000 }]);
    expect(useBoundSources.getState().bound.ds2!.refreshing).toBe(true);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ reportId: "r1", asView: false, at: 905_000 });
    expect(useBoundSources.getState().bound.ds2).toMatchObject({ refreshing: false, pendingUpdate: { hash: H2, rowCount: 2, asOf: T2 } });

    await vi.advanceTimersByTimeAsync(895_000);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({ reportId: "r1", asView: true, at: 1_800_000 });
    handle.stop();
  });

  it("never schedules a per-interval check for manual-only sources, and reschedules when freshness changes", async () => {
    useBoundSources.getState().reset({ ds1: { snapshot: null, refreshing: false, freshnessSeconds: null } });
    const { handle, calls } = setup();

    await vi.advanceTimersByTimeAsync(24 * 3600 * 1000);
    expect(calls).toHaveLength(0);

    useBoundSources.getState().update("ds1", { freshnessSeconds: 900 });
    await vi.advanceTimersByTimeAsync(900_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.asView).toBe(true);
    handle.stop();
  });

  it("ignores stale responses after report switch and swallows fetch errors silently", async () => {
    useBoundSources.getState().reset({ ds1: { snapshot: null, refreshing: true, freshnessSeconds: 3600 } });
    let resolveSlow!: (v: Record<string, BindingStatus> | null) => void;
    const { handle, calls } = setup({
      fetchStatus: () =>
        calls.length === 1
          ? new Promise<Record<string, BindingStatus> | null>((res) => (resolveSlow = res))
          : Promise.resolve(null),
    });

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(calls).toHaveLength(1);
    useBoundSources.getState().reset({ ds1: { snapshot: null, refreshing: false, freshnessSeconds: 3600 } });
    resolveSlow({ ds1: { hash: H2, rowCount: 2, status: "idle", asOf: T2 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(useBoundSources.getState().bound.ds1!.pendingUpdate).toBeNull();

    await handle.checkNow(false);
    expect(useBoundSources.getState().bound.ds1).toMatchObject({ refreshing: false, pendingUpdate: null });
    handle.stop();
  });
});
