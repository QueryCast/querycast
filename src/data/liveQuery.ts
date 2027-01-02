import { useEffect, useEffectEvent, useRef, useState } from "react";
import { create } from "zustand";
import { useLiveBindings } from "../app/liveBindings";
import { getActiveShareToken, reportSession } from "../app/library";
import { useDocumentStore } from "../document/store";
import { isLiveSource } from "../document/types";
import { useUiStore } from "../ui/store";
import { readThrough } from "./sourceRequest";
import { SHARE_TOKEN_HEADER, type FetchLike } from "../persistence/httpRepositories";
import {
  encodeLiveBatch,
  isLiveErrorCode,
  liveQueryCacheKey,
  MAX_LIVE_BATCH_ITEMS,
  type LiveAnyPollResponse,
  type LiveAnyStartResponse,
  type LiveBatchItemRequest,
  type LiveBatchItemResponse,
  type LiveErrorCode,
  type LiveQueryRequest,
  type LiveReadyResponse,
} from "../query/liveProtocol";

export const MAX_LIVE_CACHE_ENTRIES = 500;
const DEFAULT_POLL_INTERVAL_MS = 500;
const MAX_POLL_INTERVAL_MS = 10_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 240;
/** Times a request the server refused as "too many queries" is tried again, after its Retry-After plus jitter. */
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RATE_LIMIT_WAIT_MS = 30_000;
/**
 * Live requests running at once per data source: the rest queue here instead of piling onto the server's per-binding
 * in-flight cap (a chart sends up to five statements).
 */
export const MAX_CONCURRENT_LIVE_QUERIES_PER_SOURCE = 4;
/** The server answers for a local source itself, so a page's charts ask together: queueing would cost a round trip each time. */
const MAX_CONCURRENT_LOCAL_QUERIES_PER_SOURCE = 16;

export class LiveQueryError extends Error {
  readonly code?: LiveErrorCode;
  readonly status?: number;
  /** From a 429's Retry-After: how long the server asked to wait. */
  readonly retryAfterSeconds?: number;
  constructor(message: string, code?: LiveErrorCode, status?: number, retryAfterSeconds?: number) {
    super(message);
    this.name = "LiveQueryError";
    if (code !== undefined) this.code = code;
    if (status !== undefined) this.status = status;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type LiveQueryTransport = {
  start(
    reportId: string,
    request: LiveQueryRequest,
    signal?: AbortSignal,
  ): Promise<LiveAnyStartResponse>;
  /** Optional streaming batch start: coalesces sibling requests from the same render tick into one HTTP round trip. */
  startBatch?(
    reportId: string,
    items: readonly LiveBatchItemRequest[],
    onItem: (item: LiveBatchItemResponse) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  poll(
    reportId: string,
    jobId: string,
    signal?: AbortSignal,
  ): Promise<LiveAnyPollResponse>;
  /** Best-effort server-side job cancellation when a pending 202 query is aborted before finishing. */
  cancel?(reportId: string, jobId: string): Promise<void>;
};

export type HttpLiveQueryTransportOptions = {
  baseUrl?: string;
  fetch?: FetchLike;
  shareToken?: string | (() => string | null);
};

const enc = encodeURIComponent;

async function resolveShareToken(options: HttpLiveQueryTransportOptions): Promise<string | null> {
  return (typeof options.shareToken === "function" ? options.shareToken() : options.shareToken) ?? null;
}

function buildHeaders(jsonBody: boolean, shareToken: string | null): Headers {
  const headers = new Headers({ "x-requested-with": "QueryCast" });
  if (jsonBody) headers.set("content-type", "application/json");
  if (shareToken) headers.set(SHARE_TOKEN_HEADER, shareToken);
  return headers;
}

async function readError(
  res: Response,
  fallback: string,
  options: HttpLiveQueryTransportOptions,
  shareToken: string | null,
): Promise<LiveQueryError> {
  let message: string | undefined;
  let code: LiveErrorCode | undefined;
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    if (typeof body.error === "string" && body.error.trim()) message = body.error;
    if (isLiveErrorCode(body.code)) code = body.code;
  } catch {
    // Not JSON: status code says enough.
  }

  if (res.status === 401) {
    if (!shareToken && !options.fetch && typeof window !== "undefined") window.location.reload();
    return new LiveQueryError(message ?? "Sign in required to run live queries.", code ?? "auth_required", 401);
  }
  if (res.status === 403 && !code) code = "no_access";
  if (res.status === 429 && !code) code = "rate_limited";
  const retryAfter = Number(res.headers.get("retry-after"));
  return new LiveQueryError(
    message ?? `${fallback} (${res.status})`,
    code,
    res.status,
    res.status === 429 && Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined,
  );
}

export function createHttpLiveQueryTransport(options: HttpLiveQueryTransportOptions = {}): LiveQueryTransport {
  const baseUrl = options.baseUrl ?? "";
  const doFetch: FetchLike = (url, init) => (options.fetch ?? globalThis.fetch.bind(globalThis))(url, init);

  return {
    async start(
      reportId: string,
      request: LiveQueryRequest,
      signal?: AbortSignal,
    ): Promise<LiveAnyStartResponse> {
      const shareToken = await resolveShareToken(options);
      const headers = buildHeaders(true, shareToken);
      const res = await doFetch(`${baseUrl}/api/reports/${enc(reportId)}/live/query`, {
        method: "POST",
        headers,
        body: JSON.stringify(request),
        signal,
      });
      if (res.status !== 200 && res.status !== 202) {
        throw await readError(res, "Live query failed", options, shareToken);
      }
      const body = (await res.json()) as LiveAnyStartResponse | { status: "error"; error: string; code?: unknown };
      if (!body || typeof body !== "object" || !("status" in body)) {
        throw new LiveQueryError("Live query returned an unexpected response.", "invalid_spec", res.status);
      }
      if (body.status === "error") {
        throw new LiveQueryError(body.error, isLiveErrorCode(body.code) ? body.code : undefined, res.status);
      }
      return body;
    },

    async startBatch(
      reportId: string,
      items: readonly LiveBatchItemRequest[],
      onItem: (item: LiveBatchItemResponse) => void,
      signal?: AbortSignal,
    ): Promise<void> {
      const shareToken = await resolveShareToken(options);
      const headers = buildHeaders(true, shareToken);
      const res = await doFetch(`${baseUrl}/api/reports/${enc(reportId)}/live/batch`, {
        method: "POST",
        headers,
        body: JSON.stringify(encodeLiveBatch(items)),
        signal,
      });
      if (!res.ok) {
        throw await readError(res, "Live query batch failed", options, shareToken);
      }
      const emitLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const parsed = JSON.parse(trimmed) as LiveBatchItemResponse;
        if (parsed && typeof parsed === "object" && typeof parsed.id === "string") onItem(parsed);
      };
      if (!res.body) {
        const text = await res.text();
        for (const line of text.split("\n")) emitLine(line);
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            emitLine(line);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) emitLine(buffer);
      } finally {
        reader.releaseLock();
      }
    },

    async poll(
      reportId: string,
      jobId: string,
      signal?: AbortSignal,
    ): Promise<LiveAnyPollResponse> {
      const shareToken = await resolveShareToken(options);
      const headers = buildHeaders(false, shareToken);
      const res = await doFetch(`${baseUrl}/api/reports/${enc(reportId)}/live/jobs/${enc(jobId)}`, {
        method: "GET",
        headers,
        signal,
      });
      if (res.status !== 200 && res.status !== 202) {
        throw await readError(res, "Live query job status check failed", options, shareToken);
      }
      const body = (await res.json()) as LiveAnyPollResponse;
      if (!body || typeof body !== "object" || !("status" in body)) {
        throw new LiveQueryError("Live query job status returned an unexpected response.", "invalid_spec", res.status);
      }
      return body;
    },

    async cancel(reportId: string, jobId: string): Promise<void> {
      const shareToken = await resolveShareToken(options);
      const headers = buildHeaders(false, shareToken);
      await doFetch(`${baseUrl}/api/reports/${enc(reportId)}/live/jobs/${enc(jobId)}`, {
        method: "DELETE",
        headers,
      });
    },
  };
}

const defaultHttpTransport = createHttpLiveQueryTransport({ shareToken: () => getActiveShareToken() });

let customTransport: LiveQueryTransport | null = null;
let customReportIdResolver: (() => string) | null = null;

export function setLiveQueryTransport(transport: LiveQueryTransport | null): void {
  customTransport = transport;
}

export function setLiveQueryReportIdResolver(resolver: (() => string) | null): void {
  customReportIdResolver = resolver;
}

const activeTransport = (): LiveQueryTransport => customTransport ?? defaultHttpTransport;

function resolveReportId(dataSourceId: string): string {
  if (customReportIdResolver) return customReportIdResolver();
  return readThrough(useUiStore.getState().preview, dataSourceId, reportSession.activeId() ?? useDocumentStore.getState().report.id);
}

function createAbortError(): Error {
  const err = new Error("Live query aborted");
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function clampPollMs(ms: number | undefined, fallback: number): number {
  const raw = ms ?? fallback;
  if (!Number.isFinite(raw) || raw < 0) return fallback;
  return Math.min(raw, MAX_POLL_INTERVAL_MS);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class RestartRateLimitedQuery extends Error {
  constructor(readonly error: LiveQueryError) {
    super(error.message);
  }
}

type BatchWaiter = {
  id: string;
  request: LiveQueryRequest;
  signal: AbortSignal;
  settled: boolean;
  resolve: (value: LiveAnyStartResponse) => void;
  reject: (err: unknown) => void;
};

type BatchBucket = {
  transport: LiveQueryTransport;
  reportId: string;
  waiters: BatchWaiter[];
  flushed: boolean;
};

const pendingBatches = new Map<string, BatchBucket>();
let batchSeq = 0;

function errorFromBatchItem(item: LiveBatchItemResponse): LiveQueryError {
  const body = item.body as { error?: unknown; code?: unknown };
  const message = typeof body?.error === "string" && body.error.trim() ? body.error : `Live query failed (${item.status})`;
  let code = isLiveErrorCode(body?.code) ? body.code : undefined;
  if (item.status === 401 && !code) code = "auth_required";
  if (item.status === 403 && !code) code = "no_access";
  if (item.status === 429 && !code) code = "rate_limited";
  return new LiveQueryError(message, code, item.status, item.status === 429 ? item.retryAfterSeconds : undefined);
}

function flushBatch(key: string, bucket: BatchBucket): void {
  if (bucket.flushed) return;
  bucket.flushed = true;
  if (pendingBatches.get(key) === bucket) pendingBatches.delete(key);

  const active = bucket.waiters.filter((w) => !w.settled && !w.signal.aborted);
  if (active.length === 0) return;
  if (active.length === 1) {
    const only = active[0]!;
    void bucket.transport.start(bucket.reportId, only.request, only.signal).then(
      (res) => {
        if (!only.settled) {
          only.settled = true;
          only.resolve(res);
        }
      },
      (err) => {
        if (!only.settled) {
          only.settled = true;
          only.reject(err);
        }
      },
    );
    return;
  }

  const byId = new Map<string, BatchWaiter>();
  const batchAc = new AbortController();
  let remainingActive = active.length;
  const cleanups: (() => void)[] = [];

  for (const w of active) {
    byId.set(w.id, w);
    const onAbort = () => {
      if (w.settled) return;
      w.settled = true;
      remainingActive -= 1;
      w.reject(createAbortError());
      if (remainingActive <= 0) batchAc.abort();
    };
    w.signal.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => w.signal.removeEventListener("abort", onAbort));
  }

  const payload: LiveBatchItemRequest[] = active.map((w) => ({ id: w.id, request: w.request }));
  void bucket.transport
    .startBatch!(
      bucket.reportId,
      payload,
      (item) => {
        const w = byId.get(item.id);
        if (!w || w.settled) {
          // If this widget aborted mid-batch and the server already turned it into a 202 job, cancel it so it doesn't strand a slot.
          if (
            item.status === 202 &&
            item.body &&
            typeof item.body === "object" &&
            item.body.status === "pending" &&
            typeof item.body.jobId === "string" &&
            bucket.transport.cancel
          ) {
            void bucket.transport.cancel(bucket.reportId, item.body.jobId).catch(() => undefined);
          }
          return;
        }
        w.settled = true;
        remainingActive -= 1;
        if ((item.status === 200 || item.status === 202) && item.body && typeof item.body === "object" && item.body.status !== "error") {
          w.resolve(item.body as LiveAnyStartResponse);
        } else {
          w.reject(errorFromBatchItem(item));
        }
      },
      batchAc.signal,
    )
    .then(
      () => {
        for (const w of active) {
          if (!w.settled) {
            w.settled = true;
            w.reject(new LiveQueryError("Live query batch ended before answering this request.", "invalid_spec"));
          }
        }
      },
      (err) => {
        for (const w of active) {
          if (!w.settled) {
            w.settled = true;
            w.reject(w.signal.aborted ? createAbortError() : err);
          }
        }
      },
    )
    .finally(() => {
      for (const cleanup of cleanups) cleanup();
    });
}

function startViaBatch(
  transport: LiveQueryTransport,
  reportId: string,
  request: LiveQueryRequest,
  signal: AbortSignal,
): Promise<LiveAnyStartResponse> {
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<LiveAnyStartResponse>((resolve, reject) => {
    const id = `b${++batchSeq}`;
    const key = reportId;
    let bucket = pendingBatches.get(key);
    if (!bucket || bucket.flushed || bucket.transport !== transport || bucket.waiters.length >= MAX_LIVE_BATCH_ITEMS) {
      if (bucket && !bucket.flushed) flushBatch(key, bucket);
      bucket = { transport, reportId, waiters: [], flushed: false };
      pendingBatches.set(key, bucket);
      const scheduled = bucket;
      queueMicrotask(() => flushBatch(key, scheduled));
    }
    const waiter: BatchWaiter = { id, request, signal, settled: false, resolve, reject };
    const onPreFlushAbort = () => {
      if (waiter.settled || bucket!.flushed) return;
      waiter.settled = true;
      const idx = bucket!.waiters.indexOf(waiter);
      if (idx >= 0) bucket!.waiters.splice(idx, 1);
      reject(createAbortError());
    };
    signal.addEventListener("abort", onPreFlushAbort, { once: true });
    bucket.waiters.push(waiter);
    if (bucket.waiters.length >= MAX_LIVE_BATCH_ITEMS) {
      flushBatch(key, bucket);
    }
  });
}

async function executeOverTransport<R extends LiveQueryRequest>(
  transport: LiveQueryTransport,
  reportId: string,
  request: R,
  signal: AbortSignal,
  opts: { pollIntervalMs?: number; maxPollAttempts?: number; rateLimitRetryDelayMs?: (retryAfterSeconds?: number) => number },
  /** Called once the server answers 202: the job now runs (and holds its slot) on the server. */
  onPending?: () => void,
  useBatch = false,
): Promise<LiveReadyResponse<R>> {
  const started =
    useBatch && transport.startBatch
      ? await startViaBatch(transport, reportId, request, signal)
      : await transport.start(reportId, request, signal);
  if (started.status === "ready") return started as LiveReadyResponse<R>;
  onPending?.();

  const jobId = started.jobId;
  let cancelSent = false;
  const cancelServerJob = () => {
    if (cancelSent || !transport.cancel) return;
    cancelSent = true;
    void transport.cancel(reportId, jobId).catch(() => {
      // Best-effort cancellation: ignore network errors or already-finished jobs.
    });
  };

  if (signal.aborted) {
    cancelServerJob();
    throw createAbortError();
  }

  signal.addEventListener("abort", cancelServerJob, { once: true });
  try {
    const fallbackMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxAttempts = opts.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
    const retryDelay = opts.rateLimitRetryDelayMs ?? rateLimitRetryDelayMs;
    let nextWaitMs = clampPollMs(started.pollAfterMs, fallbackMs);
    let pollRateLimitRetries = 0;
    let lastPollRateLimit: LiveQueryError | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await sleepWithAbort(nextWaitMs, signal);
      let polled: LiveAnyPollResponse;
      try {
        polled = await transport.poll(reportId, jobId, signal);
      } catch (err) {
        if (lastPollRateLimit && err instanceof LiveQueryError && err.code === "job_not_found") {
          throw new RestartRateLimitedQuery(lastPollRateLimit);
        }
        const limited = err instanceof LiveQueryError && err.code === "rate_limited";
        if (limited && pollRateLimitRetries < MAX_RATE_LIMIT_RETRIES && !signal.aborted) {
          pollRateLimitRetries += 1;
          lastPollRateLimit = err;
          nextWaitMs = retryDelay(err.retryAfterSeconds);
          continue;
        }
        if (limited) cancelServerJob();
        throw err;
      }
      if (polled.status === "ready") return polled as LiveReadyResponse<R>;
      if (polled.status === "error") {
        const code = isLiveErrorCode(polled.code) ? polled.code : undefined;
        if (lastPollRateLimit && code === "job_not_found") throw new RestartRateLimitedQuery(lastPollRateLimit);
        throw new LiveQueryError(polled.error, code);
      }
      pollRateLimitRetries = 0;
      lastPollRateLimit = null;
      nextWaitMs = clampPollMs(polled.pollAfterMs, fallbackMs);
    }
    cancelServerJob();
    throw new LiveQueryError("Live query timed out while waiting for the database.", "timeout");
  } catch (err) {
    if (signal.aborted || isAbortError(err)) cancelServerJob();
    throw err;
  } finally {
    signal.removeEventListener("abort", cancelServerJob);
  }
}

const sourceSlots = new Map<string, { active: number; queue: (() => void)[] }>();

/** A free slot's release function right away (so a request starts synchronously), else a promise of one. */
function acquireSourceSlot(dataSourceId: string, signal: AbortSignal): (() => void) | Promise<() => void> {
  const slots = sourceSlots.get(dataSourceId) ?? { active: 0, queue: [] };
  sourceSlots.set(dataSourceId, slots);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    slots.active -= 1;
    const next = slots.queue.shift();
    if (next) next();
    else if (slots.active === 0) sourceSlots.delete(dataSourceId);
  };
  const source = useDocumentStore.getState().report.dataSources.find((ds) => ds.id === dataSourceId);
  const most = source && !isLiveSource(source) ? MAX_CONCURRENT_LOCAL_QUERIES_PER_SOURCE : MAX_CONCURRENT_LIVE_QUERIES_PER_SOURCE;
  if (slots.active < most) {
    slots.active += 1;
    return release;
  }
  return new Promise((resolve, reject) => {
    const grant = () => {
      signal.removeEventListener("abort", onAbort);
      slots.active += 1;
      resolve(release);
    };
    const onAbort = () => {
      const index = slots.queue.indexOf(grant);
      if (index >= 0) slots.queue.splice(index, 1);
      reject(createAbortError());
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    slots.queue.push(grant);
  });
}

export function rateLimitRetryDelayMs(retryAfterSeconds: number | undefined, random: () => number = Math.random): number {
  const baseMs = Math.min(Math.max(retryAfterSeconds ?? 2, 0.5) * 1000, MAX_RATE_LIMIT_WAIT_MS);
  return Math.round(baseMs * (1 + random() * 0.5));
}

/**
 * The slot is held only until the server answers, so a 202 job's polling doesn't keep fast queries waiting behind it.
 * 429 retries wait with jitter so a dashboard's charts don't all come back at once.
 */
async function executeWithLimits<R extends LiveQueryRequest>(
  transport: LiveQueryTransport,
  reportId: string,
  request: R,
  signal: AbortSignal,
  opts: { pollIntervalMs?: number; maxPollAttempts?: number; rateLimitRetryDelayMs?: (retryAfterSeconds?: number) => number },
): Promise<LiveReadyResponse<R>> {
  let useBatch = typeof transport.startBatch === "function";
  for (let attempt = 0; ; attempt++) {
    let release = () => {};
    if (!useBatch) {
      const slot = acquireSourceSlot(request.dataSourceId, signal);
      release = typeof slot === "function" ? slot : await slot;
    }
    let pending = false;
    try {
      return await executeOverTransport(
        transport,
        reportId,
        request,
        signal,
        opts,
        () => {
          pending = true;
          release();
        },
        useBatch,
      );
    } catch (err) {
      if (err instanceof RestartRateLimitedQuery) {
        if (attempt >= MAX_RATE_LIMIT_RETRIES || signal.aborted) throw err.error;
        useBatch = false;
        release();
        continue;
      }
      const limited = err instanceof LiveQueryError && err.code === "rate_limited";
      if (!limited || pending || attempt >= MAX_RATE_LIMIT_RETRIES || signal.aborted) throw err;
      // After a batch-level admission refusal, retry individually so a batch larger than the burst cap can recover.
      useBatch = false;
      release();
      const delay = opts.rateLimitRetryDelayMs ?? rateLimitRetryDelayMs;
      await sleepWithAbort(delay(err.retryAfterSeconds), signal);
      continue;
    } finally {
      release();
    }
  }
}

export type LiveQueryEntry<T = LiveReadyResponse<LiveQueryRequest>> =
  | { status: "loading"; dataSourceId: string; startedAt: number }
  | { status: "ready"; dataSourceId: string; response: T; ms: number }
  | { status: "error"; dataSourceId: string; error: string; code?: LiveErrorCode; ms: number };

type LiveQueryState = {
  /** Insertion-ordered Map used directly as an LRU cache (oldest entry first, most recently used last). */
  entries: Map<string, LiveQueryEntry>;
  globalEpoch: number;
  sourceEpochs: Record<string, number>;
  invalidateSource: (dataSourceId: string) => void;
  clear: () => void;
};

type InflightEntry = {
  key: string;
  dataSourceId: string;
  globalEpoch: number;
  sourceEpoch: number;
  controller: AbortController;
  waiters: number;
  promise: Promise<LiveReadyResponse<LiveQueryRequest>>;
};

const inflight = new Map<string, InflightEntry>();

export function setEntryWithEvict(
  prev: Map<string, LiveQueryEntry>,
  key: string,
  entry: LiveQueryEntry,
  maxEntries = MAX_LIVE_CACHE_ENTRIES,
): Map<string, LiveQueryEntry> {
  const next = new Map(prev);
  next.delete(key);
  next.set(key, entry);
  if (next.size > maxEntries) {
    for (const [candidateKey, candidate] of next) {
      if (next.size <= maxEntries) break;
      if (candidate.status === "loading" || candidateKey === key) continue;
      next.delete(candidateKey);
    }
  }
  return next;
}

export const useLiveQueryStore = create<LiveQueryState>()((set) => ({
  entries: new Map(),
  globalEpoch: 0,
  sourceEpochs: {},

  invalidateSource: (dataSourceId) => {
    for (const [key, entry] of inflight) {
      if (entry.dataSourceId === dataSourceId) {
        entry.controller.abort();
        inflight.delete(key);
      }
    }
    set((s) => {
      const next = new Map<string, LiveQueryEntry>();
      for (const [key, entry] of s.entries) {
        if (entry.dataSourceId !== dataSourceId) next.set(key, entry);
      }
      return {
        entries: next,
        sourceEpochs: { ...s.sourceEpochs, [dataSourceId]: (s.sourceEpochs[dataSourceId] ?? 0) + 1 },
      };
    });
  },

  clear: () => {
    for (const entry of inflight.values()) entry.controller.abort();
    inflight.clear();
    set((s) => ({ entries: new Map(), globalEpoch: s.globalEpoch + 1, sourceEpochs: {} }));
  },
}));

export function invalidateLiveSource(dataSourceId: string): void {
  useLiveQueryStore.getState().invalidateSource(dataSourceId);
}

export function clearLiveQueryCache(): void {
  useLiveQueryStore.getState().clear();
}

function attachWaiter<T>(entry: InflightEntry, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  entry.waiters++;
  if (!signal) {
    return (entry.promise as Promise<T>).finally(() => {
      entry.waiters = Math.max(0, entry.waiters - 1);
    });
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) {
        // Defer abort by one microtask so React StrictMode remounts and hover->open transitions reuse the in-flight query.
        queueMicrotask(() => {
          if (entry.waiters === 0) entry.controller.abort();
        });
      }
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    (entry.promise as Promise<T>).then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(err);
      },
    );
  });
}

export type RunLiveQueryOptions = {
  reportId?: string;
  signal?: AbortSignal;
  force?: boolean;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  rateLimitRetryDelayMs?: (retryAfterSeconds?: number) => number;
};

export function runLiveQuery<R extends LiveQueryRequest>(
  request: R,
  opts: RunLiveQueryOptions = {},
): Promise<LiveReadyResponse<R>> {
  if (opts.signal?.aborted) return Promise.reject(createAbortError());

  const reportId = opts.reportId ?? resolveReportId(request.dataSourceId);
  const key = liveQueryCacheKey(reportId, request);
  const state = useLiveQueryStore.getState();
  const globalEpoch = state.globalEpoch;
  const sourceEpoch = state.sourceEpochs[request.dataSourceId] ?? 0;

  const bypass = Boolean(opts.force || request.bypassCache);
  if (!bypass) {
    const cached = state.entries.get(key);
    if (cached?.status === "ready") {
      // Promote in Map insertion order for LRU recency without forcing a subscriber re-render.
      state.entries.delete(key);
      state.entries.set(key, cached);
      return Promise.resolve(cached.response as LiveReadyResponse<R>);
    }
    const existing = inflight.get(key);
    if (existing && existing.globalEpoch === globalEpoch && existing.sourceEpoch === sourceEpoch && !existing.controller.signal.aborted) {
      return attachWaiter<LiveReadyResponse<R>>(existing, opts.signal);
    }
  }

  const controller = new AbortController();
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const loading: LiveQueryEntry = { status: "loading", dataSourceId: request.dataSourceId, startedAt };
  const transport = activeTransport();

  const isStillCurrent = () => {
    const cur = useLiveQueryStore.getState();
    return cur.globalEpoch === globalEpoch && (cur.sourceEpochs[request.dataSourceId] ?? 0) === sourceEpoch && cur.entries.get(key) === loading;
  };

  const promise = executeWithLimits(transport, reportId, request, controller.signal, opts).then(
    (response) => {
      const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt;
      if (isStillCurrent()) {
        useLiveQueryStore.setState((s) => ({
          entries: setEntryWithEvict(s.entries, key, {
            status: "ready",
            dataSourceId: request.dataSourceId,
            response,
            ms: elapsed,
          }),
        }));
      }
      return response;
    },
    (err: unknown) => {
      const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt;
      if (isStillCurrent()) {
        if (controller.signal.aborted || isAbortError(err)) {
          // Aborted before completing: clear the loading placeholder so the next mount starts fresh.
          useLiveQueryStore.setState((s) => {
            if (s.entries.get(key) !== loading) return s;
            const next = new Map(s.entries);
            next.delete(key);
            return { entries: next };
          });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          const code = err instanceof LiveQueryError ? err.code : undefined;
          if (code === "not_editor") useLiveBindings.getState().markNotEditor(request.dataSourceId);
          useLiveQueryStore.setState((s) => ({
            entries: setEntryWithEvict(s.entries, key, {
              status: "error",
              dataSourceId: request.dataSourceId,
              error: message,
              ...(code && { code }),
              ms: elapsed,
            }),
          }));
        }
      }
      throw err;
    },
  );

  const entry: InflightEntry = {
    key,
    dataSourceId: request.dataSourceId,
    globalEpoch,
    sourceEpoch,
    controller,
    waiters: 0,
    promise: promise as Promise<LiveReadyResponse<LiveQueryRequest>>,
  };
  inflight.set(key, entry);
  const cleanupInflight = () => {
    if (inflight.get(key) === entry) inflight.delete(key);
  };
  void promise.then(cleanupInflight, cleanupInflight);

  useLiveQueryStore.setState((s) => {
    const next = new Map(s.entries);
    next.delete(key);
    next.set(key, loading);
    return { entries: next };
  });
  return attachWaiter<LiveReadyResponse<R>>(entry, opts.signal);
}

export type LiveQueryOutcome<T> =
  | { status: "ready"; response: T }
  | { status: "error"; error: string; code?: LiveErrorCode };

export type RetryConsumption = { key: string | null; count: number };

/** Marks the retry consumed, so later invalidations or refetches on the same key do not force `bypassCache`. */
export function consumeOneShotRetry(
  consumed: RetryConsumption,
  key: string | null,
  retryCount: number,
): boolean {
  if (key === null || retryCount <= 0) return false;
  if (consumed.key === key && consumed.count === retryCount) return false;
  consumed.key = key;
  consumed.count = retryCount;
  return true;
}

function entryOutcome<R extends LiveQueryRequest>(entry: LiveQueryEntry | undefined): LiveQueryOutcome<LiveReadyResponse<R>> | undefined {
  if (!entry || entry.status === "loading") return undefined;
  if (entry.status === "ready") return { status: "ready", response: entry.response as LiveReadyResponse<R> };
  return { status: "error", error: entry.error, ...(entry.code && { code: entry.code }) };
}

// The session's report id changes without a React update, so read it afresh each render instead of letting React
// Compiler cache it.
function useQueryReportId(docReportId: string): string {
  "use no memo";
  return customReportIdResolver ? customReportIdResolver() : (reportSession.activeId() ?? docReportId);
}

/** True once no live query for the source has been loading for `quietMs`, so background work waits behind charts. */
export function useLiveSourceQuiet(dataSourceId: string | null, quietMs = 500): boolean {
  const busy = useLiveQueryStore((s) => {
    if (dataSourceId === null) return true;
    for (const entry of s.entries.values()) {
      if (entry.status === "loading" && entry.dataSourceId === dataSourceId) return true;
    }
    return false;
  });
  const [quietSource, setQuietSource] = useState<string | null>(null);
  useEffect(() => {
    if (busy) return;
    const timer = setTimeout(() => setQuietSource(dataSourceId), quietMs);
    return () => clearTimeout(timer);
  }, [busy, dataSourceId, quietMs]);
  return !busy && quietSource === dataSourceId;
}

export function useLiveQuery<R extends LiveQueryRequest>(
  request: R | null,
): { outcome: LiveQueryOutcome<LiveReadyResponse<R>> | undefined; loading: boolean; retry: () => void } {
  const docReportId = useDocumentStore((s) => s.report.id);
  const preview = useUiStore((s) => s.preview);
  const openReportId = useQueryReportId(docReportId);
  const reportId = request ? readThrough(preview, request.dataSourceId, openReportId) : openReportId;
  const key = request ? liveQueryCacheKey(reportId, request) : null;
  const dataSourceId = request?.dataSourceId ?? null;
  const entry = useLiveQueryStore((s) => (key === null ? undefined : s.entries.get(key)));
  const globalEpoch = useLiveQueryStore((s) => s.globalEpoch);
  const sourceEpoch = useLiveQueryStore((s) => (dataSourceId === null ? 0 : (s.sourceEpochs[dataSourceId] ?? 0)));

  const [retryState, setRetryState] = useState<RetryConsumption>({ key: null, count: 0 });
  const consumedRetry = useRef<RetryConsumption>({ key: null, count: 0 });
  const retry = () => {
    setRetryState((prev) => ({ key, count: prev.key === key ? prev.count + 1 : 1 }));
  };
  const retryCount = retryState.key === key ? retryState.count : 0;

  const getRequest = useEffectEvent(() => request);

  useEffect(() => {
    const req = getRequest();
    if (key === null || req === null) return;
    const ac = new AbortController();
    const force = consumeOneShotRetry(consumedRetry.current, key, retryCount);
    const payload = force ? { ...req, bypassCache: true } : req;
    void runLiveQuery(payload, { reportId, signal: ac.signal, force }).catch(() => {
      // Errors are published to `useLiveQueryStore` and read via `entry`.
    });
    return () => {
      ac.abort();
    };
  }, [key, reportId, globalEpoch, sourceEpoch, retryCount]);

  const outcome = key === null ? undefined : entryOutcome<R>(entry);

  return { outcome, loading: key !== null && outcome === undefined, retry };
}
