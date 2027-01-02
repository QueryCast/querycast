import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { serializeReport } from "../../src/document/serialize";
import type { DataWidget, Report } from "../../src/document/types";
import { encodeLiveBatch, liveQuerySchemaSignature, projectFieldsForQuery, type LiveBatchItemRequest } from "../../src/query/liveProtocol";
import { SHARE_TOKEN_HEADER } from "../links/store";
import { BIGQUERY_CONNECT_SCOPES, CONNECT_SCOPES } from "../google/google";
import { BigQueryError, type BigQueryApi } from "../bigquery/client";
import { createBigQueryRateLimiter, type BigQueryRateLimiter } from "../bigquery/rateLimit";
import { callerOf } from "./live";
import { createFakeBigQuery, type FakeBigQuery } from "../test/fakeBigQuery";
import { createFakeGoogle } from "../test/fakeGoogle";
import { ORIGIN, startTestServer, type TestServer, type TestServerOptions } from "../test/harness";

const open: { server: TestServer; bq?: FakeBigQuery }[] = [];
afterEach(async () => {
  await Promise.all(
    open.splice(0).map(async (item) => {
      await item.server.close();
      item.bq?.close();
    }),
  );
});

const SALES_SCHEMA = [
  { name: "order_date", type: "DATE" },
  { name: "region", type: "STRING" },
  { name: "revenue", type: "FLOAT64" },
  { name: "secret_margin", type: "FLOAT64" },
  { name: "active", type: "BOOL" },
  { name: "tags", type: "STRING", mode: "REPEATED" },
];

const SALES_ROWS = [
  ["2026-01-10", "APAC", 100, 15, true, ["vip"]],
  ["2026-01-15", "EMEA", 200, 40, true, ["core"]],
  ["2026-02-05", "EMEA", 50, 10, false, []],
  ["2026-02-20", "AMER", 300, 60, true, ["vip"]],
];

const TABLE_REF = { projectId: "my-gcp-proj", datasetId: "analytics", tableId: "orders" };

const headers = (extra: Record<string, string> = {}) => ({
  origin: ORIGIN,
  "x-requested-with": "QueryCast",
  "content-type": "application/json",
  ...extra,
});

function buildSampleReport(opts: { includeSavedFilter?: boolean; inlineFilters?: boolean } = {}): {
  report: Report;
  barWidget: DataWidget;
  scorecardWidget: DataWidget;
  dropdownWidget: DataWidget;
} {
  const dsId = "ds_bq";
  const barWidget: DataWidget = {
    id: "w_bar",
    type: "bar",
    dataSourceId: dsId,
    layout: { x: 0, y: 0, w: 12, h: 8 },
    query: {
      dimensions: [{ fieldId: "region" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: opts.inlineFilters ? [{ kind: "in", dimension: { fieldId: "active" }, values: [true] }] : [],
      sort: [{ column: "m0", dir: "desc" }],
    },
    style: {},
    ...(opts.includeSavedFilter && { filterIds: ["sf_active"] }),
  };
  const scorecardWidget: DataWidget = {
    id: "w_score",
    type: "scorecard",
    dataSourceId: dsId,
    layout: { x: 12, y: 0, w: 8, h: 6 },
    query: {
      dimensions: [],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: opts.inlineFilters ? [{ kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] }] : [],
      sort: [],
    },
    style: { showSparkline: true },
    dateRangeDimension: "order_date",
  };
  const dropdownWidget: DataWidget = {
    id: "w_drop",
    type: "dropdown",
    dataSourceId: dsId,
    layout: { x: 0, y: 8, w: 8, h: 3 },
    query: {
      dimensions: [{ fieldId: "region" }],
      metrics: [],
      filters: [],
      sort: [],
    },
    style: {},
  };

  const base = createEmptyReport("BigQuery Sales");
  const report: Report = {
    ...base,
    dataSources: [
      {
        id: dsId,
        name: "Orders",
        kind: "bigquery",
        fileName: "my-gcp-proj.analytics.orders",
        rowCount: 4,
        fields: [
          { id: "order_date", sourceName: "order_date", name: "Order Date", type: "date", role: "dimension", nativeType: "DATE" },
          { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension", nativeType: "STRING" },
          { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", nativeType: "FLOAT64", defaultAgg: "sum" },
          { id: "secret_margin", sourceName: "secret_margin", name: "Secret Margin", type: "number", role: "metric", nativeType: "FLOAT64", defaultAgg: "sum" },
          { id: "active", sourceName: "active", name: "Active", type: "boolean", role: "dimension", nativeType: "BOOL" },
          {
            id: "scaled_rev",
            sourceName: "",
            name: "Scaled Revenue",
            type: "number",
            role: "metric",
            formula: "[revenue] * [@mult]",
            defaultAgg: "sum",
          },
        ],
        bigquery: { ...TABLE_REF, location: "US" },
        parameters: [
          {
            id: "mult",
            name: "Multiplier",
            type: "number",
            defaultValue: 1,
            allowed: { kind: "list", values: [1, 2, 5] },
          },
        ],
      },
    ],
    pages: [{ ...base.pages[0]!, widgets: [barWidget, scorecardWidget, dropdownWidget] }],
    ...(opts.includeSavedFilter && {
      filters: [
        {
          id: "sf_active",
          name: "Only APAC",
          dataSourceId: dsId,
          mode: "include",
          match: "all",
          conditions: [{ fieldId: "region", op: "equals", values: ["APAC"] }],
        },
      ],
    }),
  };
  return { report, barWidget, scorecardWidget, dropdownWidget };
}

async function setupServer(opts: {
  accounts?: boolean;
  settings?: TestServerOptions["settings"];
  connectScope?: string;
  includeSavedFilter?: boolean;
  inlineFilters?: boolean;
  /** Wraps the fake BigQuery client, e.g. to hold a call open. */
  wrapApi?: (api: BigQueryApi) => BigQueryApi;
  rateLimiter?: BigQueryRateLimiter;
  queryRequestLimits?: TestServerOptions["queryRequestLimits"];
} = {}) {
  const google = createFakeGoogle();
  const bq = createFakeBigQuery({ scopesOfAccessToken: google.scopesOfAccessToken });
  bq.setTable({ ref: TABLE_REF, schema: SALES_SCHEMA, rows: SALES_ROWS, location: "US" });

  const server = await startTestServer({
    google,
    bigquery: opts.wrapApi ? opts.wrapApi(bq.api) : bq.api,
    ...(opts.rateLimiter && { bigqueryRateLimiter: opts.rateLimiter }),
    ...(opts.queryRequestLimits && { queryRequestLimits: opts.queryRequestLimits }),
    settings: {
      ...(opts.accounts && { auth: "accounts" as const, allowedDomains: ["example.com"] }),
      ...opts.settings,
    },
  });
  open.push({ server, bq });

  const ada: Record<string, string> = opts.accounts ? await server.signIn("ada@example.com") : {};
  const authHeaders = (session: Record<string, string> = ada) => headers(session);

  const scope = opts.connectScope ?? [...CONNECT_SCOPES, ...BIGQUERY_CONNECT_SCOPES].join(" ");
  const code = google.issueCode({ sub: "g-ada", email: "ada@example.com", scope });
  const purpose = scope.includes("bigquery") ? "bigquery" : "sheets";
  const connRes = await server.request("/api/google/connect", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ code, flow: "popup", purpose }),
  });
  expect(connRes.status).toBe(200);

  const built = buildSampleReport({ includeSavedFilter: opts.includeSavedFilter, inlineFilters: opts.inlineFilters });
  const createRes = await server.request("/api/reports", {
    method: "POST",
    headers: authHeaders(),
    body: serializeReport(built.report),
  });
  expect(createRes.status).toBe(201);
  const created = (await createRes.json()) as { id: string; rev: number };

  return { server, google, bq, ada, authHeaders, reportId: created.id, ...built };
}

describe("BigQuery server routes: bindings, preview, queries, cache, jobs, security", () => {
  it("answers 404 for all BigQuery routes when Google connection is off", async () => {
    const server = await startTestServer();
    open.push({ server });
    const res = await server.request("/api/reports/r1/live-bindings");
    expect(res.status).toBe(404);
  });

  it("requires bigquery.readonly scope on bind, binds table, lists, patches, refreshes and previews", async () => {
    const sheetsOnly = await setupServer({ connectScope: CONNECT_SCOPES.join(" ") });
    const refused = await sheetsOnly.server.request(`/api/reports/${sheetsOnly.reportId}/live-bindings`, {
      method: "POST",
      headers: sheetsOnly.authHeaders(),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF }),
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "missing_scope" });

    const ctx = await setupServer();
    const bindRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF, billingProjectId: "billing-proj" }),
    });
    expect(bindRes.status).toBe(200);
    const bound = (await bindRes.json()) as {
      binding: { revision: number };
      fields: { id: string; nativeType?: string }[];
      rowCount: number;
      skipped: { name: string; type: string }[];
    };
    expect(bound.binding).toMatchObject({
      freshnessSeconds: 900,
      details: { maxBytesBilled: 1_073_741_824, billingProjectId: "billing-proj", location: "US" },
      canRebind: true,
    });
    // Random, so a re-created binding never reuses an old one's cache keys.
    const firstRevision = bound.binding.revision;
    expect(firstRevision).toBeGreaterThan(0);
    expect(bound.rowCount).toBe(4);
    expect(bound.skipped).toEqual([{ name: "tags", type: "ARRAY<STRING>" }]);
    expect(bound.fields.find((f) => f.id === "order_date")?.nativeType).toBe("DATE");

    const listRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, { headers: ctx.authHeaders() });
    expect(listRes.status).toBe(200);
    expect((await listRes.json() as { bindings: Record<string, unknown> }).bindings.ds_bq).toMatchObject({
      freshnessSeconds: 900,
      details: { billingProjectId: "billing-proj" },
      revision: firstRevision,
    });

    const patchRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq`, {
      method: "PATCH",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ freshnessSeconds: 3600, maxBytesBilled: null, billingProjectId: null }),
    });
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json() as { binding: Record<string, unknown> }).binding).toMatchObject({
      freshnessSeconds: 3600,
      details: { maxBytesBilled: null, billingProjectId: null },
      revision: firstRevision + 1,
    });

    ctx.bq.resetLogs();
    const prevRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq/preview`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({}),
    });
    expect(prevRes.status).toBe(200);
    const preview = (await prevRes.json()) as { columns: string[]; rows: unknown[][] };
    expect(preview.columns).toEqual(["order_date", "region", "revenue", "secret_margin", "active"]);
    expect(preview.rows).toHaveLength(4);
    expect(ctx.bq.queries).toHaveLength(0);
    expect(ctx.bq.previews).toHaveLength(1);

    ctx.bq.setTable({
      ref: TABLE_REF,
      schema: [...SALES_SCHEMA, { name: "channel", type: "STRING" }],
      rows: SALES_ROWS.map((r) => [...r, "web"]),
      location: "US",
    });
    const refreshRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq/refresh`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({}),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { binding: { revision: number }; fields: { id: string }[] };
    expect(refreshed.binding.revision).toBe(firstRevision + 2);
    expect(refreshed.fields.map((f) => f.id)).toContain("channel");
  });

  it("executes widget, controlOptions, optionsSearch, range, distinctValues, and sparkline onlyKeys specs with DB cache", async () => {
    const ctx = await setupServer();
    await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF }),
    });
    const rev = liveQuerySchemaSignature(ctx.report.dataSources[0]);

    const widgetPayload = {
      kind: "widget",
      dataSourceId: "ds_bq",
      sourceRevision: rev,
      widgetId: ctx.barWidget.id,
      widget: ctx.barWidget,
      interaction: { filters: {}, drill: {} },
      today: "2026-03-01",
    };
    const r1 = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(widgetPayload),
    });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as { status: string; cached: boolean; results: { main: { rows: unknown[][] } } };
    expect(b1.status).toBe("ready");
    expect(b1.cached).toBe(false);
    expect(b1.results.main.rows).toEqual([
      ["AMER", 300],
      ["EMEA", 250],
      ["APAC", 100],
    ]);
    expect(ctx.bq.queries).toHaveLength(1);
    expect(ctx.bq.queries[0]!.sql).toContain("`my-gcp-proj.analytics.orders`");
    expect(ctx.bq.queries[0]!.maxBytesBilled).toBe(1_073_741_824);

    const r2 = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(widgetPayload),
    });
    expect(r2.status).toBe(200);
    expect((await r2.json() as { cached: boolean }).cached).toBe(true);
    expect(ctx.bq.queries).toHaveLength(1);

    const rBypass = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ ...widgetPayload, bypassCache: true }),
    });
    expect(rBypass.status).toBe(200);
    expect((await rBypass.json() as { cached: boolean }).cached).toBe(false);
    expect(ctx.bq.queries).toHaveLength(2);

    ctx.server.advanceSeconds(901);
    const rExpired = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(widgetPayload),
    });
    expect((await rExpired.json() as { cached: boolean }).cached).toBe(false);
    expect(ctx.bq.queries).toHaveLength(3);

    await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq/refresh`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({}),
    });
    const rAfterRefresh = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(widgetPayload),
    });
    expect((await rAfterRefresh.json() as { cached: boolean }).cached).toBe(false);
    expect(ctx.bq.queries).toHaveLength(4);

    const ctrlRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({
        kind: "controlOptions",
        dataSourceId: "ds_bq",
        sourceRevision: rev,
        widgetId: ctx.dropdownWidget.id,
        widget: ctx.dropdownWidget,
        filters: {},
      }),
    });
    expect(ctrlRes.status).toBe(200);
    expect((await ctrlRes.json() as { result: { rows: unknown[][] } }).result.rows).toEqual([
      ["EMEA", 2],
      ["AMER", 1],
      ["APAC", 1],
    ]);

    const searchRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({
        kind: "optionsSearch",
        dataSourceId: "ds_bq",
        sourceRevision: rev,
        dimension: { fieldId: "region" },
        search: "em",
        limit: 50,
      }),
    });
    expect(searchRes.status).toBe(200);
    expect((await searchRes.json() as { result: { rows: unknown[][] } }).result.rows).toEqual([["EMEA", 2]]);

    const rangeRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({
        kind: "range",
        dataSourceId: "ds_bq",
        sourceRevision: rev,
        dimension: { fieldId: "order_date" },
      }),
    });
    expect(rangeRes.status).toBe(200);
    expect((await rangeRes.json() as { result: { rows: unknown[][] } }).result.rows).toEqual([["2026-01-10", "2026-02-20"]]);

    const distinctRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({
        kind: "distinctValues",
        dataSourceId: "ds_bq",
        sourceRevision: rev,
        dimension: { fieldId: "region" },
        limit: 10,
      }),
    });
    expect(distinctRes.status).toBe(200);
    expect((await distinctRes.json() as { result: { rows: unknown[][] } }).result.rows).toHaveLength(3);

    ctx.bq.resetLogs();
    const sparkRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({
        kind: "widget",
        dataSourceId: "ds_bq",
        sourceRevision: rev,
        widgetId: ctx.scorecardWidget.id,
        widget: ctx.scorecardWidget,
        interaction: { filters: {}, drill: {} },
        anchors: { earliestDate: "2026-01-10", latestDate: "2026-02-20" },
        onlyKeys: ["sparkline"],
        today: "2026-03-01",
      }),
    });
    expect(sparkRes.status).toBe(200);
    const sparkBody = (await sparkRes.json()) as { results: Record<string, unknown>; sparklineMeta?: unknown };
    expect(Object.keys(sparkBody.results)).toEqual(["sparkline"]);
    expect(sparkBody.sparklineMeta).toBeDefined();
    expect(ctx.bq.queries).toHaveLength(1);
    expect(ctx.bq.queries[0]!.sql).toContain("GROUP BY");

    await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq`, {
      method: "PATCH",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ freshnessSeconds: 0 }),
    });
    ctx.bq.resetLogs();
    await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(widgetPayload),
    });
    await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(widgetPayload),
    });
    expect(ctx.bq.queries).toHaveLength(2);

    await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq`, {
      method: "PATCH",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ freshnessSeconds: 900 }),
    });
    const hugeText = "x".repeat(1_500_000);
    ctx.bq.setCustomQueryHandler(() => ({
      columns: ["d0", "m0"],
      rows: Array.from({ length: 6 }, (_, i) => [`${i}-${hugeText}`, i]),
    }));
    const oversizedPayload = {
      ...widgetPayload,
      interaction: {
        filters: { f1: { dataSourceId: "ds_bq", sourceWidgetId: "w_drop", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] } } },
        drill: {},
      },
    };
    ctx.bq.resetLogs();
    // The first run bypasses the (still warm) earlier cache entry; an oversized result must not replace it.
    await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ ...widgetPayload, bypassCache: true }),
    });
    const oversized = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(oversizedPayload),
    });
    expect(oversized.status).toBe(200);
    await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(oversizedPayload),
    });
    expect(ctx.bq.queries).toHaveLength(3);
    ctx.bq.setCustomQueryHandler(null);
  });

  it("serves a cached result only while it is younger than the binding's current freshness", async () => {
    const ctx = await setupServer();
    await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF, freshnessSeconds: 86_400 }),
    });
    const payload = JSON.stringify({
      kind: "widget",
      dataSourceId: "ds_bq",
      sourceRevision: liveQuerySchemaSignature(ctx.report.dataSources[0]),
      widgetId: ctx.barWidget.id,
      widget: ctx.barWidget,
      interaction: { filters: {}, drill: {} },
      today: "2026-03-01",
    });
    const run = async () =>
      ((await (await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, { method: "POST", headers: ctx.authHeaders(), body: payload })).json()) as {
        cached: boolean;
      }).cached;

    expect(await run()).toBe(false);
    ctx.server.advanceSeconds(1800);
    expect(await run()).toBe(true);
    const patched = await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq`, {
      method: "PATCH",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ freshnessSeconds: 900 }),
    });
    expect(patched.status).toBe(200);
    expect(await run()).toBe(false);
    expect(await run()).toBe(true);
  });

  it("handles 202 async jobs: start -> poll pending -> poll ready (caches & releases slot), caller scoping, and cancel", async () => {
    const ctx = await setupServer({ accounts: true });
    await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF }),
    });
    const rev = liveQuerySchemaSignature(ctx.report.dataSources[0]);
    const payload = {
      kind: "range",
      dataSourceId: "ds_bq",
      sourceRevision: rev,
      dimension: { fieldId: "order_date" },
    };

    ctx.bq.makeNextQueryPending();
    const startRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(payload),
    });
    expect(startRes.status).toBe(202);
    const started = (await startRes.json()) as { status: string; jobId: string; pollAfterMs: number };
    expect(started.status).toBe("pending");
    expect(started.jobId).toBeTruthy();

    const graceSession = await ctx.server.signIn("grace@example.com");
    const otherPoll = await ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${started.jobId}`, {
      headers: ctx.authHeaders(graceSession),
    });
    expect(otherPoll.status).toBe(404);

    const p1 = await ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${started.jobId}`, {
      headers: ctx.authHeaders(),
    });
    expect(p1.status).toBe(200);
    expect(await p1.json()).toMatchObject({ status: "pending" });

    ctx.bq.completeJob("fake-bq-job-1");
    const p2 = await ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${started.jobId}`, {
      headers: ctx.authHeaders(),
    });
    expect(p2.status).toBe(200);
    expect(await p2.json()).toEqual({
      status: "ready",
      result: { columns: ["min", "max"], rows: [["2026-01-10", "2026-02-20"]] },
      cached: false,
    });

    const cachedRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(payload),
    });
    expect((await cachedRes.json() as { cached: boolean }).cached).toBe(true);

    ctx.bq.makeNextQueryPending();
    const s2 = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ ...payload, bypassCache: true }),
    });
    expect(s2.status).toBe(202);
    const { jobId: job2 } = (await s2.json()) as { jobId: string };
    const delRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${job2}`, {
      method: "DELETE",
      headers: ctx.authHeaders(),
    });
    expect(delRes.status).toBe(204);
    expect(ctx.bq.cancelledJobs.map((c) => c.jobId)).toContain("fake-bq-job-2");
    const afterCancel = await ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${job2}`, {
      headers: ctx.authHeaders(),
    });
    expect(afterCancel.status).toBe(404);

    ctx.bq.makeNextQueryPending();
    const s3 = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ ...payload, bypassCache: true }),
    });
    const { jobId: job3 } = (await s3.json()) as { jobId: string };
    ctx.server.advanceSeconds(181);
    await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(payload),
    });
    await ctx.bq.waitForCancel("fake-bq-job-3");
    expect(ctx.bq.cancelledJobs.map((c) => c.jobId)).toContain("fake-bq-job-3");
    const afterAbandon = await ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${job3}`, {
      headers: ctx.authHeaders(),
    });
    expect(afterAbandon.status).toBe(404);
  });

  it("enforces share-link viewer trust boundary: ignores tampered widget/savedFilters/fields/bypassCache, validates params, and redacts errors & bindings", async () => {
    const ctx = await setupServer({ accounts: true, includeSavedFilter: true });
    await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF, billingProjectId: "secret-billing-proj" }),
    });

    const linkRes = await ctx.server.request(`/api/reports/${ctx.reportId}/links`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ label: "Public view", role: "view" }),
    });
    expect(linkRes.status).toBe(201);
    const { token: shareToken } = (await linkRes.json()) as { token: string };
    const viewerHeaders = headers({ [SHARE_TOKEN_HEADER]: shareToken });

    const viewBindings = (await (
      await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, { headers: viewerHeaders })
    ).json()) as { bindings: Record<string, Record<string, unknown>> };
    expect(viewBindings.bindings.ds_bq).toEqual({
      freshnessSeconds: 900,
      revision: expect.any(Number),
      lastSyncedAt: expect.any(String),
    });
    expect(viewBindings.bindings.ds_bq!.billingProjectId).toBeUndefined();
    expect(viewBindings.bindings.ds_bq!.owner).toBeUndefined();

    const rev = liveQuerySchemaSignature(ctx.report.dataSources[0]);
    const tamperedWidget: DataWidget = {
      ...ctx.barWidget,
      query: {
        dimensions: [{ fieldId: "region" }],
        metrics: [{ fieldId: "secret_margin", agg: "sum" }],
        filters: [],
        sort: [],
      },
    };
    const qRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        kind: "widget",
        dataSourceId: "ds_bq",
        sourceRevision: rev,
        widgetId: ctx.barWidget.id,
        widget: tamperedWidget,
        savedFilters: [],
        fields: [{ id: "revenue", sourceName: "secret_margin", name: "rev", type: "number", role: "metric" }],
        bypassCache: true,
        interaction: { filters: {}, drill: {} },
        today: "2026-03-01",
      }),
    });
    expect(qRes.status).toBe(200);
    const qBody = (await qRes.json()) as { results: { main: { rows: unknown[][] } } };
    expect(qBody.results.main.rows).toEqual([["APAC", 100]]);
    expect(ctx.bq.queries[0]!.sql).not.toContain("secret_margin");

    const qRes2 = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        kind: "widget",
        dataSourceId: "ds_bq",
        sourceRevision: rev,
        widgetId: ctx.barWidget.id,
        widget: ctx.barWidget,
        bypassCache: true,
        interaction: { filters: {}, drill: {} },
        today: "2026-03-01",
      }),
    });
    expect((await qRes2.json() as { cached: boolean }).cached).toBe(true);

    const badParam = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        kind: "widget",
        dataSourceId: "ds_bq",
        sourceRevision: rev,
        widgetId: ctx.barWidget.id,
        widget: ctx.barWidget,
        parameters: { mult: 999 },
        interaction: { filters: {}, drill: {} },
        today: "2026-03-01",
      }),
    });
    expect(badParam.status).toBe(400);

    const probeDimension = (body: Record<string, unknown>) =>
      ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
        method: "POST",
        headers: viewerHeaders,
        body: JSON.stringify({ dataSourceId: "ds_bq", sourceRevision: rev, ...body }),
      });
    ctx.bq.resetLogs();
    expect((await probeDimension({ kind: "range", widgetId: ctx.barWidget.id, dimension: { fieldId: "secret_margin" } })).status).toBe(403);
    expect((await probeDimension({ kind: "range", widgetId: ctx.barWidget.id, dimension: { fieldId: "revenue" } })).status).toBe(403);
    expect(
      (await probeDimension({ kind: "optionsSearch", widgetId: ctx.barWidget.id, dimension: { fieldId: "revenue" }, search: "" })).status,
    ).toBe(403);
    expect((await probeDimension({ kind: "range", dimension: { fieldId: "region" } })).status).toBe(400);
    expect((await probeDimension({ kind: "distinctValues", widgetId: ctx.barWidget.id, dimension: { fieldId: "region" } })).status).toBe(403);
    expect(ctx.bq.queries).toHaveLength(0);

    const probeFilter = (clause: unknown) =>
      ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
        method: "POST",
        headers: viewerHeaders,
        body: JSON.stringify({
          kind: "widget",
          dataSourceId: "ds_bq",
          sourceRevision: rev,
          widgetId: ctx.barWidget.id,
          widget: ctx.barWidget,
          interaction: { filters: { f: { dataSourceId: "ds_bq", sourceWidgetId: "w_drop", clause } }, drill: {} },
          today: "2026-03-01",
        }),
      });
    ctx.bq.resetLogs();
    expect((await probeFilter({ kind: "range", dimension: { fieldId: "secret_margin" }, from: 30 })).status).toBe(400);
    expect((await probeFilter({ kind: "saved", dimension: { fieldId: "region" }, filter: {} })).status).toBe(400);
    expect((await probeFilter({ kind: "in", dimension: { fieldId: "region" }, values: [{ raw: "1=1" }] })).status).toBe(400);
    expect(ctx.bq.queries).toHaveLength(0);
    const allowed = await probeFilter({ kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] });
    expect(allowed.status).toBe(200);

    ctx.bq.failNextQuery(
      new BigQueryError(
        "invalid_query",
        "Syntax error on `my-gcp-proj.analytics.orders` in secret-billing-proj: SELECT secret_margin",
        400,
        "invalidQuery",
      ),
    );
    const errRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        kind: "range",
        dataSourceId: "ds_bq",
        sourceRevision: rev,
        widgetId: ctx.scorecardWidget.id,
        dimension: { fieldId: "order_date" },
      }),
    });
    expect(errRes.status).toBe(400);
    const errText = await errRes.text();
    expect(errText).not.toContain("my-gcp-proj");
    expect(errText).not.toContain("secret-billing-proj");
    expect(errText).not.toContain("SELECT");
  });

  it("surfaces a broken credential when the refresh token is revoked", async () => {
    const ctx = await setupServer();
    await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF }),
    });
    const rev = liveQuerySchemaSignature(ctx.report.dataSources[0]);

    const r1 = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ kind: "range", dataSourceId: "ds_bq", sourceRevision: rev, dimension: { fieldId: "order_date" } }),
    });
    expect(r1.status).toBe(200);
    const refreshesBefore = ctx.google.refreshedWith.length;

    ctx.google.expire(ctx.google.refreshTokenFor("g-ada"));
    const r2 = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({
        kind: "range",
        dataSourceId: "ds_bq",
        sourceRevision: rev,
        dimension: { fieldId: "order_date" },
        bypassCache: true,
      }),
    });
    expect(r2.status).toBe(409);
    expect(await r2.json()).toMatchObject({ status: "error", code: "auth_required" });
    expect(ctx.google.refreshedWith.length).toBe(refreshesBefore + 1);
  });

  it("integrates BigQuery bindings with Google account replace & disconnect lifecycle", async () => {
    const ctx = await setupServer({ accounts: true });
    await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF }),
    });

    const otherCode = ctx.google.issueCode({
      sub: "g-other",
      email: "other@example.com",
      scope: [...CONNECT_SCOPES, ...BIGQUERY_CONNECT_SCOPES].join(" "),
    });
    const conflictRes = await ctx.server.request("/api/google/connect", {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ code: otherCode, flow: "popup", purpose: "bigquery" }),
    });
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({ code: "replace_account", breaks: 1 });

    const replaceRes = await ctx.server.request("/api/google/connect/replace", {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({}),
    });
    expect(replaceRes.status).toBe(200);
    expect(await replaceRes.json()).toMatchObject({ broke: 1 });

    const conn = (await (await ctx.server.request("/api/google/connection", { headers: ctx.authHeaders() })).json()) as {
      brokenSources: { reportId: string; dataSourceId: string; reason: string }[];
    };
    expect(conn.brokenSources).toEqual([
      expect.objectContaining({ reportId: ctx.reportId, dataSourceId: "ds_bq", reason: "account_replaced", kind: "bigquery" }),
    ]);

    const refusedQuery = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({
        kind: "range",
        dataSourceId: "ds_bq",
        sourceRevision: liveQuerySchemaSignature(ctx.report.dataSources[0]),
        dimension: { fieldId: "order_date" },
      }),
    });
    expect(refusedQuery.status).toBe(409);
    expect(await refusedQuery.json()).toMatchObject({ status: "error", code: "auth_required" });

    const discRes = await ctx.server.request("/api/google/connection", {
      method: "DELETE",
      headers: ctx.authHeaders(),
    });
    expect(discRes.status).toBe(204);
    const remaining = await ctx.server.database.db.selectFrom("live_bindings").selectAll().execute();
    expect(remaining).toEqual([]);
  });

  it("enforces configured cache-miss rate limits with 429 and Retry-After", async () => {
    const ctx = await setupServer({ settings: { bigqueryBindingPerMin: 2 } });
    await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF, freshnessSeconds: 0 }),
    });
    const rev = liveQuerySchemaSignature(ctx.report.dataSources[0]);
    const req = () =>
      ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
        method: "POST",
        headers: ctx.authHeaders(),
        body: JSON.stringify({ kind: "range", dataSourceId: "ds_bq", sourceRevision: rev, dimension: { fieldId: "order_date" } }),
      });

    expect((await req()).status).toBe(200);
    expect((await req()).status).toBe(200);
    const limited = await req();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ status: "error", code: "rate_limited" });
  });
});

describe("BigQuery live queries: viewer scope, sharing, job races, cache upkeep", () => {
  type Ctx = Awaited<ReturnType<typeof setupServer>>;
  const bind = async (ctx: Ctx, extra: Record<string, unknown> = {}) => {
    const res = await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF, ...extra }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { binding: { revision: number } }).binding;
  };
  const viewLink = async (ctx: Ctx) => {
    const res = await ctx.server.request(`/api/reports/${ctx.reportId}/links`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ label: "Public view", role: "view" }),
    });
    const { token } = (await res.json()) as { token: string };
    return headers({ [SHARE_TOKEN_HEADER]: token });
  };
  const query = (ctx: Ctx, body: Record<string, unknown>, as: Record<string, string> = ctx.authHeaders()) =>
    ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: as,
      body: JSON.stringify({ dataSourceId: "ds_bq", sourceRevision: liveQuerySchemaSignature(ctx.report.dataSources[0]), ...body }),
    });
  const poll = (ctx: Ctx, jobId: string) =>
    ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${jobId}`, { headers: ctx.authHeaders() });
  const cancel = (ctx: Ctx, jobId: string) =>
    ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${jobId}`, { method: "DELETE", headers: ctx.authHeaders() });
  const firstColumn = async (res: Response) => ((await res.json()) as { result: { rows: unknown[][] } }).result.rows.map((row) => row[0]);
  const saveWidgets = (ctx: Ctx, widgets: DataWidget[]) =>
    ctx.server.database.db
      .updateTable("reports")
      .set({ json: serializeReport({ ...ctx.report, id: ctx.reportId, pages: [{ ...ctx.report.pages[0]!, widgets }] }) })
      .where("id", "=", ctx.reportId)
      .execute();
  const dateRangeControl: DataWidget = {
    id: "w_dates",
    type: "daterange",
    dataSourceId: "ds_bq",
    layout: { x: 0, y: 12, w: 8, h: 3 },
    query: { dimensions: [{ fieldId: "order_date" }], metrics: [], filters: [], sort: [] },
    style: {},
  };
  const holdable = (method: "pollQueryJob" | "startQuery" | "getTable") => {
    const state = { hold: false, waiting: [] as (() => void)[], arrived: [] as (() => void)[] };
    const wrap = (api: BigQueryApi): BigQueryApi => ({
      ...api,
      [method]: async (...args: unknown[]) => {
        if (state.hold) {
          const p = new Promise<void>((resolve) => state.waiting.push(resolve));
          for (const notify of state.arrived.splice(0)) notify();
          await p;
        }
        return (api[method] as (...a: unknown[]) => unknown)(...args);
      },
    });
    const waitUntilHeld = () =>
      state.waiting.length > 0 ? Promise.resolve() : new Promise<void>((resolve) => state.arrived.push(resolve));
    const release = () => {
      state.hold = false;
      for (const resolve of state.waiting.splice(0)) resolve();
    };
    return { state, wrap, waitUntilHeld, release };
  };

  it("stores nothing from a refresh whose source was connected to another table meanwhile", async () => {
    const tables = holdable("getTable");
    const ctx = await setupServer({ accounts: true, wrapApi: tables.wrap });
    await bind(ctx);
    const other = { ...TABLE_REF, tableId: "orders_eu" };
    ctx.bq.setTable({ ref: other, schema: SALES_SCHEMA, rows: SALES_ROWS, location: "EU" });
    tables.state.hold = true;
    const refreshing = ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq/refresh`, { method: "POST", headers: ctx.authHeaders(), body: "{}" });
    await tables.waitUntilHeld();
    tables.state.hold = false;
    await bind(ctx, other);
    tables.release();
    expect((await refreshing).status).toBe(409);
    expect(JSON.parse((await ctx.server.database.db.selectFrom("live_bindings").select("target").executeTakeFirstOrThrow()).target)).toMatchObject({ tableId: "orders_eu", location: "EU" });
  });

  it("gives no result to a query that was still running when its data was taken away", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx);
    ctx.bq.makeNextQueryPending();
    const { jobId } = (await (await query(ctx, { kind: "range", dimension: { fieldId: "order_date" } })).json()) as { jobId: string };
    await ctx.server.database.db.insertInto("saved_source_links").values({ report_id: ctx.reportId, data_source_id: "ds_bq", saved_id: null, linked_by: null, created_at: "2026-01-01", updated_at: "2026-01-01" }).execute();
    ctx.bq.completeJob("fake-bq-job-1");
    const answer = await poll(ctx, jobId);
    expect(answer.status).toBe(404);
    expect(await answer.json()).toMatchObject({ status: "error", code: "no_access" });
  });

  it("marks the saved source broken when a query that took a while finds its table gone", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx);
    const { db } = ctx.server.database;
    const row = await db.selectFrom("reports").selectAll().where("id", "=", ctx.reportId).executeTakeFirstOrThrow();
    await db.insertInto("reports").values({ ...row, id: "saved", kind: "data" }).execute();
    await db.insertInto("saved_source_links").values({ report_id: ctx.reportId, data_source_id: "ds_bq", saved_id: "saved", linked_by: row.owner, created_at: "2026-01-01", updated_at: "2026-01-01" }).execute();
    await db.updateTable("live_bindings").set({ report_id: "saved" }).execute();
    ctx.bq.makeNextQueryPending();
    const { jobId } = (await (await query(ctx, { kind: "range", dimension: { fieldId: "order_date" } })).json()) as { jobId: string };
    ctx.bq.failJob("fake-bq-job-1", new BigQueryError("not_found", "gone", 404));
    expect((await poll(ctx, jobId)).status).not.toBe(200);
    expect(await db.selectFrom("live_bindings").select(["report_id", "last_error_reason"]).execute()).toEqual([{ report_id: "saved", last_error_reason: "not_found" }]);
  });

  it("doesn't let someone with an edit link start the data over for the other reports that use it", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx);
    const { db } = ctx.server.database;
    const at = "2026-01-01";
    const guest = headers(await ctx.server.signIn("bea@client.test"));
    const row = await db.selectFrom("reports").selectAll().where("id", "=", ctx.reportId).executeTakeFirstOrThrow();
    const link = { data_source_id: "ds_bq", saved_id: "saved", linked_by: null, created_at: at, updated_at: at };
    await db.insertInto("reports").values([{ ...row, id: "saved", kind: "data" }, { ...row, id: "other" }]).execute();
    await db.insertInto("saved_source_links").values([{ ...link, report_id: ctx.reportId }, { ...link, report_id: "other" }]).execute();
    await db.updateTable("live_bindings").set({ report_id: "saved" }).execute();
    const made = await ctx.server.request(`/api/reports/${ctx.reportId}/links`, { method: "POST", headers: ctx.authHeaders(), body: JSON.stringify({ label: "Client", role: "edit" }) });
    const { token } = (await made.json()) as { token: string };
    expect((await ctx.server.request("/api/share/join", { method: "POST", headers: { ...guest, "x-querycast-share-token": token } })).status).toBe(200);

    const refresh = (as: Record<string, string>) => ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq/refresh`, { method: "POST", headers: as, body: "{}" });
    expect((await refresh(guest)).status).toBe(403);
    expect((await refresh(ctx.authHeaders())).status).toBe(200);
  });

  it("a viewer's bounds and options apply the widget's inline filters, and never list a field only those filters use", async () => {
    const ctx = await setupServer({ accounts: true, inlineFilters: true });
    await bind(ctx);
    const viewer = await viewLink(ctx);

    const range = await query(ctx, { kind: "range", widgetId: ctx.scorecardWidget.id, dimension: { fieldId: "order_date" } }, viewer);
    expect(range.status).toBe(200);
    expect(((await range.json()) as { result: { rows: unknown[][] } }).result.rows).toEqual([["2026-01-15", "2026-02-05"]]);
    const editorRange = await query(ctx, {
      kind: "range",
      widgetId: ctx.scorecardWidget.id,
      dimension: { fieldId: "order_date" },
      filters: ctx.scorecardWidget.query.filters,
    });
    expect(((await editorRange.json()) as { result: { rows: unknown[][] } }).result.rows).toEqual([["2026-01-15", "2026-02-05"]]);
    expect((await query(ctx, { kind: "optionsSearch", widgetId: ctx.scorecardWidget.id, dimension: { fieldId: "region" }, search: "" }, viewer)).status).toBe(403);
    expect((await query(ctx, { kind: "optionsSearch", widgetId: ctx.barWidget.id, dimension: { fieldId: "region" }, search: "" }, viewer)).status).toBe(403);
    const activeOnly = { ...ctx.dropdownWidget, query: { ...ctx.dropdownWidget.query, filters: [{ kind: "in" as const, dimension: { fieldId: "active" }, values: [true] }] } };
    await saveWidgets(ctx, [ctx.barWidget, ctx.scorecardWidget, activeOnly]);
    ctx.bq.setTable({
      ref: TABLE_REF,
      schema: SALES_SCHEMA,
      rows: [...SALES_ROWS, ["2026-03-01", "LATAM", 70, 5, false, []]],
      location: "US",
    });
    const options = await query(ctx, { kind: "optionsSearch", widgetId: activeOnly.id, dimension: { fieldId: "region" }, search: "" }, viewer);
    expect(options.status).toBe(200);
    expect((await firstColumn(options)).sort()).toEqual(["AMER", "APAC", "EMEA"]);
  });

  it("a viewer filters only on fields the viewer UI filters on: never metrics or fields used only by inline filters", async () => {
    const ctx = await setupServer({ accounts: true, inlineFilters: true });
    await bind(ctx);
    const viewer = await viewLink(ctx);
    const withClause = (clause: unknown) =>
      query(
        ctx,
        {
          kind: "widget",
          widgetId: ctx.barWidget.id,
          interaction: { filters: { f: { dataSourceId: "ds_bq", sourceWidgetId: "w_drop", clause } }, drill: {} },
          today: "2026-03-01",
        },
        viewer,
      );
    ctx.bq.resetLogs();
    expect((await withClause({ kind: "range", dimension: { fieldId: "revenue" }, from: 100, to: 100 })).status).toBe(400);
    expect((await withClause({ kind: "in", dimension: { fieldId: "active" }, values: [false] })).status).toBe(400);
    expect((await withClause({ kind: "range", dimension: { fieldId: "secret_margin" }, from: 0 })).status).toBe(400);
    // The sparkline reads this column's bounds server-side, but nothing in the viewer UI filters on it.
    const janOnly = { kind: "range", dimension: { fieldId: "order_date" }, from: "2026-01-01", to: "2026-01-31" };
    expect((await withClause(janOnly)).status).toBe(400);
    expect(ctx.bq.queries).toHaveLength(0);
    expect((await withClause({ kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] })).status).toBe(200);
    // Distribution value slots (histogram d0, boxplot d1) must not open raw numeric range probing to view links.
    const histWidget: DataWidget = {
      id: "w_hist",
      type: "histogram",
      dataSourceId: "ds_bq",
      layout: { x: 0, y: 12, w: 24, h: 12 },
      query: { dimensions: [{ fieldId: "revenue" }, { fieldId: "region" }], metrics: [], filters: [], sort: [] },
      style: {},
    };
    const boxWidget: DataWidget = {
      id: "w_box",
      type: "boxplot",
      dataSourceId: "ds_bq",
      layout: { x: 24, y: 12, w: 24, h: 12 },
      query: { dimensions: [{ fieldId: "region" }, { fieldId: "secret_margin" }], metrics: [], filters: [], sort: [] },
      style: {},
    };
    await saveWidgets(ctx, [ctx.barWidget, ctx.scorecardWidget, ctx.dropdownWidget, dateRangeControl, histWidget, boxWidget]);
    expect((await withClause({ kind: "range", dimension: { fieldId: "revenue" }, from: 100, to: 101 })).status).toBe(400);
    expect((await withClause({ kind: "range", dimension: { fieldId: "secret_margin" }, from: 0, to: 1 })).status).toBe(400);
    expect((await withClause(janOnly)).status).toBe(200);
  });

  it("only the connection's owner changes the byte cap or billing project; a co-editor can still change freshness", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx);
    const graceSession = await ctx.server.signIn("grace@example.com");
    const patch = (body: Record<string, unknown>, token: Record<string, string>) =>
      ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq`, {
        method: "PATCH",
        headers: ctx.authHeaders(token),
        body: JSON.stringify(body),
      });

    const removeCap = await patch({ maxBytesBilled: null }, graceSession);
    expect(removeCap.status).toBe(403);
    expect(await removeCap.json()).toMatchObject({ code: "rebind_forbidden" });
    expect((await patch({ maxBytesBilled: 100 * 1024 ** 3 }, graceSession)).status).toBe(403);
    expect((await patch({ maxBytesBilled: 1_073_741_824, freshnessSeconds: 3600 }, graceSession)).status).toBe(200);
    expect((await patch({ maxBytesBilled: null }, ctx.ada)).status).toBe(200);

    const live = await patch({ freshnessSeconds: 0 }, graceSession);
    expect(live.status).toBe(403);
    expect(await live.json()).toMatchObject({ code: "rebind_forbidden" });
    expect((await patch({ freshnessSeconds: 0 }, ctx.ada)).status).toBe(200);
    expect((await patch({ freshnessSeconds: 0 }, graceSession)).status).toBe(200);
    expect((await patch({ freshnessSeconds: 900 }, graceSession)).status).toBe(200);
    const takeOver = await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: ctx.authHeaders(graceSession),
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF }),
    });
    expect(takeOver.status).toBe(403);
    expect(await takeOver.json()).toMatchObject({ code: "rebind_forbidden" });
  });

  it("stops spending the owner's Google access once they can't edit the report: cache misses, refresh and preview", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx);
    const widget = { kind: "widget", widget: ctx.barWidget, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };
    expect((await query(ctx, widget)).status).toBe(200);

    const server = await startTestServer({
      google: ctx.google,
      bigquery: ctx.bq.api,
      database: ctx.server.database,
      settings: { auth: "accounts", allowedEmails: ["grace@example.com"] },
    });
    const grace = headers(await server.signIn("grace@example.com"));
    const asGrace = { ...ctx, server, authHeaders: () => grace };
    ctx.bq.resetLogs();

    expect((await query(asGrace, widget)).status).toBe(200);
    const miss = await query(asGrace, { ...widget, widget: ctx.scorecardWidget });
    expect(miss.status).toBe(409);
    expect(await miss.json()).toMatchObject({ code: "not_editor", error: expect.stringContaining("can't edit this report") });
    expect(ctx.bq.queries).toHaveLength(0);

    const list = await server.request(`/api/reports/${ctx.reportId}/live-bindings`, { headers: grace });
    expect(((await list.json()) as { bindings: Record<string, { failure?: unknown }> }).bindings.ds_bq!.failure).toMatchObject({ reason: "not_editor" });
    for (const action of ["refresh", "preview"]) {
      const res = await server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq/${action}`, { method: "POST", headers: grace, body: "{}" });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "not_editor" });
    }
    expect(ctx.bq.queries).toHaveLength(0);
    expect(ctx.bq.previews).toHaveLength(0);

    const code = ctx.google.issueCode({ sub: "g-grace", email: "grace@example.com", scope: [...CONNECT_SCOPES, ...BIGQUERY_CONNECT_SCOPES].join(" ") });
    expect((await server.request("/api/google/connect", { method: "POST", headers: grace, body: JSON.stringify({ code, flow: "popup", purpose: "bigquery" }) })).status).toBe(200);
    const rebound = await server.request(`/api/reports/${ctx.reportId}/live-bindings`, {
      method: "POST",
      headers: grace,
      body: JSON.stringify({ connector: "bigquery", dataSourceId: "ds_bq", ...TABLE_REF }),
    });
    expect(rebound.status).toBe(200);
    expect(((await rebound.json()) as { binding: { canRebind: boolean; failure?: unknown } }).binding).toMatchObject({ canRebind: true });
    expect((await query(asGrace, { ...widget, widget: ctx.scorecardWidget })).status).toBe(200);
  });

  it("a report control's options for a viewer apply the saved filters of the page it is shown on, only where it is shown", async () => {
    const ctx = await setupServer({ accounts: true, includeSavedFilter: true });
    await bind(ctx);
    const viewer = await viewLink(ctx);
    const home = ctx.report.pages[0]!;
    const control: DataWidget = { ...ctx.dropdownWidget, reportControl: true, hiddenPageIds: ["p_hidden"] };
    const pages = [
      { ...home, widgets: [ctx.scorecardWidget, control] },
      { id: "p_two", name: "Two", filterIds: ["sf_active"], widgets: [{ ...ctx.scorecardWidget, id: "w_score2" }] },
      { id: "p_hidden", name: "Hidden", filterIds: ["sf_active"], widgets: [{ ...ctx.scorecardWidget, id: "w_score3" }] },
    ];
    const plain = { ...ctx.dropdownWidget, id: "w_plain" };
    pages[0]!.widgets.push(plain);
    await ctx.server.database.db
      .updateTable("reports")
      .set({ json: serializeReport({ ...ctx.report, id: ctx.reportId, pages }) })
      .where("id", "=", ctx.reportId)
      .execute();
    const regions = async (widgetId: string, pageId?: string) => {
      const res = await query(ctx, { kind: "controlOptions", widgetId, filters: {}, ...(pageId && { pageId }) }, viewer);
      expect(res.status).toBe(200);
      return (await firstColumn(res)).sort();
    };
    const optionsSearch = async (pageId: string) => {
      const res = await query(ctx, { kind: "optionsSearch", widgetId: control.id, dimension: { fieldId: "region" }, search: "", pageId }, viewer);
      expect(res.status).toBe(200);
      return (await firstColumn(res)).sort();
    };

    expect(await regions(control.id)).toEqual(["AMER", "APAC", "EMEA"]);
    expect(await regions(control.id, "p_two")).toEqual(["APAC"]);
    expect(await optionsSearch("p_two")).toEqual(["APAC"]);
    expect(await regions(control.id, "p_hidden")).toEqual(["AMER", "APAC", "EMEA"]);
    expect(await optionsSearch("p_hidden")).toEqual(["AMER", "APAC", "EMEA"]);
    expect(await regions(control.id, "p_nowhere")).toEqual(["AMER", "APAC", "EMEA"]);
    expect(await regions(plain.id, "p_two")).toEqual(["AMER", "APAC", "EMEA"]);
  });

  it("a viewer reads date bounds only where the viewer UI does: a sparkline's effective date field, never a chart's", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx);
    const viewer = await viewLink(ctx);
    await saveWidgets(ctx, [ctx.barWidget, { ...ctx.scorecardWidget, dateRangeDimension: "gone" }, ctx.dropdownWidget]);
    const range = (widgetId: string, fieldId = "order_date") => query(ctx, { kind: "range", widgetId, dimension: { fieldId } }, viewer);
    expect((await range(ctx.scorecardWidget.id)).status).toBe(200);
    expect((await range(ctx.barWidget.id)).status).toBe(403);
    expect((await range(ctx.dropdownWidget.id, "region")).status).toBe(403);
    await saveWidgets(ctx, [ctx.barWidget, { ...ctx.scorecardWidget, style: {} }, ctx.dropdownWidget]);
    expect((await range(ctx.scorecardWidget.id)).status).toBe(403);
  });

  it("a viewer can't widen a chart's saved date range: no made-up date-range control, no browser-sent today", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx, { freshnessSeconds: 0 });
    const viewer = await viewLink(ctx);
    const febBar: DataWidget = { ...ctx.barWidget, dateRange: { kind: "fixed", from: "2026-02-01", to: "2026-02-28" } };
    await saveWidgets(ctx, [febBar, ctx.scorecardWidget, ctx.dropdownWidget, dateRangeControl]);
    const allTime = { kind: "range", dimension: { fieldId: "order_date" }, from: "1900-01-01" };
    const bar = (filters: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      query(ctx, { kind: "widget", widgetId: febBar.id, interaction: { filters, drill: {} }, ...extra }, viewer);
    const regions = async (res: Response) =>
      ((await res.json()) as { results: { main: { rows: unknown[][] } } }).results.main.rows.map((row) => row[0]).sort();

    const saved = await bar({});
    expect(saved.status).toBe(200);
    expect(await regions(saved)).toEqual(["AMER", "EMEA"]);
    ctx.bq.resetLogs();
    expect((await bar({ fake: { dataSourceId: "ds_bq", sourceWidgetId: "fake", clause: allTime } })).status).toBe(400);
    expect((await bar({ w_drop: { dataSourceId: "ds_bq", sourceWidgetId: "w_drop", clause: allTime } })).status).toBe(400);
    expect(ctx.bq.queries).toHaveLength(0);
    const control = await bar({ w_dates: { dataSourceId: "ds_bq", sourceWidgetId: "w_dates", clause: allTime } });
    expect(control.status).toBe(200);
    expect(await regions(control)).toEqual(["AMER", "APAC", "EMEA"]);

    const recentBar: DataWidget = { ...ctx.barWidget, dateRange: { kind: "relative", preset: "last30" } };
    await saveWidgets(ctx, [recentBar, ctx.scorecardWidget, ctx.dropdownWidget]);
    const tampered = await query(ctx, { kind: "widget", widgetId: recentBar.id, interaction: { filters: {}, drill: {} }, today: "2026-02-20" }, viewer);
    expect(tampered.status).toBe(200);
    expect(await regions(tampered)).toEqual([]);
    const serverToday = ctx.server.now().toISOString().slice(0, 10);
    ctx.bq.setTable({
      ref: TABLE_REF,
      schema: SALES_SCHEMA,
      rows: [...SALES_ROWS, [serverToday, "LATAM", 400, 80, true, []]],
      location: "US",
    });
    const inWindow = await query(ctx, { kind: "widget", widgetId: recentBar.id, interaction: { filters: {}, drill: {} } }, viewer);
    expect(await regions(inWindow)).toEqual(["LATAM"]);
    ctx.server.advanceSeconds(31 * 86_400);
    const outOfWindow = await query(ctx, { kind: "widget", widgetId: recentBar.id, interaction: { filters: {}, drill: {} } }, viewer);
    expect(await regions(outOfWindow)).toEqual([]);
    const editor = await query(ctx, { kind: "widget", widget: recentBar, interaction: { filters: {}, drill: {} }, today: "2026-02-20" });
    expect(await regions(editor)).toEqual(["AMER", "EMEA"]);
  });

  it("a viewer can't narrow range bounds or a non-cascading dropdown's optionsSearch with client filters", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx, { freshnessSeconds: 0 });
    const viewer = await viewLink(ctx);
    const revenueSlider: DataWidget = {
      id: "w_slider",
      type: "slider",
      dataSourceId: "ds_bq",
      layout: { x: 0, y: 12, w: 8, h: 3 },
      query: { dimensions: [{ fieldId: "revenue" }], metrics: [], filters: [], sort: [] },
      style: {},
    };
    const nonCascadingDropdown: DataWidget = {
      ...ctx.dropdownWidget,
      id: "w_drop_static",
      cascadeOptions: false,
    };
    await saveWidgets(ctx, [ctx.barWidget, ctx.scorecardWidget, ctx.dropdownWidget, nonCascadingDropdown, revenueSlider, dateRangeControl]);

    const apacFilter = [{ kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] }];
    const viewerRange = await query(
      ctx,
      { kind: "range", widgetId: revenueSlider.id, dimension: { fieldId: "revenue" }, filters: apacFilter },
      viewer,
    );
    expect(viewerRange.status).toBe(200);
    expect(((await viewerRange.json()) as { result: { rows: unknown[][] } }).result.rows).toEqual([[50, 300]]);
    const editorRange = await query(ctx, { kind: "range", dimension: { fieldId: "revenue" }, filters: apacFilter });
    expect(editorRange.status).toBe(200);
    expect(((await editorRange.json()) as { result: { rows: unknown[][] } }).result.rows).toEqual([[100, 100]]);

    const febOnly = [{ kind: "range", dimension: { fieldId: "order_date" }, from: "2026-02-01", to: "2026-02-28" }];
    const staticSearch = await query(
      ctx,
      { kind: "optionsSearch", widgetId: nonCascadingDropdown.id, dimension: { fieldId: "region" }, search: "", filters: febOnly },
      viewer,
    );
    expect(staticSearch.status).toBe(200);
    expect((await firstColumn(staticSearch)).sort()).toEqual(["AMER", "APAC", "EMEA"]);

    const cascadingSearch = await query(
      ctx,
      { kind: "optionsSearch", widgetId: ctx.dropdownWidget.id, dimension: { fieldId: "region" }, search: "", filters: febOnly },
      viewer,
    );
    expect(cascadingSearch.status).toBe(200);
    expect((await firstColumn(cascadingSearch)).sort()).toEqual(["AMER", "EMEA"]);
  });

  it("enforces saved control targetWidgetIds for viewers on charts and cascading controls, ignoring client-sent targets", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx, { freshnessSeconds: 0 });
    const viewer = await viewLink(ctx);
    const febBar: DataWidget = { ...ctx.barWidget, dateRange: { kind: "fixed", from: "2026-02-01", to: "2026-02-28" } };
    const scopedDates: DataWidget = { ...dateRangeControl, targetWidgetIds: [ctx.scorecardWidget.id] };
    await saveWidgets(ctx, [febBar, ctx.scorecardWidget, ctx.dropdownWidget, scopedDates]);

    const allTime = { kind: "range", dimension: { fieldId: "order_date" }, from: "1900-01-01" };
    // Targeted scorecard can use the scoped date range control.
    const onTarget = await query(
      ctx,
      {
        kind: "widget",
        widgetId: ctx.scorecardWidget.id,
        interaction: { filters: { [scopedDates.id]: { dataSourceId: "ds_bq", sourceWidgetId: scopedDates.id, clause: allTime } }, drill: {} },
      },
      viewer,
    );
    expect(onTarget.status).toBe(200);

    // Untargeted bar chart rejects the scoped control even if the caller forges targetWidgetIds or omits sourceWidgetId.
    ctx.bq.resetLogs();
    const forgedTargets = await query(
      ctx,
      {
        kind: "widget",
        widgetId: febBar.id,
        interaction: {
          filters: {
            [scopedDates.id]: { dataSourceId: "ds_bq", sourceWidgetId: scopedDates.id, targetWidgetIds: [febBar.id], clause: allTime },
          },
          drill: {},
        },
      },
      viewer,
    );
    expect(forgedTargets.status).toBe(400);
    const omittedSource = await query(
      ctx,
      {
        kind: "widget",
        widgetId: febBar.id,
        interaction: { filters: { anon: { dataSourceId: "ds_bq", clause: allTime } }, drill: {} },
      },
      viewer,
    );
    expect(omittedSource.status).toBe(400);
    // Untargeted dropdown cannot be narrowed by the scoped date range control via controlOptions or optionsSearch.
    const untargetedOptions = await query(
      ctx,
      {
        kind: "controlOptions",
        widgetId: ctx.dropdownWidget.id,
        filters: { [scopedDates.id]: { dataSourceId: "ds_bq", sourceWidgetId: scopedDates.id, clause: allTime } },
      },
      viewer,
    );
    expect(untargetedOptions.status).toBe(400);
    const untargetedSearch = await query(
      ctx,
      {
        kind: "optionsSearch",
        widgetId: ctx.dropdownWidget.id,
        dimension: { fieldId: "region" },
        search: "",
        filters: [allTime],
      },
      viewer,
    );
    expect(untargetedSearch.status).toBe(400);
    expect(ctx.bq.queries).toHaveLength(0);
  });

  it("a viewer can't force a finer sparkline with fake anchor dates; server resolves them (and hits cache)", async () => {
    const limiter = createBigQueryRateLimiter();
    const ctx = await setupServer({ accounts: true, rateLimiter: limiter });
    await bind(ctx, { freshnessSeconds: 900 });
    const viewer = await viewLink(ctx);

    const rangeRes = await query(
      ctx,
      { kind: "range", widgetId: ctx.scorecardWidget.id, dimension: { fieldId: "order_date" } },
      viewer,
    );
    expect(rangeRes.status).toBe(200);
    expect(ctx.bq.queries).toHaveLength(1);
    ctx.bq.resetLogs();

    const fakeAnchors = { earliestDate: "2026-01-10", latestDate: "2026-01-11" };
    const viewerSpark = await query(
      ctx,
      {
        kind: "widget",
        widgetId: ctx.scorecardWidget.id,
        interaction: { filters: {}, drill: {} },
        anchors: fakeAnchors,
        onlyKeys: ["sparkline"],
      },
      viewer,
    );
    expect(viewerSpark.status).toBe(200);
    const viewerBody = (await viewerSpark.json()) as {
      results: Record<string, unknown>;
      sparklineMeta?: { granularity: string; current: { from: string; to: string } };
    };
    expect(Object.keys(viewerBody.results)).toEqual(["sparkline"]);
    expect(viewerBody.sparklineMeta).toMatchObject({
      granularity: "week",
      current: { from: "2026-01-10", to: "2026-02-20" },
    });
    expect(ctx.bq.queries).toHaveLength(1);

    await bind(ctx, { freshnessSeconds: 0 });
    ctx.bq.resetLogs();
    ctx.bq.makeNextQueryPending();
    const pendingAnchor = await query(
      ctx,
      {
        kind: "widget",
        widgetId: ctx.scorecardWidget.id,
        interaction: { filters: {}, drill: {} },
        anchors: fakeAnchors,
      },
      viewer,
    );
    expect(pendingAnchor.status).toBe(200);
    const pendingBody = (await pendingAnchor.json()) as { results: Record<string, unknown>; sparklineMeta?: unknown };
    expect(Object.keys(pendingBody.results)).toEqual(["main"]);
    expect(pendingBody.sparklineMeta).toBeUndefined();
    expect(limiter.inFlightCount(`${ctx.reportId}:ds_bq`)).toBe(0);

    ctx.bq.resetLogs();
    const liveBounds = await query(ctx, { kind: "range", widgetId: ctx.scorecardWidget.id, dimension: { fieldId: "order_date" } }, viewer);
    expect(liveBounds.status).toBe(200);
    const liveSpark = await query(
      ctx,
      { kind: "widget", widgetId: ctx.scorecardWidget.id, interaction: { filters: {}, drill: {} }, anchors: fakeAnchors, onlyKeys: ["sparkline"] },
      viewer,
    );
    expect(((await liveSpark.json()) as { sparklineMeta?: { granularity: string } }).sparklineMeta).toMatchObject({ granularity: "week" });
    expect(ctx.bq.queries).toHaveLength(2);

    const editorSpark = await query(ctx, {
      kind: "widget",
      widget: ctx.scorecardWidget,
      interaction: { filters: {}, drill: {} },
      anchors: fakeAnchors,
      onlyKeys: ["sparkline"],
    });
    expect(editorSpark.status).toBe(200);
    const editorBody = (await editorSpark.json()) as {
      sparklineMeta?: { granularity: string; current: { from: string; to: string } };
    };
    expect(editorBody.sparklineMeta).toMatchObject({
      granularity: "day",
      current: { from: "2026-01-10", to: "2026-01-11" },
    });
  });

  it("a viewer's sparkline date lookup is remembered when the server runs it, and a rate-limited one answers 429", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx, { freshnessSeconds: 0 });
    const viewer = await viewLink(ctx);
    const fakeAnchors = { earliestDate: "2026-01-10", latestDate: "2026-01-11" };
    const sparkline = (on: Ctx, as: Record<string, string>) =>
      query(
        on,
        { kind: "widget", widgetId: on.scorecardWidget.id, interaction: { filters: {}, drill: {} }, anchors: fakeAnchors, onlyKeys: ["sparkline"] },
        as,
      );

    ctx.bq.resetLogs();
    expect((await sparkline(ctx, viewer)).status).toBe(200);
    expect(ctx.bq.queries).toHaveLength(2);
    ctx.bq.resetLogs();
    expect((await sparkline(ctx, viewer)).status).toBe(200);
    expect(ctx.bq.queries).toHaveLength(1);

    const tight = await setupServer({ accounts: true, settings: { bigqueryBindingPerMin: 1 } });
    await bind(tight, { freshnessSeconds: 0 });
    const tightViewer = await viewLink(tight);
    const value = await query(tight, { kind: "widget", widgetId: tight.scorecardWidget.id, interaction: { filters: {}, drill: {} } }, tightViewer);
    expect(value.status).toBe(200);
    const limited = await sparkline(tight, tightViewer);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ status: "error", code: "rate_limited" });
  });

  it("never runs a viewer's query on a binding left from before its source became a local one", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx);
    const viewer = await viewLink(ctx);
    const dataSources = ctx.report.dataSources.map((source) => ({ ...source, kind: "csv" as const }));
    await ctx.server.database.db
      .updateTable("reports")
      .set({ json: serializeReport({ ...ctx.report, id: ctx.reportId, dataSources }) })
      .where("id", "=", ctx.reportId)
      .execute();
    ctx.bq.resetLogs();
    const res = await query(ctx, { kind: "widget", widgetId: ctx.barWidget.id, interaction: { filters: {}, drill: {} } }, viewer);
    expect(res.status).toBe(404);
    expect(ctx.bq.queries).toHaveLength(0);
  });

  it("rejects a viewer's huge tablePage that would overflow OFFSET with 400 invalid_spec before reaching BigQuery", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx, { freshnessSeconds: 0 });
    const viewer = await viewLink(ctx);
    const pagedTable: DataWidget = { ...ctx.barWidget, id: "w_table", type: "table", style: { pageSize: 25 } };
    await saveWidgets(ctx, [pagedTable, ctx.scorecardWidget, ctx.dropdownWidget]);
    ctx.bq.resetLogs();

    const res = await query(
      ctx,
      {
        kind: "widget",
        widgetId: pagedTable.id,
        interaction: { filters: {}, drill: {}, tablePage: Number.MAX_SAFE_INTEGER },
      },
      viewer,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ status: "error", code: "invalid_spec" });
    expect(ctx.bq.queries).toHaveLength(0);
  });

  it("a viewer's download runs the saved table over every page, and only its main query", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx, { freshnessSeconds: 0 });
    const viewer = await viewLink(ctx);
    const pagedTable: DataWidget = { ...ctx.barWidget, id: "w_table", type: "table", style: { pageSize: 25, showTotals: true } };
    await saveWidgets(ctx, [pagedTable]);
    ctx.bq.resetLogs();

    const res = await query(
      ctx,
      {
        kind: "widget",
        widgetId: pagedTable.id,
        widget: { ...pagedTable, query: { ...pagedTable.query, dimensions: [{ fieldId: "secret" }] } },
        interaction: { filters: {}, drill: {}, tablePage: 3 },
        download: true,
      },
      viewer,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Record<string, { rows: unknown[][] }> };
    expect(Object.keys(body.results)).toEqual(["main"]);
    expect(body.results.main!.rows.length).toBeGreaterThan(1);
    expect(ctx.bq.queries).toHaveLength(1);
    expect(ctx.bq.queries[0]!.sql).not.toMatch(/OFFSET|secret/);
  });

  it("a viewer who cancels a query others still share gets its in-flight slot back at once", async () => {
    const limiter = createBigQueryRateLimiter({ viewLinkMaxInFlight: 1 });
    const ctx = await setupServer({ accounts: true, rateLimiter: limiter });
    await bind(ctx, { freshnessSeconds: 0 });
    const viewer = await viewLink(ctx);
    const sparkBounds = { kind: "range", widgetId: ctx.scorecardWidget.id, dimension: { fieldId: "order_date" } };

    ctx.bq.makeNextQueryPending();
    const started = await query(ctx, sparkBounds, viewer);
    expect(started.status).toBe(202);
    const { jobId } = (await started.json()) as { jobId: string };
    const joined = await query(ctx, { kind: "range", dimension: { fieldId: "order_date" } });
    expect(joined.status).toBe(202);
    expect(ctx.bq.queries).toHaveLength(1);

    await ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${jobId}`, { method: "DELETE", headers: viewer });
    expect(ctx.bq.cancelledJobs).toHaveLength(0);
    expect(limiter.inFlightCount(`${ctx.reportId}:ds_bq`)).toBe(1);
    ctx.bq.makeNextQueryPending();
    const next = await query(ctx, { kind: "optionsSearch", widgetId: ctx.dropdownWidget.id, dimension: { fieldId: "region" }, search: "" }, viewer);
    expect(next.status).toBe(202);
  });

  it("refuses an editor's malformed calendar instead of planning broken SQL", async () => {
    const ctx = await setupServer();
    await bind(ctx);
    const weekly: DataWidget = { ...ctx.barWidget, query: { ...ctx.barWidget.query, dimensions: [{ fieldId: "order_date", granularity: "week" }] } };
    const run = (calendar: Record<string, unknown>) => query(ctx, { kind: "widget", widget: weekly, interaction: { filters: {}, drill: {} }, calendar });
    expect((await run({ weekStart: "sunday" })).status).toBe(200);
    for (const calendar of [{ weekStart: "toString" }, { fiscalYearStartMonth: 13 }, { timeZone: "Not/AZone" }]) {
      const res = await run(calendar);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "invalid_spec" });
    }
  });

  it("a cancel during a poll, or two polls at once, never strand an in-flight slot", async () => {
    const limiter = createBigQueryRateLimiter();
    const polls = holdable("pollQueryJob");
    const ctx = await setupServer({ wrapApi: polls.wrap, rateLimiter: limiter });
    await bind(ctx, { freshnessSeconds: 0 });
    const bindingKey = `${ctx.reportId}:ds_bq`;

    ctx.bq.makeNextQueryPending();
    const started = await query(ctx, { kind: "range", dimension: { fieldId: "order_date" } });
    expect(started.status).toBe(202);
    const { jobId } = (await started.json()) as { jobId: string };
    expect(limiter.inFlightCount(bindingKey)).toBe(1);

    polls.state.hold = true;
    const firstPoll = poll(ctx, jobId);
    await polls.waitUntilHeld();
    expect(await (await poll(ctx, jobId)).json()).toMatchObject({ status: "pending" });
    expect(polls.state.waiting).toHaveLength(1);

    expect((await cancel(ctx, jobId)).status).toBe(204);
    expect(limiter.inFlightCount(bindingKey)).toBe(0);
    ctx.bq.completeJob("fake-bq-job-1");
    polls.release();
    expect((await firstPoll).status).toBe(404);
    expect(limiter.inFlightCount(bindingKey)).toBe(0);
    expect(ctx.bq.cancelledJobs.map((c) => c.jobId)).toContain("fake-bq-job-1");
  });

  it("a cancel while a poll starts a paged table's row count drops the new job instead of leaking its slot", async () => {
    const limiter = createBigQueryRateLimiter();
    const starts = holdable("startQuery");
    const ctx = await setupServer({ wrapApi: starts.wrap, rateLimiter: limiter });
    await bind(ctx, { freshnessSeconds: 0 });
    const bindingKey = `${ctx.reportId}:ds_bq`;
    const table: DataWidget = { ...ctx.barWidget, id: "w_table", type: "table", style: { pageSize: 10 } };

    ctx.bq.makeNextQueryPending();
    const started = await query(ctx, { kind: "widget", widget: table, interaction: { filters: {}, drill: {}, tablePage: 5 }, today: "2026-03-01" });
    expect(started.status).toBe(202);
    const { jobId } = (await started.json()) as { jobId: string };
    ctx.bq.completeJob("fake-bq-job-1");

    starts.state.hold = true;
    ctx.bq.makeNextQueryPending();
    const polling = poll(ctx, jobId);
    await starts.waitUntilHeld();
    expect((await cancel(ctx, jobId)).status).toBe(204);
    starts.release();
    expect((await polling).status).toBe(404);
    await ctx.bq.waitForCancel("fake-bq-job-2");
    expect(limiter.inFlightCount(bindingKey)).toBe(0);
    expect(ctx.bq.cancelledJobs.map((c) => c.jobId)).toContain("fake-bq-job-2");
  });

  it("keeps a pending paged-table job alive when its row-count fallback is rate-limited so the next poll recovers", async () => {
    const ctx = await setupServer({ accounts: true, settings: { bigqueryBindingPerMin: 1 } });
    await bind(ctx, { freshnessSeconds: 0 });
    const tableWidget: DataWidget = { ...ctx.barWidget, id: "w_paged_rl", type: "table", style: { pageSize: 10 } };
    ctx.bq.makeNextQueryPending();
    const started = await query(ctx, { kind: "widget", widget: tableWidget, interaction: { filters: {}, drill: {}, tablePage: 5 }, today: "2026-03-01" });
    expect(started.status).toBe(202);
    const { jobId } = (await started.json()) as { jobId: string };
    ctx.bq.completeJob("fake-bq-job-1");

    // The binding's 1/min budget is spent, so the fallback row-count query returns 429 without deleting the job.
    const refused = await poll(ctx, jobId);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ status: "error", code: "rate_limited" });

    // Once the minute window resets, polling the same jobId runs the row-count fallback and finishes cleanly.
    ctx.server.advanceSeconds(61);
    const recovered = await poll(ctx, jobId);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ status: "ready" });
  });

  it("identical concurrent cache misses share one BigQuery job; it is cancelled only when its last caller lets go", async () => {
    const limiter = createBigQueryRateLimiter();
    const ctx = await setupServer({ accounts: true, rateLimiter: limiter });
    await bind(ctx, { freshnessSeconds: 0 });
    const graceSession = await ctx.server.signIn("grace@example.com");
    const range = { kind: "range", dimension: { fieldId: "order_date" } };

    ctx.bq.resetLogs();
    ctx.bq.makeNextQueryPending();
    const [a, b] = await Promise.all([query(ctx, range), query(ctx, range, ctx.authHeaders(graceSession))]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(ctx.bq.queries).toHaveLength(1);
    expect(limiter.inFlightCount(`${ctx.reportId}:ds_bq`)).toBe(1);
    const { jobId: jobA } = (await a.json()) as { jobId: string };
    const { jobId: jobB } = (await b.json()) as { jobId: string };

    await cancel(ctx, jobA);
    expect(ctx.bq.cancelledJobs).toHaveLength(0);
    ctx.bq.completeJob("fake-bq-job-1");
    const done = await ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${jobB}`, { headers: ctx.authHeaders(graceSession) });
    expect(await done.json()).toMatchObject({ status: "ready", result: { rows: [["2026-01-10", "2026-02-20"]] } });
    expect(limiter.inFlightCount(`${ctx.reportId}:ds_bq`)).toBe(0);
  });

  it("drops expired cache rows as a binding writes, and never caches a result for a revision that moved on", async () => {
    const ctx = await setupServer();
    await bind(ctx, { freshnessSeconds: 900 });
    const db = ctx.server.database.db;
    const rows = async () => (await db.selectFrom("live_query_cache").select(["sql_hash", "binding_revision"]).execute()).length;

    expect((await query(ctx, { kind: "range", dimension: { fieldId: "order_date" } })).status).toBe(200);
    await ctx.server.flushLiveCache();
    expect(await rows()).toBe(1);
    ctx.server.advanceSeconds(901);
    expect((await query(ctx, { kind: "range", dimension: { fieldId: "region" } })).status).toBe(200);
    await ctx.server.flushLiveCache();
    expect(await rows()).toBe(1);

    ctx.bq.makeNextQueryPending();
    const started = await query(ctx, { kind: "range", dimension: { fieldId: "revenue" } });
    const { jobId } = (await started.json()) as { jobId: string };
    const refreshed = await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings/ds_bq/refresh`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: "{}",
    });
    expect(refreshed.status).toBe(200);
    ctx.bq.completeJob("fake-bq-job-1");
    expect(await (await poll(ctx, jobId)).json()).toMatchObject({ status: "ready" });
    await ctx.server.flushLiveCache();
    expect(await rows()).toBe(0);
  });

  it("tells an editor why a calculated field can't be compiled, and a viewer nothing more than that it failed", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx);
    const fields = [...ctx.report.dataSources[0]!.fields, { id: "broken", sourceName: "", name: "Broken", type: "number" as const, role: "metric" as const, formula: "[revenue] +" }];
    const widget: DataWidget = { ...ctx.scorecardWidget, query: { ...ctx.scorecardWidget.query, metrics: [{ fieldId: "broken", agg: "sum" }] } };
    const res = await query(ctx, { kind: "widget", widget, fields, interaction: { filters: {}, drill: {} }, today: "2026-03-01" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe("invalid_spec");
    expect(body.error).not.toBe("The query failed unexpectedly.");

    // Save the broken calculated field into the report so a viewer hits the same compile failure.
    const updatedReport = {
      ...ctx.report,
      id: ctx.reportId,
      dataSources: ctx.report.dataSources.map((ds) => (ds.id === "ds_bq" ? { ...ds, fields } : ds)),
      pages: ctx.report.pages.map((p, i) => (i === 0 ? { ...p, widgets: [widget] } : p)),
    };
    await ctx.server.database.db.updateTable("reports").set({ json: serializeReport(updatedReport) }).where("id", "=", ctx.reportId).execute();
    const viewerHeaders = await viewLink(ctx);
    const viewerRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ kind: "widget", dataSourceId: "ds_bq", sourceRevision: "", widgetId: widget.id, interaction: { filters: {}, drill: {} } }),
    });
    expect(viewerRes.status).toBe(400);
    const viewerBody = (await viewerRes.json()) as { error: string; code: string };
    expect(viewerBody.code).toBe("invalid_spec");
    expect(viewerBody.error).not.toBe(body.error);
    expect(viewerBody.error).not.toContain("[revenue]");
  });

  it("billing and too-large errors don't mark the binding broken, and are worded for BigQuery", async () => {
    const ctx = await setupServer();
    await bind(ctx, { freshnessSeconds: 0 });
    ctx.bq.failNextQuery(new BigQueryError("billing", "Billing has not been enabled for this project.", 403, "billingNotEnabled"));
    const res = await query(ctx, { kind: "range", dimension: { fieldId: "order_date" } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/billing project/);
    const listed = (await (
      await ctx.server.request(`/api/reports/${ctx.reportId}/live-bindings`, { headers: ctx.authHeaders() })
    ).json()) as { bindings: Record<string, { failure?: unknown }> };
    expect(listed.bindings.ds_bq!.failure).toBeUndefined();
  });

  it("streams /live/batch NDJSON, coalesces sibling scorecards into one warehouse query, populates per-statement cache, and falls back on bytes_limit", async () => {
    const ctx = await setupServer();
    await bind(ctx, { freshnessSeconds: 900 });
    const sc1: DataWidget = { ...ctx.scorecardWidget, id: "sc1", query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] } };
    const sc2: DataWidget = { ...ctx.scorecardWidget, id: "sc2", query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "avg" }], filters: [], sort: [] } };
    const req1 = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: sc1, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };
    const req2 = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: sc2, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };

    const res = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ requests: [{ id: "a", request: req1 }, { id: "b", request: req2 }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    expect(res.headers.get("cache-control")).toContain("no-transform");
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as { id: string; status: number; body: { status: string; cached?: boolean; results?: { main?: { rows: unknown[][] } } } });
    expect(lines).toHaveLength(2);
    // Two sibling scorecards coalesced into a single BigQuery startQuery call.
    expect(ctx.bq.queries).toHaveLength(1);
    const byId = new Map(lines.map((l) => [l.id, l]));
    expect(byId.get("a")!.body.results?.main?.rows).toEqual([[650]]);
    expect(byId.get("b")!.body.results?.main?.rows).toEqual([[162.5]]);

    // Each split statement is cached individually so a single /live/query hits cache with zero BigQuery calls.
    const cachedSingle = await query(ctx, req2);
    expect(cachedSingle.status).toBe(200);
    expect((await cachedSingle.json()) as { cached: boolean; results: { main: { rows: unknown[][] } } }).toMatchObject({
      cached: true,
      results: { main: { rows: [[162.5]] } },
    });
    expect(ctx.bq.queries).toHaveLength(1);

    // If a merged scan hits bytes_limit, it transparently falls back to running each original statement on its own.
    const sc3: DataWidget = { ...ctx.scorecardWidget, id: "sc3", query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "min" }], filters: [], sort: [] } };
    const sc4: DataWidget = { ...ctx.scorecardWidget, id: "sc4", query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "max" }], filters: [], sort: [] } };
    ctx.bq.failNextQuery(new BigQueryError("bytes_limit", "Query exceeded limit.", 400, "bytesBilledLimitExceeded"));
    const fbRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({
        requests: [
          { id: "c", request: { ...req1, widget: sc3 } },
          { id: "d", request: { ...req1, widget: sc4 } },
        ],
      }),
    });
    expect(fbRes.status).toBe(200);
    const fbLines = (await fbRes.text()).trim().split("\n").map((l) => JSON.parse(l) as { id: string; status: number; body: { results?: { main?: { rows: unknown[][] } } } });
    const fbById = new Map(fbLines.map((l) => [l.id, l]));
    expect(fbById.get("c")!.status).toBe(200);
    expect(fbById.get("d")!.status).toBe(200);
    expect(fbById.get("c")!.body.results?.main?.rows).toEqual([[50]]);
    expect(fbById.get("d")!.body.results?.main?.rows).toEqual([[300]]);
  });

  it("deduplicates concurrent coalesced /live/batch misses across callers and holds starter viewer slot until all merged jobs drop", async () => {
    const starts = holdable("startQuery");
    const baseLimiter = createBigQueryRateLimiter({ viewLinkMaxInFlight: 1 });
    let onWait: (() => void) | null = null;
    const limiter: typeof baseLimiter = {
      ...baseLimiter,
      acquireWaiting(input, maxWaitMs) {
        onWait?.();
        return baseLimiter.acquireWaiting(input, maxWaitMs);
      },
    };
    const ctx = await setupServer({ accounts: true, wrapApi: starts.wrap, rateLimiter: limiter });
    await bind(ctx, { freshnessSeconds: 0 });
    const sc1: DataWidget = { ...ctx.scorecardWidget, id: "sc1", query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] } };
    const sc2: DataWidget = { ...ctx.scorecardWidget, id: "sc2", query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "avg" }], filters: [], sort: [] } };
    const req1 = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: sc1, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };
    const req2 = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: sc2, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };
    const { cookie: graceCookie } = await ctx.server.signIn("grace@example.com");
    await ctx.server.request(`/api/reports/${ctx.reportId}/grants`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ email: "grace@example.com", role: "edit" }),
    });

    // Two concurrent /live/batch callers send identical uncached scorecards (in opposite order) -> 1 coalesced BQ query.
    starts.state.hold = true;
    const p1 = ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ requests: [{ id: "a", request: req1 }, { id: "b", request: req2 }] }),
    });
    await starts.waitUntilHeld();
    const p2 = ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders({ cookie: graceCookie }),
      body: JSON.stringify({ requests: [{ id: "b", request: req2 }, { id: "a", request: req1 }] }),
    });
    starts.release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(ctx.bq.queries).toHaveLength(1);
    const parseNdjson = async (r: Response) =>
      new Map(
        (await r.text())
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { id: string; status: number; body: { status: string; jobId?: string; results?: { main?: { rows: unknown[][] } } } })
          .map((item) => [item.id, item]),
      );
    const m1 = await parseNdjson(r1);
    const m2 = await parseNdjson(r2);
    expect(m1.get("a")!.body.results?.main?.rows).toEqual([[650]]);
    expect(m2.get("b")!.body.results?.main?.rows).toEqual([[162.5]]);

    // Pending merged job for a viewer: cancelling 1 of 2 jobs keeps viewLinkMaxInFlight=1 occupied until the 2nd cancels too.
    const sc1Saved: DataWidget = { ...ctx.scorecardWidget, style: {} };
    const sc2Saved: DataWidget = { ...ctx.scorecardWidget, id: "w_sc_avg", style: {}, query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "avg" }], filters: [], sort: [] } };
    await saveWidgets(ctx, [ctx.barWidget, sc1Saved, sc2Saved]);
    const viewerHeaders = await viewLink(ctx);

    ctx.bq.makeNextQueryPending();
    const pendingBatch = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders(viewerHeaders),
      body: JSON.stringify({
        requests: [
          { id: "v1", request: { kind: "widget", dataSourceId: "ds_bq", sourceRevision: "", widgetId: sc1Saved.id, interaction: { filters: {}, drill: {} } } },
          { id: "v2", request: { kind: "widget", dataSourceId: "ds_bq", sourceRevision: "", widgetId: sc2Saved.id, interaction: { filters: {}, drill: {} } } },
        ],
      }),
    });
    expect(pendingBatch.status).toBe(200);
    const pm = await parseNdjson(pendingBatch);
    const job1 = pm.get("v1")!.body.jobId!;
    const job2 = pm.get("v2")!.body.jobId!;
    expect(job1).toBeTruthy();
    expect(job2).toBeTruthy();

    // Cancel job1: viewer still owns job2 on the merged execution, so a 3rd query waits behind viewLinkMaxInFlight=1.
    const queriesBefore = ctx.bq.queries.length;
    expect((await ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${job1}`, { method: "DELETE", headers: ctx.authHeaders(viewerHeaders) })).status).toBe(204);
    const queued = new Promise<void>((resolve) => {
      onWait = resolve;
    });
    const waiting = ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(viewerHeaders),
      body: JSON.stringify({ kind: "widget", dataSourceId: "ds_bq", sourceRevision: "", widgetId: ctx.barWidget.id, interaction: { filters: {}, drill: {} } }),
    });
    await queued;
    expect(ctx.bq.queries.length).toBe(queriesBefore);
    expect(limiter.inFlightCount(`${ctx.reportId}:ds_bq`)).toBe(1);

    // Cancel job2: now all starter refs drop, releasing the viewer slot so the queued query runs and returns 200.
    expect((await ctx.server.request(`/api/reports/${ctx.reportId}/live/jobs/${job2}`, { method: "DELETE", headers: ctx.authHeaders(viewerHeaders) })).status).toBe(204);
    const afterCancel = await waiting;
    expect(afterCancel.status).toBe(200);
    expect(ctx.bq.queries.length).toBe(queriesBefore + 1);
  });

  it("enforces QueryRequestLimiter per-item tokens and holds the in-flight slot until /live/batch finishes streaming", async () => {
    const starts = holdable("startQuery");
    const ctx = await setupServer({
      accounts: true,
      wrapApi: starts.wrap,
      queryRequestLimits: { capacity: 3, refillPerSecond: 1, maxInFlight: 1 },
    });
    await bind(ctx, { freshnessSeconds: 0 });
    const req = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: ctx.scorecardWidget, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };

    // A batch of 4 items exceeds capacity=3 and is refused with 429 before running any query.
    const tooBig = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ requests: [{ id: "1", request: req }, { id: "2", request: req }, { id: "3", request: req }, { id: "4", request: req }] }),
    });
    expect(tooBig.status).toBe(429);
    expect(ctx.bq.queries).toHaveLength(0);

    // Refill tokens, then hold a 1-item streaming batch open: a second concurrent request hits maxInFlight=1.
    ctx.server.advanceSeconds(5);
    starts.state.hold = true;
    const streamingRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ requests: [{ id: "s1", request: req }] }),
    });
    expect(streamingRes.status).toBe(200);
    await starts.waitUntilHeld();

    const concurrent = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(req),
    });
    expect(concurrent.status).toBe(429);

    // Once the streaming batch finishes, the in-flight slot is released and a follow-up request succeeds.
    starts.release();
    await streamingRes.text();
    ctx.server.advanceSeconds(2);
    const afterStream = await ctx.server.request(`/api/reports/${ctx.reportId}/live/query`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(req),
    });
    expect(afterStream.status).toBe(200);
  });

  it("falls back to each original SQL when a pending merged 202 job fails with bytes_limit on poll", async () => {
    let failFirstPoll = true;
    const ctx = await setupServer({
      wrapApi: (api) => ({
        ...api,
        pollQueryJob: async (...args) => {
          if (failFirstPoll) {
            failFirstPoll = false;
            throw new BigQueryError("bytes_limit", "Query exceeded limit.", 400, "bytesBilledLimitExceeded");
          }
          return api.pollQueryJob(...args);
        },
      }),
    });
    await bind(ctx, { freshnessSeconds: 0 });
    const sc1: DataWidget = { ...ctx.scorecardWidget, id: "sc_p1", style: {}, query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] } };
    const sc2: DataWidget = { ...ctx.scorecardWidget, id: "sc_p2", style: {}, query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "avg" }], filters: [], sort: [] } };
    const req1 = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: sc1, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };
    const req2 = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: sc2, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };

    ctx.bq.makeNextQueryPending();
    const res = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ requests: [{ id: "a", request: req1 }, { id: "b", request: req2 }] }),
    });
    expect(res.status).toBe(200);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as { id: string; status: number; body: { jobId?: string } });
    const byId = new Map(lines.map((l) => [l.id, l]));
    expect(ctx.bq.queries).toHaveLength(1);

    const p1 = await poll(ctx, byId.get("a")!.body.jobId!);
    const p2 = await poll(ctx, byId.get("b")!.body.jobId!);
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);
    expect(((await p1.json()) as { results: { main: { rows: unknown[][] } } }).results.main.rows).toEqual([[650]]);
    expect(((await p2.json()) as { results: { main: { rows: unknown[][] } } }).results.main.rows).toEqual([[162.5]]);
    // 1 failed merged query + 2 individual fallback queries.
    expect(ctx.bq.queries).toHaveLength(3);
  });

  it("refuses pending merged fallback with 409 without running statements if the Google account was replaced mid-poll", async () => {
    const ctx = await setupServer({
      wrapApi: (api) => ({
        ...api,
        pollQueryJob: async () => {
          throw new BigQueryError("bytes_limit", "Query exceeded limit.", 400, "bytesBilledLimitExceeded");
        },
      }),
    });
    await bind(ctx, { freshnessSeconds: 0 });
    const sc1: DataWidget = { ...ctx.scorecardWidget, id: "sc_r1", style: {}, query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] } };
    const sc2: DataWidget = { ...ctx.scorecardWidget, id: "sc_r2", style: {}, query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "avg" }], filters: [], sort: [] } };
    const req1 = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: sc1, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };
    const req2 = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: sc2, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };

    ctx.bq.makeNextQueryPending();
    const res = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify({ requests: [{ id: "a", request: req1 }, { id: "b", request: req2 }] }),
    });
    expect(res.status).toBe(200);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as { id: string; status: number; body: { jobId?: string } });
    const jobA = lines.find((l) => l.id === "a")!.body.jobId!;
    expect(ctx.bq.queries).toHaveLength(1);

    // Replace the Google account while the merged query is still pending.
    const otherCode = ctx.google.issueCode({
      sub: "g-other",
      email: "other@example.com",
      scope: [...CONNECT_SCOPES, ...BIGQUERY_CONNECT_SCOPES].join(" "),
    });
    expect((await ctx.server.request("/api/google/connect", { method: "POST", headers: ctx.authHeaders(), body: JSON.stringify({ code: otherCode, flow: "popup", purpose: "bigquery" }) })).status).toBe(409);
    expect((await ctx.server.request("/api/google/connect/replace", { method: "POST", headers: ctx.authHeaders(), body: JSON.stringify({}) })).status).toBe(200);

    // Poll encounters bytes_limit on the merged job -> refuses with 409 auth_required and submits zero fallback queries.
    const refused = await poll(ctx, jobA);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ status: "error", code: "auth_required" });
    expect(ctx.bq.queries).toHaveLength(1);
  });

  it("gives every caller who can't edit their own rate-limit bucket", () => {
    expect(callerOf({ kind: "share-link", linkId: "l1", workspaceId: "w", reportId: "r1", role: "view" }, false, "r1")).toEqual({
      callerKey: "share:l1",
      isEditor: false,
      viewLinkKey: "share:l1",
    });
    expect(callerOf({ kind: "user", userId: "u1", email: "u@example.com" }, false, "r1")).toMatchObject({ isEditor: false, viewLinkKey: "user:u1" });
    expect(callerOf({ kind: "implicit" }, false, "r1")).toMatchObject({ isEditor: false, viewLinkKey: "implicit:r1" });
    expect(callerOf({ kind: "user", userId: "u1", email: "u@example.com" }, true, "r1")).toEqual({
      callerKey: "user:u1",
      isEditor: true,
      userId: "u1",
      email: "u@example.com",
    });
  });

  it("runs /live/batch requests with shared fields for editors, ignores the ones a viewer sends, and rejects bad references", async () => {
    const ctx = await setupServer({ accounts: true });
    await bind(ctx, { freshnessSeconds: 0 });
    const baseFields = projectFieldsForQuery(ctx.report.dataSources[0]!.fields);
    const doubled = { id: "rev_2x", sourceName: "", name: "rev_2x", type: "number" as const, role: "metric" as const, formula: "[revenue] * 2" };
    const halved = { id: "rev_half", sourceName: "", name: "rev_half", type: "number" as const, role: "metric" as const, formula: "[revenue] / 2" };
    const sc1: DataWidget = { ...ctx.scorecardWidget, id: "sc_c1", style: {}, query: { dimensions: [], metrics: [{ fieldId: "rev_2x", agg: "sum" }], filters: [], sort: [] } };
    const sc2: DataWidget = { ...ctx.scorecardWidget, id: "sc_c2", style: {}, query: { dimensions: [], metrics: [{ fieldId: "rev_half", agg: "sum" }], filters: [], sort: [] } };
    const filters = {
      f_reg: { dataSourceId: "ds_bq", sourceWidgetId: "f_reg", clause: { kind: "in" as const, dimension: { fieldId: "region" }, values: ["EMEA"] } },
    };
    const editorItems: LiveBatchItemRequest[] = [
      { id: "e1", request: { kind: "widget", dataSourceId: "ds_bq", sourceRevision: "r1", widget: sc1, fields: [...baseFields, doubled], interaction: { filters, drill: {} }, today: "2026-03-01" } },
      { id: "e2", request: { kind: "widget", dataSourceId: "ds_bq", sourceRevision: "r2", widget: sc2, fields: [...baseFields, halved], interaction: { filters, drill: {} }, today: "2026-03-01" } },
    ];
    const encoded = encodeLiveBatch(editorItems);
    expect(encoded.sharedFields).toHaveLength(baseFields.length + 2);

    const editorRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders(),
      body: JSON.stringify(encoded),
    });
    expect(editorRes.status).toBe(200);
    const editorLines = new Map(
      (await editorRes.text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: string; status: number; body: { results?: { main?: { rows: unknown[][] } } } })
        .map((item) => [item.id, item]),
    );
    expect(editorLines.get("e1")!.body.results?.main?.rows).toEqual([[500]]);
    expect(editorLines.get("e2")!.body.results?.main?.rows).toEqual([[125]]);

    // A viewer sending shared forged fields still runs against the saved report's fields only.
    const viewerHeaders = await viewLink(ctx);
    const forgedFields = baseFields.map((f) => (f.id === "revenue" ? { ...f, sourceName: "secret_margin" } : f));
    const viewerEncoded = encodeLiveBatch([
      { id: "v1", request: { kind: "widget", dataSourceId: "ds_bq", sourceRevision: "", widgetId: ctx.scorecardWidget.id, widget: sc1, fields: forgedFields, interaction: { filters: {}, drill: {} }, today: "2026-03-01" } },
      { id: "v2", request: { kind: "widget", dataSourceId: "ds_bq", sourceRevision: "", widgetId: ctx.barWidget.id, widget: sc2, fields: forgedFields, interaction: { filters: {}, drill: {} }, today: "2026-03-01" } },
    ]);
    const viewerRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders(viewerHeaders),
      body: JSON.stringify(viewerEncoded),
    });
    expect(viewerRes.status).toBe(200);
    const viewerLines = new Map(
      (await viewerRes.text())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: string; status: number; body: { results?: { main?: { rows: unknown[][] } } } })
        .map((item) => [item.id, item]),
    );
    expect(viewerLines.get("v1")!.body.results?.main?.rows).toEqual([[650]]);

    const badRequest = { kind: "widget", dataSourceId: "ds_bq", widget: sc1, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };
    for (const badBody of [
      { sharedFields: baseFields, requests: [{ id: "bad1", request: badRequest, fieldRefs: [999] }] },
      { sharedFields: "not-an-array", requests: [{ id: "bad2", request: badRequest, fieldRefs: [0] }] },
    ]) {
      const badRes = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
        method: "POST",
        headers: ctx.authHeaders(),
        body: JSON.stringify(badBody),
      });
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toMatchObject({ status: "error", code: "invalid_spec" });
    }
  });

  it("gzips /live/batch with per-line sync flush so cached items stream before slow siblings finish", async () => {
    const starts = holdable("startQuery");
    const ctx = await setupServer({ wrapApi: starts.wrap });
    await bind(ctx, { freshnessSeconds: 900 });
    const fastReq = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: ctx.scorecardWidget, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };
    const slowReq = { kind: "widget" as const, dataSourceId: "ds_bq", sourceRevision: "", widget: ctx.barWidget, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };
    expect((await query(ctx, fastReq)).status).toBe(200);

    starts.state.hold = true;
    const res = await ctx.server.request(`/api/reports/${ctx.reportId}/live/batch`, {
      method: "POST",
      headers: ctx.authHeaders({ "accept-encoding": "gzip" }),
      body: JSON.stringify({ requests: [{ id: "fast", request: fastReq }, { id: "slow", request: slowReq }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(res.headers.get("vary")).toBe("accept-encoding");

    const reader = res.body!.pipeThrough(new DecompressionStream("gzip")).getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    type BatchLine = { id: string; status: number; body: { cached?: boolean; results?: { main?: { rows: unknown[][] } } } };
    const nextLine = async (): Promise<BatchLine | null> => {
      const nl = buffer.indexOf("\n");
      if (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        return JSON.parse(line) as BatchLine;
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
      return nextLine();
    };

    await starts.waitUntilHeld();
    // Cached item arrives through the gzip stream while the uncached bar chart is still blocked.
    const first = await nextLine();
    expect(first).toMatchObject({ id: "fast", status: 200, body: { cached: true, results: { main: { rows: [[650]] } } } });

    starts.release();
    const second = await nextLine();
    expect(second).toMatchObject({ id: "slow", status: 200, body: { cached: false } });
    expect(await nextLine()).toBeNull();
  });
});
