// Polls bound-sheet status without auto-loading snapshots; interval checks pass ?view=1 so wall dashboards refresh.
import { showNewServerData } from "../data/actions";
import { useDocumentStore } from "../document/store";
import { sendsDraftQueries, useUiStore } from "../ui/store";
import { bindingStatusDeps, libraryMode, reportSession } from "./library";
import { fetchBindingStatus, useBoundSources, type BindingStatus, type BoundState } from "./sheetBindings";

export const POLL_INTERVAL_MS = 5_000;
export const POLL_MAX_MS = 120_000;

export type VisibilityTarget = {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

export type BoundPollingDeps = {
  fetchStatus: (reportId: string, opts: { asView: boolean }) => Promise<Record<string, BindingStatus> | null>;
  getReportId: () => string | null;
  getBoundSources: () => Record<string, BoundState>;
  getGeneration: () => number;
  getLoadedHashes: () => Record<string, string | null>;
  updateBound: (dataSourceId: string, state: Partial<BoundState>) => void;
  subscribeBound: (listener: () => void) => () => void;
  now?: () => number;
  visibilityTarget?: VisibilityTarget | null;
};

export type BoundPollingHandle = {
  stop(): void;
  checkNow(asView?: boolean): Promise<void>;
};

const hasBound = (bound: Record<string, BoundState>) => Object.keys(bound).length > 0;
const anyRefreshing = (bound: Record<string, BoundState>) => Object.values(bound).some((b) => b.refreshing);

function shortestIntervalMs(bound: Record<string, BoundState>): number | null {
  let minSeconds: number | null = null;
  for (const state of Object.values(bound)) {
    if (state.freshnessSeconds !== null && state.freshnessSeconds > 0) {
      minSeconds = minSeconds === null ? state.freshnessSeconds : Math.min(minSeconds, state.freshnessSeconds);
    }
  }
  return minSeconds === null ? null : minSeconds * 1000;
}

export function createBoundPolling(deps: BoundPollingDeps): BoundPollingHandle {
  const now = deps.now ?? (() => Date.now());
  let stopped = false;
  let epoch = 0;
  let lastGeneration = deps.getGeneration();
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let pollStartedAt: number | null = null;
  let pollExhausted = false;
  let intervalTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalMs: number | null = null;
  let nextIntervalAt: number | null = null;
  let inFlight = false;
  let queuedAsView = false;

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    pollStartedAt = null;
  };

  const stopInterval = () => {
    if (intervalTimer !== null) {
      clearTimeout(intervalTimer);
      intervalTimer = null;
    }
    intervalMs = null;
    nextIntervalAt = null;
  };

  const schedulePoll = () => {
    if (stopped || pollTimer !== null) return;
    if (pollStartedAt === null) pollStartedAt = now();
    if (now() - pollStartedAt >= POLL_MAX_MS) {
      stopPolling();
      pollExhausted = true;
      return;
    }
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollTick();
    }, POLL_INTERVAL_MS);
  };

  const syncInterval = (forceReset: boolean) => {
    const nextMs = shortestIntervalMs(deps.getBoundSources());
    if (!forceReset && nextMs === intervalMs) return;
    stopInterval();
    if (stopped || nextMs === null) return;
    intervalMs = nextMs;
    nextIntervalAt = now() + nextMs;
    intervalTimer = setTimeout(onIntervalTick, nextMs);
  };

  const onIntervalTick = () => {
    intervalTimer = null;
    if (stopped || intervalMs === null) return;
    nextIntervalAt = now() + intervalMs;
    intervalTimer = setTimeout(onIntervalTick, intervalMs);
    void check(true, true);
  };

  const pollTick = async () => {
    if (stopped) return;
    const callEpoch = epoch;
    const reachedCap = pollStartedAt !== null && now() - pollStartedAt >= POLL_MAX_MS;
    await check(false, false);
    if (stopped || callEpoch !== epoch) return;
    if (!anyRefreshing(deps.getBoundSources())) {
      stopPolling();
      pollExhausted = false;
      return;
    }
    if (reachedCap || (pollStartedAt !== null && now() - pollStartedAt >= POLL_MAX_MS)) {
      stopPolling();
      pollExhausted = true;
      return;
    }
    schedulePoll();
  };

  const check = async (asView: boolean, restartPoll: boolean): Promise<void> => {
    if (stopped) return;
    if (inFlight) {
      if (asView) queuedAsView = true;
      return;
    }
    const reportId = deps.getReportId();
    if (!reportId || !hasBound(deps.getBoundSources())) return;
    inFlight = true;
    const callEpoch = epoch;
    try {
      const statuses = await deps.fetchStatus(reportId, { asView });
      if (stopped || callEpoch !== epoch || !statuses) return;
      const bound = deps.getBoundSources();
      const loaded = deps.getLoadedHashes();
      let stillRefreshing = false;
      for (const [dsId, entry] of Object.entries(statuses)) {
        if (!bound[dsId]) continue;
        const refreshing = entry.status === "refreshing";
        if (refreshing) stillRefreshing = true;
        const loadedHash = loaded[dsId] ?? null;
        const pendingUpdate = entry.hash !== null && entry.hash !== loadedHash ? { hash: entry.hash, asOf: entry.asOf } : null;
        deps.updateBound(dsId, { refreshing, pendingUpdate });
      }
      if (stillRefreshing) {
        if (restartPoll) {
          stopPolling();
          pollExhausted = false;
          schedulePoll();
        }
      } else {
        stopPolling();
        pollExhausted = false;
      }
    } finally {
      inFlight = false;
      if (!stopped && callEpoch === epoch && queuedAsView) {
        queuedAsView = false;
        void check(true, true);
      }
    }
  };

  const sync = () => {
    if (stopped) return;
    const gen = deps.getGeneration();
    if (gen !== lastGeneration) {
      lastGeneration = gen;
      epoch++;
      stopPolling();
      pollExhausted = false;
      syncInterval(true);
    } else {
      syncInterval(false);
    }
    if (anyRefreshing(deps.getBoundSources())) {
      if (!pollExhausted && pollTimer === null && !inFlight) schedulePoll();
    } else {
      stopPolling();
      pollExhausted = false;
    }
  };

  const onVisibilityChange = () => {
    if (stopped) return;
    if (deps.visibilityTarget?.visibilityState !== "visible") return;
    if (!hasBound(deps.getBoundSources())) return;
    const overdueInterval = nextIntervalAt !== null && now() >= nextIntervalAt;
    if (overdueInterval) {
      syncInterval(true);
      void check(true, true);
    } else {
      void check(false, true);
    }
  };

  const unsubscribe = deps.subscribeBound(sync);
  deps.visibilityTarget?.addEventListener("visibilitychange", onVisibilityChange);
  sync();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      epoch++;
      stopPolling();
      stopInterval();
      unsubscribe();
      deps.visibilityTarget?.removeEventListener("visibilitychange", onVisibilityChange);
    },
    checkNow: (asView = false) => check(asView, true),
  };
}

let activePolling: BoundPollingHandle | null = null;

export function startBoundPolling(): void {
  if (activePolling) return;
  activePolling = createBoundPolling({
    fetchStatus: (reportId, opts) => fetchBindingStatus(bindingStatusDeps(), reportId, opts),
    getReportId: () => (libraryMode() === "server" ? (reportSession.activeId() ?? useDocumentStore.getState().report.id) : null),
    getBoundSources: () => useBoundSources.getState().bound,
    getGeneration: () => useBoundSources.getState().generation,
    getLoadedHashes: () =>
      Object.fromEntries(useDocumentStore.getState().report.dataSources.map((ds) => [ds.id, ds.snapshot?.hash ?? null])),
    updateBound: (dsId, state) => {
      const { pendingUpdate } = state;
      if (pendingUpdate && !sendsDraftQueries(useUiStore.getState())) {
        showNewServerData(dsId, pendingUpdate);
        state = { ...state, pendingUpdate: null };
      }
      useBoundSources.getState().update(dsId, state);
    },
    subscribeBound: (listener) => useBoundSources.subscribe(listener),
    visibilityTarget: typeof document !== "undefined" ? document : null,
  });
}
