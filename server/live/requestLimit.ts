import { createHash } from "node:crypto";

/**
 * Per-caller request rate and concurrency limiter for query routes, run before authorisation and report loading so
 * invalid or refused requests count too. Lives in server memory, like the per-source statement limits.
 */

export type QueryRequestLimits = {
  /** Burst of requests a caller may send at once before refilling. */
  capacity: number;
  /** Sustained requests per second refilled back into the caller's bucket. */
  refillPerSecond: number;
  /** Concurrent in-flight HTTP query/poll requests per caller. */
  maxInFlight: number;
};

/**
 * Sized from real browser use: opening a dashboard sends ~7-16 requests, dragging a slider across 6 charts sends ~100/s
 * for a couple of seconds, and polling slow jobs sends up to ~16/s; browser caps local concurrency at 16 per source.
 */
export const DEFAULT_QUERY_REQUEST_LIMITS: QueryRequestLimits = {
  capacity: 300,
  refillPerSecond: 20,
  maxInFlight: 32,
};

export type QueryRequestAcquireResult =
  | { ok: true; release: () => void }
  | { ok: false; retryAfterSeconds: number };

export type QueryRequestConsumeResult =
  | { ok: true }
  | { ok: false; retryAfterSeconds: number };

export type QueryRequestLimiter = {
  acquire(callerKey: string, credential?: string): QueryRequestAcquireResult;
  /** Charges additional tokens for a multi-item batch after its initial acquire. */
  consume(callerKey: string, count: number, credential?: string): QueryRequestConsumeResult;
  /** True when at least one caller credential is currently in a short post-429 cool-down. */
  hasBlocked(): boolean;
  /** Returns retry-after seconds if `credential` is currently in a short post-429 cool-down, else null. */
  checkBlocked(credential: string): number | null;
};

type Bucket = {
  tokens: number;
  updatedAtMs: number;
  inFlight: number;
};

type Blocked = {
  untilMs: number;
  /** When set, the cool-down only holds while the caller is still at `maxInFlight`. */
  inFlightBucket?: Bucket;
};

const IN_FLIGHT_RETRY_AFTER_SECONDS = 2;
const SWEEP_THRESHOLD = 1_000;
/** Short pre-auth cool-down for a credential that just hit 429, so a tight retry loop skips auth DB lookups too. */
const BLOCK_COOLDOWN_MS = 1_000;

const hashCredential = (credential: string) => createHash("sha256").update(credential).digest("hex");

export function createQueryRequestLimiter(
  limits: Partial<QueryRequestLimits> = {},
  now: () => number = () => Date.now(),
): QueryRequestLimiter {
  const cfg: QueryRequestLimits = { ...DEFAULT_QUERY_REQUEST_LIMITS, ...limits };
  const buckets = new Map<string, Bucket>();
  const blocked = new Map<string, Blocked>();

  function refilled(bucket: Bucket, nowMs: number): number {
    if (nowMs <= bucket.updatedAtMs) return bucket.tokens;
    const elapsedSec = (nowMs - bucket.updatedAtMs) / 1000;
    return Math.min(cfg.capacity, bucket.tokens + elapsedSec * cfg.refillPerSecond);
  }

  function sweep(nowMs: number): void {
    if (buckets.size >= SWEEP_THRESHOLD) {
      for (const [key, bucket] of buckets) {
        if (bucket.inFlight === 0 && refilled(bucket, nowMs) >= cfg.capacity) {
          buckets.delete(key);
        }
      }
    }
    if (blocked.size >= SWEEP_THRESHOLD) {
      for (const [key, entry] of blocked) {
        if (entry.untilMs <= nowMs || (entry.inFlightBucket && entry.inFlightBucket.inFlight < cfg.maxInFlight)) {
          blocked.delete(key);
        }
      }
    }
  }

  function blockCredential(credential: string | undefined, nowMs: number, retryAfterSeconds: number, inFlightBucket?: Bucket): void {
    if (!credential) return;
    sweep(nowMs);
    const ms = Math.min(retryAfterSeconds * 1000, BLOCK_COOLDOWN_MS);
    blocked.set(hashCredential(credential), { untilMs: nowMs + ms, ...(inFlightBucket && { inFlightBucket }) });
  }

  function getBucket(callerKey: string, nowMs: number): Bucket {
    let bucket = buckets.get(callerKey);
    if (!bucket) {
      sweep(nowMs);
      bucket = { tokens: cfg.capacity, updatedAtMs: nowMs, inFlight: 0 };
      buckets.set(callerKey, bucket);
    } else {
      bucket.tokens = refilled(bucket, nowMs);
      bucket.updatedAtMs = nowMs;
    }
    return bucket;
  }

  return {
    hasBlocked: () => blocked.size > 0,

    checkBlocked(credential) {
      if (blocked.size === 0) return null;
      const key = hashCredential(credential);
      const entry = blocked.get(key);
      if (!entry) return null;
      const nowMs = now();
      if (entry.untilMs <= nowMs || (entry.inFlightBucket && entry.inFlightBucket.inFlight < cfg.maxInFlight)) {
        blocked.delete(key);
        return null;
      }
      return entry.inFlightBucket
        ? IN_FLIGHT_RETRY_AFTER_SECONDS
        : Math.max(1, Math.ceil((entry.untilMs - nowMs) / 1000));
    },

    acquire(callerKey, credential) {
      const nowMs = now();
      const bucket = getBucket(callerKey, nowMs);

      if (bucket.tokens < 1) {
        const waitSec = Math.max(1, Math.ceil((1 - bucket.tokens) / cfg.refillPerSecond));
        blockCredential(credential, nowMs, waitSec);
        return { ok: false, retryAfterSeconds: waitSec };
      }
      if (bucket.inFlight >= cfg.maxInFlight) {
        blockCredential(credential, nowMs, IN_FLIGHT_RETRY_AFTER_SECONDS, bucket);
        return { ok: false, retryAfterSeconds: IN_FLIGHT_RETRY_AFTER_SECONDS };
      }

      bucket.tokens -= 1;
      bucket.inFlight += 1;
      let released = false;
      return {
        ok: true,
        release: () => {
          if (released) return;
          released = true;
          bucket.inFlight = Math.max(0, bucket.inFlight - 1);
          if (bucket.inFlight === 0 && refilled(bucket, now()) >= cfg.capacity) {
            buckets.delete(callerKey);
          }
        },
      };
    },

    consume(callerKey, count, credential) {
      if (count <= 0) return { ok: true };
      const nowMs = now();
      const bucket = getBucket(callerKey, nowMs);
      if (bucket.tokens < count) {
        const waitSec = Math.max(1, Math.ceil((count - bucket.tokens) / cfg.refillPerSecond));
        blockCredential(credential, nowMs, waitSec);
        return { ok: false, retryAfterSeconds: waitSec };
      }
      bucket.tokens -= count;
      return { ok: true };
    },
  };
}
