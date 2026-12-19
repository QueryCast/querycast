/** Local sources: an editor's drafts are answered from data recorded for the source, a view link only as the saved report shows. */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { typedTableSql } from "../../src/data/cast";
import { textTableToParquet } from "../../src/data/textParquet";
import { createEmptyReport } from "../../src/document/factory";
import type { DataSource, DataWidget, Field, Report } from "../../src/document/types";
import { createReportStore } from "../reports/store";
import { DEFAULT_WORKSPACE_ID } from "../db/schema";
import { silentLogger } from "../log";
import { startTestServer, type TestServer } from "../test/harness";
import { createSnapshotEngine } from "./engine";
import { detectFields } from "./profile";

const SHARE_HEADER = "x-querycast-share-token";
const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const json = (method: string, body: unknown, headers: Record<string, string>): RequestInit => ({
  method,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

const field = (id: string, type: Field["type"], role: Field["role"] = "dimension"): Field => ({ id, name: id, sourceName: id, type, role });
const FIELDS = [field("region", "text"), field("person", "text"), field("salary", "number", "metric"), field("started", "date")];
const ROWS = [
  ["EMEA", "Ada", "100.5", "2024-01-15"],
  ["EMEA", "Grace", "200", "2024-01-20 09:30:00"],
  ["APAC", "Alan", "50", "2024-03-02"],
];
const parquet = (rows = ROWS) => textTableToParquet({ columns: FIELDS.map((f) => f.sourceName), rows });

function widget(id: string, type: DataWidget["type"], query: Partial<DataWidget["query"]>): DataWidget {
  return {
    id,
    type,
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 4, h: 4 },
    query: { dimensions: [], metrics: [], filters: [], sort: [], ...query } as DataWidget["query"],
    style: {},
  };
}

function payroll(hash: string): Report {
  const report = createEmptyReport("Payroll");
  const source: DataSource = {
    id: "ds",
    name: "Payroll",
    kind: "csv",
    fileName: "payroll.csv",
    rowCount: ROWS.length,
    fields: FIELDS,
    snapshot: { hash, rowCount: ROWS.length, createdAt: "2026-12-01T00:00:00.000Z" },
  };
  report.dataSources.push(source);
  report.pages[0]!.widgets.push(
    widget("by_month", "line", { dimensions: [{ fieldId: "started", granularity: "month" }], metrics: [{ fieldId: "salary", agg: "sum" }] }),
    widget("by_region", "bar", { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "salary", agg: "sum" }] }),
    widget("pick_region", "dropdown", { dimensions: [{ fieldId: "region" }] }),
  );
  return report;
}

async function shared(report?: (hash: string) => Report, options?: Parameters<typeof startTestServer>[0]) {
  const server = await startTestServer({
    ...options,
    settings: { auth: "accounts", allowedEmails: ["ada@example.com"], ...options?.settings },
  });
  open.push(server);
  const { cookie } = await server.signIn("ada@example.com");
  const bytes = parquet();
  const hash = sha256(bytes);
  await server.blobs.put({ workspaceId: DEFAULT_WORKSPACE_ID, sha256: hash }, bytes);
  await server.database.db
    .insertInto("blobs")
    .values({ workspace_id: DEFAULT_WORKSPACE_ID, sha256: hash, size: bytes.byteLength, kind: "snapshot", created_at: new Date().toISOString() })
    .execute();
  const created = await createReportStore(server.database.db, { blobs: server.blobs, workspaceId: DEFAULT_WORKSPACE_ID }).create((report ?? payroll)(hash));
  const link = await server.request(`/api/reports/${created.id}/links`, json("POST", { label: "Board", role: "view" }, { cookie }));
  const { token } = (await link.json()) as { token: string };
  const viewer = { [SHARE_HEADER]: token };
  const ask = async (body: Record<string, unknown>, headers: Record<string, string> = viewer) => {
    const res = await server.request(
      `/api/reports/${created.id}/live/query`,
      json("POST", { dataSourceId: "ds", sourceRevision: "", interaction: { filters: {}, drill: {} }, ...body }, { origin: "http://querycast.test", "x-requested-with": "QueryCast", ...headers }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { server, ask, cookie, hash, viewer, reportId: created.id };
}

const REGION_IS = (value: string) => ({
  pick_region: { dataSourceId: "ds", sourceWidgetId: "pick_region", clause: { kind: "in", dimension: { fieldId: "region" }, values: [value] } },
});

describe("a view link on a local source", () => {
  it("gets a chart's result, filtered by its controls, with the browser engine's values", async () => {
    const { ask } = await shared();
    const byMonth = await ask({ kind: "widget", widgetId: "by_month" });
    expect(byMonth.status, JSON.stringify(byMonth.body)).toBe(200);
    expect(byMonth.body.results.main.rows).toEqual([["2024-01-01", 300.5], ["2024-03-01", 50]]);
    const filtered = await ask({ kind: "widget", widgetId: "by_month", interaction: { filters: REGION_IS("APAC"), drill: {} } });
    expect(filtered.body.results.main.rows).toEqual([["2024-03-01", 50]]);
    const options = await ask({ kind: "controlOptions", widgetId: "pick_region", filters: {} });
    expect(options.body.result.rows).toEqual([["EMEA", 2], ["APAC", 1]]);
  });

  it("ignores a widget it sends, and refuses fields the report never shows", async () => {
    const { ask } = await shared();
    const people = widget("by_region", "table", { dimensions: [{ fieldId: "person" }], metrics: [{ fieldId: "salary", agg: "sum" }] });
    const forged = await ask({ kind: "widget", widgetId: "by_region", widget: people, fields: FIELDS });
    expect(forged.body.results.main.rows).toEqual([["EMEA", 300.5], ["APAC", 50]]);
    for (const body of [
      { kind: "distinctValues", dimension: { fieldId: "person" } },
      { kind: "optionsSearch", widgetId: "pick_region", dimension: { fieldId: "person" }, search: "" },
      { kind: "widget", widgetId: "by_region", interaction: { filters: { x: { dataSourceId: "ds", clause: { kind: "in", dimension: { fieldId: "person" }, values: ["Ada"] } } }, drill: {} } },
    ]) {
      const refused = await ask(body);
      expect(refused.status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(refused.body)).not.toContain("Ada");
    }
  });

  it("filters dates only as finely as the report does, unless it has a date range control", async () => {
    const started = (kind: string, rest: object, granularity?: string) => ({
      x: { dataSourceId: "ds", clause: { kind, dimension: { fieldId: "started", ...(granularity && { granularity }) }, ...rest } },
    });
    const oneDay = { from: "2024-01-05", to: "2024-01-05" };
    const { ask } = await shared();
    const total = (filters: object) => ask({ kind: "widget", widgetId: "by_region", interaction: { filters, drill: {} } });
    const january = await total(started("in", { values: ["2024-01-01"] }, "month"));
    expect(january.body.results.main.rows).toEqual([["EMEA", 300.5]]);
    for (const finer of [
      started("in", { values: ["2024-01-05"] }, "day"),
      started("in", { values: ["2024-01-05"] }),
      started("contains", { text: "2024-01-05" }),
      started("range", oneDay),
      started("range", oneDay, "month"),
    ]) {
      expect((await total(finer)).status, JSON.stringify(finer)).toBe(400);
    }

    const withControl = await shared((hash) => {
      const report = payroll(hash);
      report.pages[0]!.widgets.push(widget("dates", "daterange", { dimensions: [{ fieldId: "started" }] }));
      return report;
    });
    const day = await withControl.ask({ kind: "widget", widgetId: "by_region", interaction: { filters: started("range", oneDay), drill: {} } });
    expect(day.status, JSON.stringify(day.body)).toBe(200);
  });

  it("draws a histogram and box plot, but never filters by their raw values", async () => {
    const { ask } = await shared((hash) => {
      const report = payroll(hash);
      report.pages[0]!.widgets.push(
        widget("pay_spread", "histogram", { dimensions: [{ fieldId: "salary" }, { fieldId: "region" }] }),
        // The editor offers no drill on these charts, but an imported report can hold one.
        { ...widget("pay_box", "boxplot", { dimensions: [{ fieldId: "region" }, { fieldId: "salary" }] }), drill: { hierarchy: [{ fieldId: "salary" }, { fieldId: "region" }] } },
        { ...widget("pay_total", "scorecard", { metrics: [{ fieldId: "salary", agg: "sum" }] }), drill: { hierarchy: [{ fieldId: "region" }, { fieldId: "salary" }] } },
        { ...widget("pay_pick", "dropdown", { dimensions: [{ fieldId: "region" }] }), drill: { hierarchy: [{ fieldId: "region" }, { fieldId: "salary" }] } },
      );
      return report;
    });
    const filter = (clause: object) => ({ x: { dataSourceId: "ds", sourceWidgetId: "pay_spread", clause } });
    const spread = await ask({ kind: "widget", widgetId: "pay_spread" });
    expect(spread.status, JSON.stringify(spread.body)).toBe(200);
    expect(spread.body.results.main.rows.length).toBeGreaterThan(0);
    const box = await ask({ kind: "widget", widgetId: "pay_box" });
    expect(box.status).toBe(200);
    const drilled = await ask({ kind: "widget", widgetId: "pay_box", interaction: { filters: {}, drill: { pay_box: [200] } } });
    expect(drilled.body.results.main.rows).toEqual(box.body.results.main.rows);
    for (const clause of [
      { kind: "range", dimension: { fieldId: "salary" }, from: 100, to: 101, toExclusive: true },
      { kind: "in", dimension: { fieldId: "salary" }, values: [200] },
    ]) {
      const probe = await ask({ kind: "widget", widgetId: "by_region", interaction: { filters: filter(clause), drill: {} } });
      expect(probe.status, JSON.stringify(clause)).toBe(400);
    }
    const byBreakdown = await ask({
      kind: "widget",
      widgetId: "by_region",
      interaction: { filters: filter({ kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] }), drill: {} },
    });
    expect(byBreakdown.body.results.main.rows).toEqual([["APAC", 50]]);
  });

  it("keeps answering after a sheet loses a column", async () => {
    const { ask } = await shared((hash) => {
      const report = payroll(hash);
      report.dataSources[0]!.fields = [...FIELDS, field("bonus", "number", "metric")];
      return report;
    });
    expect((await ask({ kind: "widget", widgetId: "by_region" })).body.results.main.rows).toEqual([["EMEA", 300.5], ["APAC", 50]]);
  });

  it("reads only a data snapshot stored for its own workspace", async () => {
    const unknown = await shared(() => payroll("a".repeat(64)));
    expect((await unknown.ask({ kind: "widget", widgetId: "by_region" })).status).toBe(404);
  });

  it("can't see rows, detected fields or distinct values, pick another data snapshot, or read an older version", async () => {
    const { server, ask, reportId, viewer, hash } = await shared();
    for (const path of ["profile", "cardinalities", "sample", "fields"]) {
      const res = await server.request(
        `/api/reports/${reportId}/sources/ds/${path}`,
        json("POST", { fields: FIELDS, column: "person", fieldIds: ["person"], snapshot: hash }, { origin: "http://querycast.test", "x-requested-with": "QueryCast", ...viewer }),
      );
      expect(res.status, path).toBe(403);
    }
    const draft = { fields: [field("region", "text"), { ...field("salary", "text"), sourceName: "person" }], snapshot: "b".repeat(64), versionId: "nope" };
    const answer = await ask({ kind: "widget", widgetId: "by_region", ...draft });
    expect(answer.body.results.main.rows).toEqual([["EMEA", 300.5], ["APAC", 50]]);
  });
});

describe("an editor on a local source", () => {
  it("gets answers for an unsaved chart with unsaved field types, but only from data recorded for the source", async () => {
    const { server, ask, cookie, hash, reportId } = await shared();
    const other = parquet([["SECRET", "Eve", "1", "2024-01-01"]]);
    const otherHash = sha256(other);
    await server.blobs.put({ workspaceId: DEFAULT_WORKSPACE_ID, sha256: otherHash }, other);
    const blob = { workspace_id: DEFAULT_WORKSPACE_ID, sha256: otherHash, size: other.byteLength, kind: "snapshot" as const, created_at: new Date().toISOString() };
    await server.database.db.insertInto("blobs").values(blob).execute();
    const draft = {
      kind: "widget",
      widget: widget("draft", "bar", { dimensions: [{ fieldId: "person" }], metrics: [{ fieldId: "salary", agg: "count_distinct" }] }),
      fields: [field("person", "text"), field("salary", "text")],
    };
    const mine = await ask({ ...draft, snapshot: otherHash }, { cookie });
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(mine.body.results.main.rows.map((row: unknown[]) => row[0]).sort()).toEqual(["Ada", "Alan", "Grace"]);

    // Recorded for this source, as an upload the saved report doesn't name yet: the draft picks which of the two it shows.
    const file = { workspace_id: DEFAULT_WORKSPACE_ID, report_id: reportId, file_id: "ds", name: "new", type: "application/vnd.apache.parquet", size: 1, sha256: otherHash, created_at: "" };
    await server.database.db.insertInto("report_files").values(file).execute();
    expect((await ask({ ...draft, snapshot: otherHash }, { cookie })).body.results.main.rows).toEqual([["Eve", 1]]);
    expect((await ask({ ...draft, snapshot: hash }, { cookie })).body.results.main.rows).toHaveLength(3);
  });

  it("can't reach another report's data through an edit link by naming it", async () => {
    const { server, hash: otherHash, reportId: otherId, cookie } = await shared();
    const owner = { cookie };
    const mine = await server.request("/api/reports", { method: "POST", headers: owner, body: JSON.stringify(createEmptyReport("Shared")) });
    const { id } = (await mine.json()) as { id: string };
    const link = (await (await server.request(`/api/reports/${id}/links`, json("POST", { label: "Edit", role: "edit" }, owner))).json()) as { token: string };
    const bea = await server.signIn("bea@example.com");
    expect((await server.request("/api/share/join", { method: "POST", headers: { ...bea, [SHARE_HEADER]: link.token } })).status).toBe(200);

    const save = async (headers: Record<string, string>, rev: number) =>
      (await server.request(`/api/reports/${id}?baseRev=${rev}`, { method: "PUT", headers, body: JSON.stringify({ ...payroll(otherHash), id, name: "Shared" }) })).status;
    const ask = (reportId: string, headers: Record<string, string>) =>
      server.request(
        `/api/reports/${reportId}/live/query`,
        json("POST", { dataSourceId: "ds", sourceRevision: "", interaction: { filters: {}, drill: {} }, kind: "widget", widget: payroll(otherHash).pages[0]!.widgets[1], fields: FIELDS }, { origin: "http://querycast.test", "x-requested-with": "QueryCast", ...headers }),
      );
    const refused = async () => {
      expect((await ask(id, bea)).status).toBe(404);
      expect((await server.request(`/api/blobs/${otherHash}?report=${id}`, { headers: bea })).status).toBe(404);
    };
    expect(await save(bea, 1)).toBe(200);
    await refused();
    const attach = { sha256: otherHash, name: "ds.parquet", type: "application/vnd.apache.parquet" };
    expect((await server.request(`/api/reports/${id}/files/ds`, json("PUT", attach, bea))).status).toBe(409);
    await refused();
    // The owner's next save carries the same JSON, and a version keeps it.
    expect(await save(owner, 2)).toBe(200);
    await server.request(`/api/reports/${id}/close`, { method: "POST", headers: owner });
    await refused();
    const copy = (await (await server.request(`/api/reports/${id}/copy`, { method: "POST", headers: owner })).json()) as { id: string };
    expect((await ask(copy.id, owner)).status).toBe(404);
    const duplicate = (await (await server.request(`/api/reports/${id}/duplicate`, { method: "POST", headers: owner })).json()) as { id: string };
    expect((await ask(duplicate.id, owner)).status).toBe(404);
    // Copies of a report that does have the data keep it.
    const real = (await (await server.request(`/api/reports/${otherId}/duplicate`, { method: "POST", headers: owner })).json()) as { id: string };
    expect((await ask(real.id, owner)).status).toBe(200);
  });

  it("sees a preview, parse failures, detected fields and a sample", async () => {
    const { server, cookie, reportId } = await shared();
    const post = async (path: string, body: object) => {
      const res = await server.request(`/api/reports/${reportId}/sources/ds/${path}`, json("POST", body, { origin: "http://querycast.test", "x-requested-with": "QueryCast", cookie }));
      return (await res.json()) as Record<string, any>;
    };
    const profile = await post("profile", { fields: [field("region", "text"), { ...field("person", "number"), id: "as_number" }, field("gone", "number")] });
    expect(profile.preview.rows).toHaveLength(3);
    expect(profile.parseStats).toEqual({
      region: { nonNullRaw: 3, nonNullTyped: 3 },
      as_number: { nonNullRaw: 3, nonNullTyped: 0 },
      gone: { nonNullRaw: 0, nonNullTyped: 0 },
    });
    expect((await post("fields", {})).fields.map((f: Field) => [f.sourceName, f.type])).toEqual([["region", "text"], ["person", "text"], ["salary", "number"], ["started", "date"]]);
    expect(await post("sample", { column: "salary" })).toEqual({ values: ["100.5", "200", "50"] });
    expect(await post("cardinalities", { fields: FIELDS, fieldIds: ["region"] })).toEqual({ counts: { region: 2 } });
  });

  it("returns 400 invalid_spec without logging an error when a draft chart fails to compile", async () => {
    const logLines: string[] = [];
    const { ask, cookie } = await shared(undefined, { logLines });
    const bad = widget("bad", "bar", { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "salary", agg: "nope" as never }] });
    const res = await ask({ kind: "widget", widget: bad }, { cookie });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ status: "error", code: "invalid_spec" });
    expect(logLines.filter((line) => line.includes("ERROR"))).toEqual([]);
  });

  it("limits query and poll requests per signed-in person and per view link before expensive work, while leaving cancels and other callers alone", async () => {
    const { server, cookie, viewer, reportId } = await shared(undefined, {
      settings: { allowedEmails: ["ada@example.com", "grace@example.com"] },
      queryRequestLimits: { capacity: 2, refillPerSecond: 1, maxInFlight: 2 },
    });
    const { cookie: otherCookie } = await server.signIn("grace@example.com");
    const headers = (auth: Record<string, string>) => ({ origin: "http://querycast.test", "x-requested-with": "QueryCast", ...auth });
    const post = (id: string, body: unknown, auth: Record<string, string>) =>
      server.request(`/api/reports/${id}/live/query`, json("POST", body, headers(auth)));

    // View link spends its budget on 404s for another report and invalid requests, then gets 429 with retry-after.
    expect((await post("missing-report", { dataSourceId: "ds" }, viewer)).status).toBe(404);
    expect((await server.request(`/api/reports/${reportId}/live/jobs/missing`, { headers: headers(viewer) })).status).toBe(404);
    const limited = await post("missing-report", { dataSourceId: "ds" }, viewer);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(await limited.json()).toMatchObject({ status: "error", code: "rate_limited" });

    // A second blocked retry (including HEAD polls and chunked bodies) is refused without reading the body; cancels and other callers still work.
    let bodyReads = 0;
    const unreadStream = () =>
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            bodyReads += 1;
            controller.enqueue(new TextEncoder().encode("{}"));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
    const blockedChunked = await server.request(`/api/reports/${reportId}/live/query`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers(viewer) },
      body: unreadStream(),
    });
    expect(blockedChunked.status).toBe(429);
    expect(bodyReads).toBe(0);
    expect((await server.request(`/api/reports/${reportId}/live/jobs/missing`, { method: "HEAD", headers: headers(viewer) })).status).toBe(429);
    expect((await server.request(`/api/reports/${reportId}/live/jobs/missing`, { method: "DELETE", headers: headers(viewer) })).status).toBe(204);
    const okWidget = widget("ok", "bar", { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "salary", agg: "sum" }] });
    expect((await post(reportId, { dataSourceId: "ds", kind: "widget", widgetId: "by_region", widget: okWidget }, { cookie })).status).toBe(200);
    expect((await post(reportId, { dataSourceId: "ds", kind: "widget", widgetId: "by_region", widget: okWidget }, { cookie: otherCookie })).status).toBe(200);

    // Signed-in user hits their own limit; appending changing unrelated cookies still hits the pre-auth cool-down without a session lookup.
    expect((await post(reportId, { dataSourceId: "ds" }, { cookie })).status).toBe(400);
    expect((await post(reportId, { dataSourceId: "ds" }, { cookie })).status).toBe(429);
    let sessionLookups = 0;
    const origGetSession = server.auth!.api.getSession.bind(server.auth!.api);
    server.auth!.api.getSession = ((...args: Parameters<typeof origGetSession>) => {
      sessionLookups += 1;
      return origGetSession(...args);
    }) as typeof origGetSession;
    try {
      const withExtraCookie = await server.request(`/api/reports/${reportId}/live/query`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers({ cookie: `__Host-querycast.session_token=dummy; probe=1; ${cookie}; other=2` }) },
        body: unreadStream(),
      });
      expect(withExtraCookie.status).toBe(429);
      const eq = cookie.indexOf("=");
      const encodedCookie = `${cookie.slice(0, eq + 1)}%${cookie.charCodeAt(eq + 1).toString(16).padStart(2, "0")}${cookie.slice(eq + 2)}`;
      const withEncodedCookie = await server.request(`/api/reports/${reportId}/live/query`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers({ cookie: encodedCookie }) },
        body: unreadStream(),
      });
      expect(withEncodedCookie.status).toBe(429);
      expect(sessionLookups).toBe(0);
      expect(bodyReads).toBe(0);
    } finally {
      server.auth!.api.getSession = origGetSession;
    }
    expect((await post(reportId, { dataSourceId: "ds", kind: "widget", widgetId: "by_region", widget: okWidget }, { cookie: otherCookie })).status).toBe(200);

    // After the cool-down and refill window, HEAD polls also spend budget and are limited.
    server.advanceSeconds(1);
    expect((await server.request(`/api/reports/${reportId}/live/jobs/missing`, { method: "HEAD", headers: headers(viewer) })).status).toBe(404);
    expect((await server.request(`/api/reports/${reportId}/live/jobs/missing`, { method: "HEAD", headers: headers(viewer) })).status).toBe(429);

    server.advanceSeconds(2);
    expect((await post(reportId, { dataSourceId: "ds", kind: "widget", widgetId: "by_region" }, viewer)).status).toBe(200);
  });
});

describe("the snapshot engine", () => {
  it("reads nothing but its tables, and rebuilds one that was evicted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "querycast-engine-"));
    const secret = join(dir, "..", `${sha256(new TextEncoder().encode(dir))}.csv`);
    await writeFile(secret, "a\n1\n");
    const engine = createSnapshotEngine({ dir, memoryMb: 256, diskMb: 0, log: silentLogger });
    let downloads = 0;
    const table = (key: string) => ({
      key,
      rawTable: "raw_snapshot",
      columns: [],
      createSql: typedTableSql({ id: "snapshot", fields: FIELDS }),
      snapshot: {
        key: `raw ${key}`,
        workspaceId: "w",
        download: async (path: string) => {
          downloads += 1;
          await writeFile(path, parquet());
          return true;
        },
      },
    });
    const count = async (key: string) => (await engine.query(table(key), 'SELECT count(*) AS n FROM "ds_snapshot"').result).rows;
    try {
      expect(await Promise.all([count("a"), count("a")])).toEqual([[[3]], [[3]]]);
      expect(downloads).toBe(1);
      expect(await count("b")).toEqual([[3]]);
      expect(await count("a")).toEqual([[3]]);
      expect(downloads).toBe(3);
      await expect(engine.query(table("a"), `SELECT * FROM read_csv('${secret}')`).result).rejects.toThrow(/disabled/);
      await expect(engine.query(table("a"), "SET enable_external_access = true").result).rejects.toThrow();
    } finally {
      await engine.close();
      rmSync(secret, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes when idle, and answers again from the files it kept", async () => {
    const dir = mkdtempSync(join(tmpdir(), "querycast-engine-"));
    const engine = createSnapshotEngine({ dir, memoryMb: 256, diskMb: 100, log: { ...silentLogger, debug: (message) => message.startsWith("closed") && closed.resolve() }, idleMs: 1 });
    let closed = Promise.withResolvers<void>();
    let downloads = 0;
    const download = async (path: string) => {
      downloads += 1;
      await writeFile(path, parquet());
      return true;
    };
    const table = { key: "typed", rawTable: "raw_snapshot", columns: [], createSql: typedTableSql({ id: "snapshot", fields: FIELDS }), snapshot: { key: "raw", workspaceId: "w", download } };
    const countThenIdle = async () => {
      closed = Promise.withResolvers();
      const { rows } = await engine.query(table, 'SELECT count(*) FROM "ds_snapshot"').result;
      await closed.promise;
      return rows;
    };
    const tableFile = async () => join(dir, "tables", (await readdir(join(dir, "tables"))).find((name) => name.endsWith(".duckdb"))!);
    try {
      expect(await countThenIdle()).toEqual([[3]]);
      const first = await tableFile();
      expect(await countThenIdle()).toEqual([[3]]);
      expect(await tableFile()).toBe(first);
      // An instance still open would go on reading the deleted file.
      await rm(first);
      expect(await countThenIdle()).toEqual([[3]]);
      expect(await tableFile()).not.toBe(first);
      expect(downloads).toBe(1);
    } finally {
      await engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets nobody hold up the rest: one workspace's slow statements and full waiting share leave room for other workspaces and file access, a cancelled statement leaves the queue, and a build that takes too long is refused for good, and a stalled download gives way", async () => {
    const dir = mkdtempSync(join(tmpdir(), "querycast-engine-"));
    const engine = createSnapshotEngine({
      dir,
      memoryMb: 256,
      diskMb: 100,
      log: silentLogger,
      buildTimeoutMs: 1_500,
      maxRunningPerWorkspace: 2,
      maxWaitingPerWorkspace: 2,
    });
    const ENDLESS = "SELECT count(*) FROM range(1000000000000) a(x) WHERE x % 7 = 3";
    let downloads = 0;
    const table = (key: string, createSql = typedTableSql({ id: "snapshot", fields: FIELDS }), workspaceId = "w") => ({
      key,
      rawTable: "raw_snapshot",
      columns: [],
      createSql,
      snapshot: {
        key: `raw ${key}`,
        workspaceId,
        download: async (path: string) => {
          downloads += 1;
          await writeFile(path, parquet());
          return true;
        },
      },
    });
    try {
      await Promise.all(["w", "w2", "w3", "w4"].map((ws) => engine.query(table(`t-${ws}`, undefined, ws), "SELECT 1").result));
      // One workspace fills both its running slots (2) and its waiting slots (2); a 5th gets busy while another workspace still runs.
      const own = Array.from({ length: 4 }, () => engine.query(table("t-w", undefined, "w"), ENDLESS));
      await expect(engine.query(table("t-w", undefined, "w"), "SELECT 1").result).rejects.toMatchObject({ kind: "busy" });
      expect((await engine.query(table("t-w2", undefined, "w2"), 'SELECT count(*) FROM "ds_snapshot"').result).rows).toEqual([[3]]);
      // Fill all 8 connections across workspaces: file access still responds and a cancelled waiting query leaves the queue.
      const rest = ["w2", "w3", "w4"].flatMap((ws) => Array.from({ length: 2 }, () => engine.query(table(`t-${ws}`, undefined, ws), ENDLESS)));
      await Promise.all(Array.from({ length: 20 }, () => stat(dir).then(() => readdir(dir))));
      const allBusy = [...own, ...rest];
      const settled = Promise.allSettled(allBusy.map((query) => query.result));
      const waiting = engine.query(table("t-w2", undefined, "w2"), "SELECT 1");
      setTimeout(() => waiting.cancel(), 50);
      await expect(waiting.result).rejects.toMatchObject({ kind: "cancelled" });
      for (const query of allBusy) query.cancel();
      expect((await settled).map((result) => result.status)).toEqual(Array(allBusy.length).fill("rejected"));

      downloads = 0;
      const huge = table("huge", `CREATE TABLE "ds_snapshot" AS ${ENDLESS}`);
      for (let attempt = 0; attempt < 2; attempt++) await expect(engine.query(huge, "SELECT 1").result).rejects.toMatchObject({ kind: "too-large" });
      // Another set of field types on the same snapshot still builds and runs.
      const other = { ...huge, key: "other types", createSql: typedTableSql({ id: "snapshot", fields: FIELDS }) };
      expect((await engine.query(other, 'SELECT count(*) FROM "ds_snapshot"').result).rows).toEqual([[3]]);
      expect(downloads).toBe(1);

      const wide = 'SELECT 1 AS __result_row, 2 AS "row", repeat(\'x\', 1000000) || i AS text FROM range(50) r(i)';
      await expect(engine.query(table("a"), wide).result).rejects.toMatchObject({ kind: "result-too-large" });
      expect((await engine.query(table("a"), "SELECT 1").result).rows).toEqual([[1]]);

      const sampled = {
        key: "raw sampled",
        workspaceId: "w",
        download: async (path: string) => {
          const longPath = `https://storage.example.com/${"a".repeat(120)}`;
          const bytes = textTableToParquet({
            columns: ["spaced_text", "padded_num", "signed_img", "signed_page"],
            rows: [
              [`42${" ".repeat(120)}units`, `${" ".repeat(120)}42${" ".repeat(120)}`, `${longPath}/photo.png?sig=${"b".repeat(200)}`, `${longPath}/page?file=photo.png&sig=${"b".repeat(200)}`],
            ],
          });
          await writeFile(path, bytes);
          return true;
        },
      };
      const detected = await detectFields((sql) => engine.queryRaw(sampled, sql).result);
      expect(detected.fields.map((f) => [f.sourceName, f.type, f.semantic])).toEqual([
        ["spaced_text", "text", undefined],
        ["padded_num", "number", undefined],
        ["signed_img", "text", "image"],
        ["signed_page", "text", "url"],
      ]);

      const stalled = engine.query({ ...table("stalled"), snapshot: { key: "raw stalled", workspaceId: "w", download: () => new Promise(() => undefined) } }, "SELECT 1");
      const behind = engine.query(table("b"), "SELECT 1");
      await expect(stalled.result).rejects.toMatchObject({ kind: "busy" });
      expect((await behind.result).rows).toEqual([[1]]);
    } finally {
      await engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
