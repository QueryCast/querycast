import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLiveBindings } from "../app/liveBindings";
import { markSourcesReady } from "../app/boot";
import { useDocumentStore } from "../document/store";
import type { DataSource, DataWidget, Report } from "../document/types";
import { SHARE_TOKEN_HEADER } from "../persistence/httpRepositories";
import {
  decodeLiveBatch,
  encodeLiveBatch,
  liveQueryCacheKey,
  liveQuerySchemaSignature,
  MAX_LIVE_BATCH_EXPANDED_BYTES,
  projectFieldsForQuery,
  type LiveAnyStartResponse,
  type LiveBatchItemRequest,
  type LiveControlOptionsRequest,
  type LiveDistinctValuesRequest,
  type LiveOptionsSearchRequest,
  type LiveQueryRequest,
  type LiveRangeRequest,
  type LiveWidgetQueryRequest,
} from "../query/liveProtocol";
import { startSchemaSync } from "./actions";
import {
  clearLiveQueryCache,
  consumeOneShotRetry,
  createHttpLiveQueryTransport,
  invalidateLiveSource,
  LiveQueryError,
  MAX_CONCURRENT_LIVE_QUERIES_PER_SOURCE,
  rateLimitRetryDelayMs,
  runLiveQuery,
  setEntryWithEvict,
  setLiveQueryReportIdResolver,
  setLiveQueryTransport,
  useLiveQueryStore,
  type LiveQueryEntry,
  type LiveQueryTransport,
} from "./liveQuery";
import { withSource } from "./sourceRequest";
import { fieldCardinalities } from "./profile";
import { useDataStatus } from "./status";

const bqSource: DataSource = {
  id: "ds_bq",
  name: "Orders",
  kind: "bigquery",
  fileName: "my-proj.sales.orders",
  fields: [
    { id: "order_date", sourceName: "order_date", name: "Order date", type: "date", role: "dimension", nativeType: "DATE" },
    { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension", nativeType: "STRING" },
    { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", nativeType: "FLOAT64" },
  ],
  bigquery: { projectId: "my-proj", datasetId: "sales", tableId: "orders" },
};

const bqRevision = liveQuerySchemaSignature(bqSource);

const barWidget: DataWidget = {
  id: "w_bar",
  type: "bar",
  dataSourceId: "ds_bq",
  layout: { x: 0, y: 0, w: 12, h: 6 },
  query: {
    dimensions: [{ fieldId: "region" }],
    metrics: [{ fieldId: "revenue", agg: "sum" }],
    filters: [],
    sort: [],
  },
  style: {},
};

const widgetReq: LiveWidgetQueryRequest = {
  kind: "widget",
  dataSourceId: "ds_bq",
  sourceRevision: bqRevision,
  widgetId: barWidget.id,
  widget: barWidget,
  interaction: { filters: {}, drill: {} },
  today: "2026-03-15",
};

const rangeReq: LiveRangeRequest = {
  kind: "range",
  dataSourceId: "ds_bq",
  sourceRevision: bqRevision,
  dimension: { fieldId: "revenue" },
};

const controlOptionsReq: LiveControlOptionsRequest = {
  kind: "controlOptions",
  dataSourceId: "ds_bq",
  sourceRevision: bqRevision,
  widgetId: "ctl_region",
  widget: {
    id: "ctl_region",
    type: "dropdown",
    dataSourceId: "ds_bq",
    layout: { x: 0, y: 0, w: 4, h: 2 },
    query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
    style: {},
  },
  filters: {},
};

const optionsSearchReq: LiveOptionsSearchRequest = {
  kind: "optionsSearch",
  dataSourceId: "ds_bq",
  sourceRevision: bqRevision,
  dimension: { fieldId: "region" },
  search: "nor",
  limit: 500,
};

const distinctReq: LiveDistinctValuesRequest = {
  kind: "distinctValues",
  dataSourceId: "ds_bq",
  sourceRevision: bqRevision,
  dimension: { fieldId: "region" },
  limit: 500,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("liveQuery runner, cache, polling, cancellation, and HTTP transport", () => {
  beforeEach(() => {
    clearLiveQueryCache();
    setLiveQueryTransport(null);
    setLiveQueryReportIdResolver(() => "rep_test");
  });

  afterEach(() => {
    clearLiveQueryCache();
    setLiveQueryTransport(null);
    setLiveQueryReportIdResolver(null);
    vi.useRealTimers();
  });

  it("executes immediate 200 widget and single-query responses and caches them", async () => {
    const start = vi.fn<LiveQueryTransport["start"]>(async (_reportId, req) => {
      if (req.kind === "widget") {
        return { status: "ready", results: { main: { columns: ["d0", "m0"], rows: [["North", 42]] } }, cached: false };
      }
      return { status: "ready", result: { columns: ["min", "max"], rows: [[10, 500]] }, cached: true };
    });
    const poll = vi.fn<LiveQueryTransport["poll"]>();
    setLiveQueryTransport({ start, poll });

    const first = await runLiveQuery(widgetReq);
    expect(first.status).toBe("ready");
    expect(first.results.main?.rows).toEqual([["North", 42]]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(poll).not.toHaveBeenCalled();

    const reordered: LiveWidgetQueryRequest = {
      today: "2026-03-15",
      interaction: { drill: {}, filters: {} },
      widget: barWidget,
      widgetId: barWidget.id,
      sourceRevision: bqRevision,
      dataSourceId: "ds_bq",
      kind: "widget",
    };
    const second = await runLiveQuery(reordered);
    expect(second).toBe(first);
    expect(start).toHaveBeenCalledTimes(1);

    const rangeRes = await runLiveQuery(rangeReq);
    expect(rangeRes.result.rows).toEqual([[10, 500]]);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("retries a 'too many queries' refusal after the server's Retry-After, then gives up after three retries", async () => {
    let calls = 0;
    const start = vi.fn<LiveQueryTransport["start"]>(async () => {
      calls++;
      if (calls < 3) throw new LiveQueryError("Too many queries right now.", "rate_limited", 429, 7);
      return { status: "ready", result: { columns: ["min", "max"], rows: [[1, 2]] }, cached: false };
    });
    setLiveQueryTransport({ start, poll: vi.fn() });
    const waits: (number | undefined)[] = [];
    const delay = (retryAfter?: number) => (waits.push(retryAfter), 0);

    const res = await runLiveQuery(rangeReq, { rateLimitRetryDelayMs: delay });
    expect(res.result.rows).toEqual([[1, 2]]);
    expect(start).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([7, 7]);

    clearLiveQueryCache();
    const always = vi.fn<LiveQueryTransport["start"]>(async () => {
      throw new LiveQueryError("Too many queries right now.", "rate_limited", 429, 1);
    });
    setLiveQueryTransport({ start: always, poll: vi.fn() });
    await expect(runLiveQuery(rangeReq, { rateLimitRetryDelayMs: () => 0 })).rejects.toMatchObject({ code: "rate_limited" });
    expect(always).toHaveBeenCalledTimes(4);

    clearLiveQueryCache();
    const denied = vi.fn<LiveQueryTransport["start"]>(async () => {
      throw new LiveQueryError("No access", "no_access", 403);
    });
    setLiveQueryTransport({ start: denied, poll: vi.fn() });
    await expect(runLiveQuery(rangeReq, { rateLimitRetryDelayMs: () => 0 })).rejects.toMatchObject({ code: "no_access" });
    expect(denied).toHaveBeenCalledTimes(1);

    // A 429 during polling waits and retries the same job handle instead of starting a second query.
    clearLiveQueryCache();
    let pollCalls = 0;
    const pendingStart = vi.fn<LiveQueryTransport["start"]>(async () => ({ status: "pending", jobId: "job-429", pollAfterMs: 0 }));
    const retryingPoll = vi.fn<LiveQueryTransport["poll"]>(async () => {
      pollCalls++;
      if (pollCalls < 3) throw new LiveQueryError("Too many queries right now.", "rate_limited", 429, 3);
      return { status: "ready", result: { columns: ["min", "max"], rows: [[10, 20]] }, cached: false };
    });
    const cancel = vi.fn<NonNullable<LiveQueryTransport["cancel"]>>(async () => undefined);
    setLiveQueryTransport({ start: pendingStart, poll: retryingPoll, cancel });
    const pollWaits: (number | undefined)[] = [];
    const polled = await runLiveQuery(rangeReq, { pollIntervalMs: 0, rateLimitRetryDelayMs: (s) => (pollWaits.push(s), 0) });
    expect(polled.result.rows).toEqual([[10, 20]]);
    expect(pendingStart).toHaveBeenCalledTimes(1);
    expect(retryingPoll).toHaveBeenCalledTimes(3);
    expect(pollWaits).toEqual([3, 3]);
    expect(cancel).not.toHaveBeenCalled();

    // Exhausting poll 429 retries cancels the pending job and surfaces the error without re-starting.
    clearLiveQueryCache();
    const stuckStart = vi.fn<LiveQueryTransport["start"]>(async () => ({ status: "pending", jobId: "job-stuck", pollAfterMs: 0 }));
    const alwaysLimitedPoll = vi.fn<LiveQueryTransport["poll"]>(async () => {
      throw new LiveQueryError("Too many queries right now.", "rate_limited", 429, 1);
    });
    const cancelStuck = vi.fn<NonNullable<LiveQueryTransport["cancel"]>>(async () => undefined);
    setLiveQueryTransport({ start: stuckStart, poll: alwaysLimitedPoll, cancel: cancelStuck });
    await expect(runLiveQuery(rangeReq, { pollIntervalMs: 0, rateLimitRetryDelayMs: () => 0 })).rejects.toMatchObject({ code: "rate_limited" });
    expect(stuckStart).toHaveBeenCalledTimes(1);
    expect(alwaysLimitedPoll).toHaveBeenCalledTimes(4);
    expect(cancelStuck).toHaveBeenCalledWith("rep_test", "job-stuck");

    // If a backend 429 deleted the job before the retry poll (404 job_not_found), restart the query cleanly.
    clearLiveQueryCache();
    let restartStartCalls = 0;
    let restartPollCalls = 0;
    const restartStart = vi.fn<LiveQueryTransport["start"]>(async () => {
      restartStartCalls++;
      if (restartStartCalls === 1) return { status: "pending", jobId: "job-gone", pollAfterMs: 0 };
      return { status: "ready", result: { columns: ["min", "max"], rows: [[30, 40]] }, cached: false };
    });
    const restartPoll = vi.fn<LiveQueryTransport["poll"]>(async () => {
      restartPollCalls++;
      if (restartPollCalls === 1) throw new LiveQueryError("Too many queries right now.", "rate_limited", 429, 2);
      throw new LiveQueryError("Job not found", "job_not_found", 404);
    });
    const cancelGone = vi.fn<NonNullable<LiveQueryTransport["cancel"]>>(async () => undefined);
    setLiveQueryTransport({ start: restartStart, poll: restartPoll, cancel: cancelGone });
    const restarted = await runLiveQuery(rangeReq, { pollIntervalMs: 0, rateLimitRetryDelayMs: () => 0 });
    expect(restarted.result.rows).toEqual([[30, 40]]);
    expect(restartStart).toHaveBeenCalledTimes(2);
    expect(restartPoll).toHaveBeenCalledTimes(2);
    expect(cancelGone).not.toHaveBeenCalled();
  });

  it("marks the binding not_editor when the server refuses a query because its Google account can no longer edit", async () => {
    useLiveBindings.getState().reset({
      [rangeReq.dataSourceId]: { freshnessSeconds: 900, details: {}, revision: 1, lastSyncedAt: null, canRebind: false, owner: "ada@example.com" },
    });
    setLiveQueryTransport({
      start: vi.fn(async () => {
        throw new LiveQueryError("The Google account that connected this table can't edit this report any more.", "not_editor", 409);
      }),
      poll: vi.fn(),
    });
    await expect(runLiveQuery(rangeReq)).rejects.toMatchObject({ code: "not_editor" });
    expect(useLiveBindings.getState().bindings[rangeReq.dataSourceId]?.failure).toMatchObject({ kind: "broken", reason: "not_editor" });
    useLiveBindings.getState().reset();
  });

  it("waits Retry-After plus up to half again as jitter, capped at 30 s", () => {
    expect(rateLimitRetryDelayMs(4, () => 0)).toBe(4000);
    expect(rateLimitRetryDelayMs(4, () => 1)).toBe(6000);
    expect(rateLimitRetryDelayMs(undefined, () => 0)).toBe(2000);
    expect(rateLimitRetryDelayMs(3600, () => 0)).toBe(30_000);
  });

  it("runs at most a few live requests per source at once and queues the rest", async () => {
    const releases: (() => void)[] = [];
    const start = vi.fn<LiveQueryTransport["start"]>(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ status: "ready", result: { columns: ["n"], rows: [[1]] }, cached: false }));
        }),
    );
    setLiveQueryTransport({ start, poll: vi.fn() });
    const total = MAX_CONCURRENT_LIVE_QUERIES_PER_SOURCE + 2;
    const runs = Array.from({ length: total }, (_, i) => runLiveQuery({ ...optionsSearchReq, search: `s${i}` }));
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(MAX_CONCURRENT_LIVE_QUERIES_PER_SOURCE));
    // Another source isn't held up by this one's queue.
    const other = runLiveQuery({ ...optionsSearchReq, dataSourceId: "ds_other", search: "x" });
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(MAX_CONCURRENT_LIVE_QUERIES_PER_SOURCE + 1));

    releases.shift()!();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(MAX_CONCURRENT_LIVE_QUERIES_PER_SOURCE + 2));
    releases.shift()!();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(total + 1));
    while (releases.length > 0) releases.shift()!();
    await Promise.all([...runs, other]);
    expect(start).toHaveBeenCalledTimes(total + 1);
  });

  it("frees a source's slot once the server answers 202, so pending jobs don't hold up fast queries", async () => {
    let n = 0;
    const start = vi.fn<LiveQueryTransport["start"]>(async (_reportId, req) =>
      req.kind === "optionsSearch" && req.search.startsWith("slow")
        ? { status: "pending", jobId: `job_${n++}`, pollAfterMs: 0 }
        : { status: "ready", result: { columns: ["n"], rows: [[1]] }, cached: false },
    );
    let finish = false;
    const poll = vi.fn<LiveQueryTransport["poll"]>(async () =>
      finish ? { status: "ready", result: { columns: ["n"], rows: [[2]] } } : { status: "pending", pollAfterMs: 0 },
    );
    setLiveQueryTransport({ start, poll });
    const slow = Array.from({ length: MAX_CONCURRENT_LIVE_QUERIES_PER_SOURCE }, (_, i) =>
      runLiveQuery({ ...optionsSearchReq, search: `slow${i}` }, { pollIntervalMs: 5 }),
    );
    // Every slow job is pending on the server; a fast query on the same source still starts and answers.
    const fast = await runLiveQuery({ ...optionsSearchReq, search: "fast" });
    expect(fast.result.rows).toEqual([[1]]);
    finish = true;
    await Promise.all(slow);
  });

  it("handles 202 async job polling until ready", async () => {
    const start = vi.fn<LiveQueryTransport["start"]>(async () => ({
      status: "pending",
      jobId: "job_123",
      pollAfterMs: 0,
    }));
    let polls = 0;
    const poll = vi.fn<LiveQueryTransport["poll"]>(async (_reportId, jobId) => {
      expect(jobId).toBe("job_123");
      polls++;
      if (polls < 3) return { status: "pending", pollAfterMs: 0 };
      return {
        status: "ready",
        results: { main: { columns: ["d0", "m0"], rows: [["South", 99]] } },
      };
    });
    setLiveQueryTransport({ start, poll });

    const res = await runLiveQuery(widgetReq, { pollIntervalMs: 0 });
    expect(res.results.main?.rows).toEqual([["South", 99]]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it("propagates typed job poll errors and cancels on maxPollAttempts timeout", async () => {
    const start = vi.fn<LiveQueryTransport["start"]>(async () => ({
      status: "pending",
      jobId: "job_err",
      pollAfterMs: 0,
    }));
    const poll = vi.fn<LiveQueryTransport["poll"]>(async () => ({
      status: "error",
      error: "Query exceeded 10 GB maximumBytesBilled.",
      code: "bytes_limit",
    }));
    setLiveQueryTransport({ start, poll });

    await expect(runLiveQuery(widgetReq, { pollIntervalMs: 0 })).rejects.toMatchObject({
      name: "LiveQueryError",
      message: "Query exceeded 10 GB maximumBytesBilled.",
      code: "bytes_limit",
    });

    // Timeout when poll stays pending forever also cancels the server job best-effort.
    clearLiveQueryCache();
    const cancel = vi.fn(async () => {});
    setLiveQueryTransport({
      start: async () => ({ status: "pending", jobId: "job_slow", pollAfterMs: 0 }),
      poll: async () => ({ status: "pending", pollAfterMs: 0 }),
      cancel,
    });
    await expect(runLiveQuery(widgetReq, { pollIntervalMs: 0, maxPollAttempts: 2 })).rejects.toMatchObject({
      code: "timeout",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith("rep_test", "job_slow");
  });

  it("deduplicates concurrent in-flight requests and keeps running if one waiter aborts", async () => {
    let resolveStart!: (value: LiveAnyStartResponse) => void;
    const start = vi.fn<LiveQueryTransport["start"]>(
      () => new Promise<LiveAnyStartResponse>((resolve) => { resolveStart = resolve; }),
    );
    setLiveQueryTransport({ start, poll: vi.fn() });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = runLiveQuery(widgetReq, { signal: ac1.signal });
    const p2 = runLiveQuery({ ...widgetReq }, { signal: ac2.signal });
    expect(start).toHaveBeenCalledTimes(1);

    // Aborting the first caller rejects p1 without aborting the shared transport call.
    ac1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await Promise.resolve();
    const transportSignal = start.mock.calls[0]![2];
    expect(transportSignal?.aborted).toBe(false);

    resolveStart({ status: "ready", results: { main: { columns: ["d0", "m0"], rows: [["West", 7]] } } });
    const res = await p2;
    expect(res.results.main?.rows).toEqual([["West", 7]]);
  });

  it("cancels server-side pending 202 job best-effort on abort and does not cache abort as an error", async () => {
    let observedSignal: AbortSignal | undefined;
    const cancel = vi.fn(async () => {
      throw new Error("network hiccup during cancel should be ignored");
    });
    setLiveQueryTransport({
      start: async (_reportId, _req, signal) => {
        observedSignal = signal;
        return { status: "pending", jobId: "job_cancel", pollAfterMs: 5_000 };
      },
      poll: vi.fn(),
      cancel,
    });

    const ac = new AbortController();
    const pending = runLiveQuery(widgetReq, { signal: ac.signal });
    // Yield so start() resolves and polling timer starts.
    await Promise.resolve();
    await Promise.resolve();

    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    // Flush microtask that aborts the underlying controller when waiters drop to 0.
    await Promise.resolve();
    expect(observedSignal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith("rep_test", "job_cancel");

    // Loading placeholder is cleared (never stored as an error).
    const key = liveQueryCacheKey("rep_test", widgetReq);
    expect(useLiveQueryStore.getState().entries.get(key)).toBeUndefined();
  });

  it("supports bypassCache, per-source invalidation, and full cache clear", async () => {
    let seq = 0;
    const start = vi.fn<LiveQueryTransport["start"]>(async (_reportId, req) => {
      seq++;
      return { status: "ready", result: { columns: ["v"], rows: [[`${req.dataSourceId}:${seq}`]] } };
    });
    setLiveQueryTransport({ start, poll: vi.fn() });

    const reqA: LiveRangeRequest = { kind: "range", dataSourceId: "ds_a", sourceRevision: "r1", dimension: { fieldId: "x" } };
    const reqB: LiveRangeRequest = { kind: "range", dataSourceId: "ds_b", sourceRevision: "r1", dimension: { fieldId: "x" } };

    expect((await runLiveQuery(reqA)).result.rows).toEqual([["ds_a:1"]]);
    expect((await runLiveQuery(reqB)).result.rows).toEqual([["ds_b:2"]]);

    expect((await runLiveQuery({ ...reqA, bypassCache: true })).result.rows).toEqual([["ds_a:3"]]);
    expect((await runLiveQuery(reqA)).result.rows).toEqual([["ds_a:3"]]);
    expect(start).toHaveBeenCalledTimes(3);

    invalidateLiveSource("ds_a");
    expect((await runLiveQuery(reqB)).result.rows).toEqual([["ds_b:2"]]);
    expect(start).toHaveBeenCalledTimes(3);
    expect((await runLiveQuery(reqA)).result.rows).toEqual([["ds_a:4"]]);
    expect(start).toHaveBeenCalledTimes(4);

    clearLiveQueryCache();
    expect((await runLiveQuery(reqB)).result.rows).toEqual([["ds_b:5"]]);
    expect(start).toHaveBeenCalledTimes(5);
  });

  it("enforces one-shot retry so subsequent invalidations do not keep forcing bypassCache", () => {
    const consumed = { key: null as string | null, count: 0 };
    // Normal initial run (retryCount 0) never forces bypassCache.
    expect(consumeOneShotRetry(consumed, "k1", 0)).toBe(false);
    // First explicit retry click forces bypassCache once.
    expect(consumeOneShotRetry(consumed, "k1", 1)).toBe(true);
    // Subsequent invalidation/refetch with the same retryCount does NOT force bypassCache.
    expect(consumeOneShotRetry(consumed, "k1", 1)).toBe(false);
    // A second explicit retry click forces bypassCache again once.
    expect(consumeOneShotRetry(consumed, "k1", 2)).toBe(true);
    expect(consumeOneShotRetry(consumed, "k1", 2)).toBe(false);
    expect(consumeOneShotRetry(consumed, "k2", 0)).toBe(false);
    expect(consumeOneShotRetry(consumed, "k2", 1)).toBe(true);
  });

  it("tracks LRU order directly via Map insertion order and never evicts loading entries", async () => {
    const readyEntry = (n: number): LiveQueryEntry => ({
      status: "ready",
      dataSourceId: "ds_bq",
      response: { status: "ready", result: { columns: ["v"], rows: [[n]] } },
      ms: 1,
    });
    const loadingEntry: LiveQueryEntry = { status: "loading", dataSourceId: "ds_bq", startedAt: 0 };

    let map = new Map<string, LiveQueryEntry>();
    map = setEntryWithEvict(map, "k1", readyEntry(1), 3);
    map = setEntryWithEvict(map, "k2", loadingEntry, 3);
    map = setEntryWithEvict(map, "k3", readyEntry(3), 3);
    // Re-inserting k1 promotes it to most-recently-used.
    map = setEntryWithEvict(map, "k1", readyEntry(10), 3);
    // Inserting k4 exceeds maxEntries=3; k2 is loading (spared), so k3 (oldest completed) is evicted.
    map = setEntryWithEvict(map, "k4", readyEntry(4), 3);
    expect([...map.keys()]).toEqual(["k2", "k1", "k4"]);
  });

  it("HTTP transport sends ONLY structured specs (never SQL), supports DELETE cancel, share headers, and 401 handling", async () => {
    const calls: { url: string; method: string; headers: Headers; body?: string }[] = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (url.endsWith("/live/query")) {
        const parsed = JSON.parse(init?.body as string) as LiveQueryRequest;
        if (parsed.kind === "widget") {
          return jsonResponse({ status: "pending", jobId: "bq_job_9", pollAfterMs: 0 }, 202);
        }
        return jsonResponse({ status: "ready", result: { columns: ["value", "count"], rows: [["North", 12]] } }, 200);
      }
      if (url.endsWith("/live/jobs/bq_job_9")) {
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        return jsonResponse({ status: "ready", results: { main: { columns: ["d0", "m0"], rows: [["North", 100]] } } }, 200);
      }
      return jsonResponse({ error: "Not found" }, 404);
    });

    const transport = createHttpLiveQueryTransport({ baseUrl: "https://example.test", fetch: mockFetch });
    setLiveQueryTransport(transport);

    for (const req of [widgetReq, controlOptionsReq, optionsSearchReq, rangeReq, distinctReq] as LiveQueryRequest[]) {
      await runLiveQuery(req, { pollIntervalMs: 0 });
    }

    const postCalls = calls.filter((c) => c.method === "POST");
    expect(postCalls).toHaveLength(5);
    for (const post of postCalls) {
      expect(post.url).toBe("https://example.test/api/reports/rep_test/live/query");
      expect(post.headers.get("x-requested-with")).toBe("QueryCast");
      expect(post.headers.get("content-type")).toBe("application/json");
      const payload = JSON.parse(post.body!) as Record<string, unknown>;
      expect(payload).not.toHaveProperty("sql");
      expect(payload.sourceRevision).toBe(bqRevision);
      expect(post.body!).not.toMatch(/\bSELECT\b|\bFROM\b|\bGROUP BY\b/i);
    }
    const pollCall = calls.find((c) => c.method === "GET");
    expect(pollCall?.url).toBe("https://example.test/api/reports/rep_test/live/jobs/bq_job_9");

    await transport.cancel!("rep_test", "bq_job_9");
    const deleteCall = calls.find((c) => c.method === "DELETE");
    expect(deleteCall?.url).toBe("https://example.test/api/reports/rep_test/live/jobs/bq_job_9");
    expect(deleteCall?.headers.get("x-requested-with")).toBe("QueryCast");

    calls.length = 0;
    clearLiveQueryCache();
    setLiveQueryTransport(
      createHttpLiveQueryTransport({
        fetch: mockFetch,
        shareToken: () => "share-tok-abc",
      }),
    );
    await runLiveQuery(rangeReq);
    expect(calls[0]!.headers.get(SHARE_TOKEN_HEADER)).toBe("share-tok-abc");

    clearLiveQueryCache();
    setLiveQueryTransport(createHttpLiveQueryTransport({ fetch: async () => jsonResponse({ error: "Session expired" }, 401) }));
    await expect(runLiveQuery(rangeReq)).rejects.toEqual(
      expect.objectContaining({
        name: "LiveQueryError",
        message: "Session expired",
        code: "auth_required",
        status: 401,
      }),
    );

    clearLiveQueryCache();
    setLiveQueryTransport(
      createHttpLiveQueryTransport({
        fetch: async () =>
          new Response(JSON.stringify({ error: "Rate limit exceeded", code: "rate_limited" }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "12" },
          }),
      }),
    );
    await expect(runLiveQuery(rangeReq, { rateLimitRetryDelayMs: () => 0 })).rejects.toEqual(
      expect.objectContaining({
        name: "LiveQueryError",
        message: "Rate limit exceeded",
        code: "rate_limited",
        status: 429,
        retryAfterSeconds: 12,
      }),
    );
    expect(new LiveQueryError("x", "invalid_spec", 400)).toBeInstanceOf(Error);
  });

  it("microtask-batches concurrent requests through startBatch, streams out-of-order results, and isolates single-item aborts", async () => {
    const startCalls: string[] = [];
    const batches: { ids: string[]; aborted: boolean }[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const transport: LiveQueryTransport = {
      async start(_rid, req) {
        startCalls.push(req.kind);
        return { status: "ready", result: { columns: ["v"], rows: [[1]] } };
      },
      async startBatch(_rid, items, onItem, signal) {
        const record = { ids: items.map((i) => i.id), aborted: false };
        batches.push(record);
        signal?.addEventListener("abort", () => {
          record.aborted = true;
        });
        // Stream second item before first item.
        onItem({ id: items[1]!.id, status: 200, body: { status: "ready", result: { columns: ["v"], rows: [["second"]] } } });
        await gate;
        onItem({ id: items[0]!.id, status: 200, body: { status: "ready", result: { columns: ["v"], rows: [["first"]] } } });
      },
      async poll() {
        return { status: "pending" };
      },
    };
    setLiveQueryTransport(transport);

    const ac1 = new AbortController();
    const p1 = runLiveQuery({ ...optionsSearchReq, search: "alpha" }, { signal: ac1.signal });
    const p2 = runLiveQuery({ ...optionsSearchReq, search: "beta" });

    // Single-item abort after batch starts must not abort its sibling in the same batch.
    const r2 = await p2;
    expect(r2.result.rows).toEqual([["second"]]);
    ac1.abort();
    releaseFirst();
    await expect(p1).rejects.toThrow("aborted");
    expect(batches).toHaveLength(1);
    expect(batches[0]!.ids).toHaveLength(2);
    expect(startCalls).toHaveLength(0);

    // A solitary request falls back directly to `start` without batch overhead.
    const solo = await runLiveQuery({ ...optionsSearchReq, search: "solo" });
    expect(solo.result.rows).toEqual([[1]]);
    expect(startCalls).toEqual(["optionsSearch"]);
  });

  it("cancels a server-side 202 job when a batched widget aborted before its pending line streamed", async () => {
    const cancelled: string[] = [];
    let releasePending!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePending = resolve;
    });
    const transport: LiveQueryTransport = {
      async start() {
        return { status: "ready", result: { columns: ["v"], rows: [[1]] } };
      },
      async startBatch(_rid, items, onItem) {
        onItem({ id: items[1]!.id, status: 200, body: { status: "ready", result: { columns: ["v"], rows: [["ok"]] } } });
        await gate;
        onItem({ id: items[0]!.id, status: 202, body: { status: "pending", jobId: "orphan_job_42", pollAfterMs: 0 } });
      },
      async poll() {
        return { status: "pending" };
      },
      async cancel(_rid, jobId) {
        cancelled.push(jobId);
      },
    };
    setLiveQueryTransport(transport);

    const ac = new AbortController();
    const p1 = runLiveQuery({ ...optionsSearchReq, search: "aborted-slow" }, { signal: ac.signal });
    const p2 = runLiveQuery({ ...optionsSearchReq, search: "fast-sibling" });

    expect((await p2).result.rows).toEqual([["ok"]]);
    ac.abort();
    await expect(p1).rejects.toThrow("aborted");
    releasePending();
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelled).toEqual(["orphan_job_42"]);
  });

  it("retries individually after a batch-level 429 rate-limit refusal instead of regrouping into the same batch", async () => {
    let batchCalls = 0;
    const singleSearches: string[] = [];
    const transport: LiveQueryTransport = {
      async start(_rid, req) {
        if (req.kind === "optionsSearch") singleSearches.push(req.search);
        return { status: "ready", result: { columns: ["v"], rows: [[req.kind === "optionsSearch" ? req.search : "ok"]] } };
      },
      async startBatch() {
        batchCalls += 1;
        throw new LiveQueryError("Too many queries", "rate_limited", 429, 1);
      },
      async poll() {
        return { status: "pending" };
      },
    };
    setLiveQueryTransport(transport);

    const [r1, r2] = await Promise.all([
      runLiveQuery({ ...optionsSearchReq, search: "one" }, { rateLimitRetryDelayMs: () => 0 }),
      runLiveQuery({ ...optionsSearchReq, search: "two" }, { rateLimitRetryDelayMs: () => 0 }),
    ]);
    expect(batchCalls).toBe(1);
    expect(singleSearches.sort()).toEqual(["one", "two"]);
    expect(r1.result.rows).toEqual([["one"]]);
    expect(r2.result.rows).toEqual([["two"]]);
  });

  it("sends each field once per /live/batch, even when charts differ in calculated fields, and round-trips losslessly", async () => {
    const baseFields = projectFieldsForQuery(bqSource.fields);
    const calcA = projectFieldsForQuery([
      { id: "calc_a", sourceName: "", name: "Calc A", type: "number", role: "metric", formula: "[revenue] * 2" },
    ])[0]!;
    const calcB = projectFieldsForQuery([
      { id: "calc_b", sourceName: "", name: "Calc B", type: "number", role: "metric", formula: "[revenue] * 3" },
    ])[0]!;
    const otherFields = projectFieldsForQuery([
      { id: "other_col", sourceName: "other_col", name: "Other", type: "text", role: "dimension" },
    ]);
    const calendar = { fiscalYearStartMonth: 1, weekStart: "monday" as const, timeZone: "UTC" };
    const sharedFilters = {
      ctl_region: {
        dataSourceId: "ds_bq",
        sourceWidgetId: "ctl_region",
        clause: { kind: "in" as const, dimension: { fieldId: "region" }, values: ["APAC", "EMEA"] },
      },
    };
    const items: LiveBatchItemRequest[] = [
      {
        id: "b1",
        request: {
          ...widgetReq,
          widgetId: "w1",
          calendar,
          fields: [calcA, ...baseFields],
          interaction: { filters: sharedFilters, drill: {} },
        },
      },
      {
        id: "b2",
        request: {
          ...widgetReq,
          widgetId: "w2",
          sourceRevision: liveQuerySchemaSignature({ ...bqSource, fields: [...bqSource.fields, calcB] }),
          calendar,
          fields: [...baseFields, calcB],
          interaction: { filters: sharedFilters, drill: {} },
        },
      },
      {
        id: "b3",
        request: {
          ...controlOptionsReq,
          calendar,
          filters: sharedFilters,
          fields: baseFields,
        },
      },
      {
        id: "b4",
        request: {
          ...rangeReq,
          dataSourceId: "ds_other",
          sourceRevision: "other-rev",
          calendar,
          fields: otherFields,
        },
      },
    ];

    let sentBody = "";
    const transport = createHttpLiveQueryTransport({
      baseUrl: "https://example.test",
      fetch: async (_url, init) => {
        sentBody = String(init?.body ?? "");
        return new Response(
          `${items.map((it) => JSON.stringify({ id: it.id, status: 200, body: { status: "ready", results: {} } })).join("\n")}\n`,
          { status: 200, headers: { "content-type": "application/x-ndjson" } },
        );
      },
    });
    await transport.startBatch!("rep_test", items, () => {});

    const wire = JSON.parse(sentBody) as ReturnType<typeof encodeLiveBatch>;
    expect(wire.sharedFields).toEqual([calcA, ...baseFields, calcB, ...otherFields]);
    expect(sentBody.length).toBeLessThan(JSON.stringify({ requests: items }).length);
    const decoded = decodeLiveBatch(wire);
    expect(decoded).toEqual({ ok: true, items });

    // Older browser tabs send their fields inline.
    expect(decodeLiveBatch({ requests: items })).toEqual({ ok: true, items });

    const request = { kind: "range", dataSourceId: "ds_bq" };
    for (const fieldRefs of [[99], [-1], [0.5], ["0"], "0"]) {
      expect(decodeLiveBatch({ sharedFields: baseFields, requests: [{ id: "a", request, fieldRefs }] })).toEqual({ ok: false, error: "Invalid batch fields." });
    }
    const huge = { ...baseFields[0]!, name: "x".repeat(Math.ceil(MAX_LIVE_BATCH_EXPANDED_BYTES / 3)) };
    const amplified = { sharedFields: [huge], requests: ["a", "b", "c", "d"].map((id) => ({ id, request, fieldRefs: [0] })) };
    expect(decodeLiveBatch(amplified)).toEqual({ ok: false, error: "The batch is too large." });
  });
});

describe("live-source scan guards", () => {
  afterEach(() => {
    clearLiveQueryCache();
    setLiveQueryTransport(null);
    setLiveQueryReportIdResolver(null);
  });

  it("skips field cardinality profiling for BigQuery live sources without asking the server", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await fieldCardinalities(bqSource)).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("marks live sources ready at boot, and a file source without data as needing its file", () => {
    const status = useDataStatus.getState();
    status.setSource("ds_bq", { state: "none" });
    status.setSource("ds_csv", { state: "none" });
    const report: Pick<Report, "dataSources"> = {
      dataSources: [
        bqSource,
        { id: "ds_csv", name: "Local", kind: "csv", fileName: "local.csv", fields: [] },
      ],
    };
    markSourcesReady(report);
    expect(useDataStatus.getState().sources.ds_bq?.state).toBe("ready");
    expect(useDataStatus.getState().sources.ds_csv?.state).toBe("needs-file");
  });

  it("does NOT invalidate live cache on cosmetic field edits, but DOES invalidate on formula or parameter edits", async () => {
    startSchemaSync();
    const doc = useDocumentStore.getState();
    const baseReport = doc.report;
    doc.loadReport({
      ...baseReport,
      id: "rep_live_sync",
      dataSources: [bqSource],
    });
    markSourcesReady(useDocumentStore.getState().report);

    let calls = 0;
    setLiveQueryReportIdResolver(() => "rep_live_sync");
    setLiveQueryTransport({
      start: async () => {
        calls++;
        return { status: "ready", result: { columns: ["min", "max"], rows: [[1, calls]] } };
      },
      poll: vi.fn(),
    });
    expect((await runLiveQuery(rangeReq)).result.rows).toEqual([[1, 1]]);
    expect(calls).toBe(1);

    const epochBeforeCosmetic = useLiveQueryStore.getState().sourceEpochs[bqSource.id] ?? 0;
    // Renaming a field, changing number format, or editing description must NOT invalidate the live cache!
    useDocumentStore.getState().updateField(bqSource.id, "revenue", {
      name: "Gross Revenue",
      numberFormat: "currency",
      currency: "EUR",
      description: "Total invoiced revenue",
    });
    expect(useLiveQueryStore.getState().sourceEpochs[bqSource.id] ?? 0).toBe(epochBeforeCosmetic);
    expect((await runLiveQuery(rangeReq)).result.rows).toEqual([[1, 1]]);
    expect(calls).toBe(1);

    // Editing a calculated field's formula DOES invalidate the live cache.
    useDocumentStore.getState().updateField(bqSource.id, "revenue", { defaultAgg: "avg" });
    expect(useLiveQueryStore.getState().sourceEpochs[bqSource.id]).toBe(epochBeforeCosmetic + 1);
    expect((await runLiveQuery(rangeReq)).result.rows).toEqual([[1, 2]]);
    expect(calls).toBe(2);

    // Adding a parameter DOES invalidate the live cache.
    const epochBeforeParam = useLiveQueryStore.getState().sourceEpochs[bqSource.id] ?? 0;
    useDocumentStore.getState().addParameter(bqSource.id, {
      id: "p_rate",
      name: "Rate",
      type: "number",
      defaultValue: 1.5,
    });
    expect(useLiveQueryStore.getState().sourceEpochs[bqSource.id]).toBe(epochBeforeParam + 1);
    expect((await runLiveQuery(rangeReq)).result.rows).toEqual([[1, 3]]);
    expect(calls).toBe(3);

    useDocumentStore.getState().loadReport(baseReport);
  });

  it("prunes unused raw columns for live sources (keeping transitive formula deps and default date) while keeping local schemas intact", () => {
    const extraCols = Array.from({ length: 60 }, (_, i) => ({
      id: `unused_${i}`,
      sourceName: `unused_${i}`,
      name: `Unused ${i}`,
      type: "text" as const,
      role: "dimension" as const,
    }));
    const fields = [
      ...bqSource.fields,
      { id: "cost", sourceName: "cost", name: "Cost", type: "number" as const, role: "metric" as const },
      { id: "margin", sourceName: "", name: "Margin", type: "number" as const, role: "metric" as const, formula: "[revenue] - [cost]" },
      { id: "m0", sourceName: "m0", name: "Named like a result", type: "number" as const, role: "metric" as const },
      ...extraCols,
    ];
    const wideLive: DataSource = { ...bqSource, fields };
    const wideLocal: DataSource = { id: "ds_csv", name: "Orders", kind: "csv", fileName: "orders.csv", fields };
    const viewing = { shareViewOnly: false, versionPreview: null, parameters: {} };
    const query = {
      kind: "widget" as const,
      widgetId: "w_margin",
      widget: {
        ...barWidget,
        query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "margin", agg: "sum" }], filters: [], sort: [] },
      },
      interaction: { filters: {}, drill: {} },
    };

    const liveReq = withSource(wideLive, viewing, query);
    expect(liveReq.fields?.map((f) => f.id)).toEqual(["cost", "m0", "margin", "order_date", "region", "revenue"]);

    const localReq = withSource(wideLocal, viewing, query);
    expect(localReq.fields).toHaveLength(fields.length);
  });
});
