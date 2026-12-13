/**
 * Limits count BigQuery statements, not requests. Every limit is checked before any state changes, so a refusal on one
 * never spends budget on another. Slots are held through `jobs.query`'s synchronous wait, so a cold dashboard briefly
 * needs more than the cap: a caller refused only for a slot may wait for one (`acquireWaiting`).
 */

export type BigQueryRateLimits = {
  viewLinkPerMin: number;
  viewLinkPerHour: number;
  viewLinkMaxInFlight: number;
  bindingPerMin: number;
  bindingPerHour: number;
  bindingMaxInFlight: number;
};

export const DEFAULT_BIGQUERY_RATE_LIMITS: Omit<BigQueryRateLimits, "viewLinkMaxInFlight"> = {
  viewLinkPerMin: 120,
  viewLinkPerHour: 600,
  bindingPerMin: 240,
  bindingPerHour: 2000,
  bindingMaxInFlight: 16,
};

export function defaultViewLinkMaxInFlight(bindingMaxInFlight: number): number {
  return Math.max(1, Math.floor(bindingMaxInFlight / 2));
}

export const DEFAULT_IN_FLIGHT_WAIT_MS = 8_000;
const MAX_WAITERS_PER_BINDING = 128;

export type RateLimitAcquireInput = {
  bindingKey: string;
  /** Set for every caller who can't edit the report. */
  viewLinkKey?: string;
};

export type RateLimitRefusal = { ok: false; scope: "view_link" | "binding" | "in_flight"; retryAfterSeconds: number };
/** `releaseViewer` frees only the viewer's share early, for a job others joined that outlives the viewer's interest. */
export type RateLimitAcquireResult = { ok: true; release: () => void; releaseViewer: () => void } | RateLimitRefusal;

export type BigQueryRateLimiter = {
  acquire(input: RateLimitAcquireInput): RateLimitAcquireResult;
  acquireWaiting(input: RateLimitAcquireInput, maxWaitMs?: number): Promise<RateLimitAcquireResult>;
  inFlightCount(bindingKey: string, viewLinkKey?: string): number;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const IN_FLIGHT_RETRY_AFTER_SECONDS = 2;

function pruneOlderThan(timestamps: number[], cutoffMs: number): number[] {
  let start = 0;
  while (start < timestamps.length && timestamps[start]! <= cutoffMs) start++;
  return start > 0 ? timestamps.slice(start) : timestamps;
}

function checkWindow(
  timestamps: readonly number[],
  nowMs: number,
  perMin: number,
  perHour: number,
): number | null {
  if (timestamps.length >= perHour) {
    const oldest = timestamps[timestamps.length - perHour]!;
    return Math.max(1, Math.ceil((oldest + HOUR_MS - nowMs) / 1000));
  }
  const minCutoff = nowMs - MINUTE_MS;
  let inLastMin = 0;
  let oldestInMin = nowMs;
  for (let i = timestamps.length - 1; i >= 0; i--) {
    const ts = timestamps[i]!;
    if (ts <= minCutoff) break;
    inLastMin++;
    oldestInMin = ts;
  }
  if (inLastMin >= perMin) {
    return Math.max(1, Math.ceil((oldestInMin + MINUTE_MS - nowMs) / 1000));
  }
  return null;
}

type Waiter = {
  input: RateLimitAcquireInput;
  resolve: (result: RateLimitAcquireResult) => void;
  timer: ReturnType<typeof setTimeout>;
};

export function createBigQueryRateLimiter(
  limits: Partial<BigQueryRateLimits> = {},
  now: () => number = () => Date.now(),
): BigQueryRateLimiter {
  const base = { ...DEFAULT_BIGQUERY_RATE_LIMITS, ...limits };
  const cfg: BigQueryRateLimits = {
    ...base,
    viewLinkMaxInFlight: limits.viewLinkMaxInFlight ?? defaultViewLinkMaxInFlight(base.bindingMaxInFlight),
  };
  const bindingHistory = new Map<string, number[]>();
  const viewLinkHistory = new Map<string, number[]>();
  const inFlight = new Map<string, number>();
  const waiters = new Map<string, Waiter[]>();

  const viewerSlotKey = (bindingKey: string, viewLinkKey: string) => `${bindingKey}\u0000${viewLinkKey}`;

  function getPruned(store: Map<string, number[]>, key: string, nowMs: number): number[] {
    const raw = store.get(key);
    if (!raw || raw.length === 0) return [];
    const pruned = pruneOlderThan(raw, nowMs - HOUR_MS);
    if (pruned.length === 0) store.delete(key);
    else if (pruned !== raw) store.set(key, pruned);
    return pruned;
  }

  function bump(key: string, delta: number): void {
    const next = (inFlight.get(key) ?? 0) + delta;
    if (next <= 0) inFlight.delete(key);
    else inFlight.set(key, next);
  }

  function acquire({ bindingKey, viewLinkKey }: RateLimitAcquireInput): RateLimitAcquireResult {
    const nowMs = now();
    const viewerKey = viewLinkKey ? viewerSlotKey(bindingKey, viewLinkKey) : null;
    // Windows first: a caller over budget is refused outright, never queued for an in-flight slot.
    const viewTimestamps = viewLinkKey ? getPruned(viewLinkHistory, viewLinkKey, nowMs) : null;
    if (viewTimestamps) {
      const wait = checkWindow(viewTimestamps, nowMs, cfg.viewLinkPerMin, cfg.viewLinkPerHour);
      if (wait !== null) return { ok: false, scope: "view_link", retryAfterSeconds: wait };
    }

    const bindingTimestamps = getPruned(bindingHistory, bindingKey, nowMs);
    const bindingWait = checkWindow(bindingTimestamps, nowMs, cfg.bindingPerMin, cfg.bindingPerHour);
    if (bindingWait !== null) return { ok: false, scope: "binding", retryAfterSeconds: bindingWait };

    if ((inFlight.get(bindingKey) ?? 0) >= cfg.bindingMaxInFlight) {
      return { ok: false, scope: "in_flight", retryAfterSeconds: IN_FLIGHT_RETRY_AFTER_SECONDS };
    }
    if (viewerKey && (inFlight.get(viewerKey) ?? 0) >= cfg.viewLinkMaxInFlight) {
      return { ok: false, scope: "in_flight", retryAfterSeconds: IN_FLIGHT_RETRY_AFTER_SECONDS };
    }

    bindingTimestamps.push(nowMs);
    bindingHistory.set(bindingKey, bindingTimestamps);
    if (viewLinkKey && viewTimestamps) {
      viewTimestamps.push(nowMs);
      viewLinkHistory.set(viewLinkKey, viewTimestamps);
    }
    bump(bindingKey, 1);
    if (viewerKey) bump(viewerKey, 1);

    let released = false;
    let viewerReleased = viewerKey === null;
    const releaseViewer = () => {
      if (viewerReleased) return;
      viewerReleased = true;
      bump(viewerKey!, -1);
      wakeWaiters(bindingKey);
    };
    const release = () => {
      if (released) return;
      released = true;
      bump(bindingKey, -1);
      if (!viewerReleased) {
        viewerReleased = true;
        bump(viewerKey!, -1);
      }
      wakeWaiters(bindingKey);
    };
    return { ok: true, release, releaseViewer };
  }

  function wakeWaiters(bindingKey: string): void {
    const queue = waiters.get(bindingKey);
    if (!queue) return;
    for (let i = 0; i < queue.length; ) {
      if ((inFlight.get(bindingKey) ?? 0) >= cfg.bindingMaxInFlight) break;
      const waiter = queue[i]!;
      const result = acquire(waiter.input);
      if (!result.ok && result.scope === "in_flight") {
        i++;
        continue;
      }
      queue.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(result);
    }
    if (queue.length === 0) waiters.delete(bindingKey);
  }

  return {
    acquire,

    acquireWaiting(input, maxWaitMs = DEFAULT_IN_FLIGHT_WAIT_MS) {
      const first = acquire(input);
      if (first.ok || first.scope !== "in_flight" || maxWaitMs <= 0) return Promise.resolve(first);
      const queue = waiters.get(input.bindingKey) ?? [];
      if (queue.length >= MAX_WAITERS_PER_BINDING) return Promise.resolve(first);
      // One viewer may hold at most twice its in-flight cap in places, so it can't fill the binding's queue.
      if (input.viewLinkKey) {
        const own = queue.filter((w) => w.input.viewLinkKey === input.viewLinkKey).length;
        if (own >= 2 * cfg.viewLinkMaxInFlight) return Promise.resolve(first);
      }
      return new Promise<RateLimitAcquireResult>((resolve) => {
        const waiter: Waiter = {
          input,
          resolve,
          timer: setTimeout(() => {
            const current = waiters.get(input.bindingKey);
            const index = current?.indexOf(waiter) ?? -1;
            if (index >= 0) current!.splice(index, 1);
            if (current?.length === 0) waiters.delete(input.bindingKey);
            resolve(first);
          }, maxWaitMs),
        };
        queue.push(waiter);
        waiters.set(input.bindingKey, queue);
      });
    },

    inFlightCount(bindingKey, viewLinkKey) {
      return inFlight.get(viewLinkKey ? viewerSlotKey(bindingKey, viewLinkKey) : bindingKey) ?? 0;
    },
  };
}
