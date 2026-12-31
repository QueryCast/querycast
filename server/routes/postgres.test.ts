import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { serializeReport } from "../../src/document/serialize";
import type { DataSource, DataWidget, Field, FilterClause, QuerySpec, Report } from "../../src/document/types";
import { buildBoxplotQuery } from "../../src/query/boxplotQuery";
import { postgresDialect, postgresTablePath } from "../../src/query/dialect";
import { buildHistogramQuery } from "../../src/query/histogramQuery";
import { liveQuerySchemaSignature } from "../../src/query/liveProtocol";
import type { SqlSource } from "../../src/query/sql";
import { restoreReport, suspendAccount, takeDownReport } from "../abuseCommands";
import { createAesGcmCipher } from "../google/credentials";
import { SHARE_TOKEN_HEADER } from "../links/store";
import { ConnectionError } from "../live/connectionError";
import { createPostgresPools, type PostgresPools } from "../postgres/client";
import { ORIGIN, startTestServer, testDatabaseUrl, type TestServer } from "../test/harness";

const SOURCE_SCHEMA = "querycast_test_source";
const sourceUrl = testDatabaseUrl()?.startsWith("postgres") ? testDatabaseUrl() : null;

const open: { server: TestServer; pools: PostgresPools }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map(async ({ server, pools }) => {
    await server.close();
    await pools.close();
  }));
});

const headers = (extra: Record<string, string> = {}) => ({
  origin: ORIGIN,
  "x-requested-with": "QueryCast",
  "content-type": "application/json",
  ...extra,
});

async function startServer(privateNetworks: "allow" | "deny", workspaces: "shared" | "personal" = "shared") {
  const pools = createPostgresPools({ privateNetworks });
  const server = await startTestServer({
    settings: { auth: "accounts", workspaces, allowedDomains: ["example.com"] },
    postgres: { cipher: createAesGcmCipher(new Uint8Array(randomBytes(32))), pools },
  });
  open.push({ server, pools });
  const ada = headers(await server.signIn("ada@example.com"));
  return { server, pools, ada };
}

describe("PostgreSQL connections", () => {
  it("answer 404 when the server has no credentials key", async () => {
    const server = await startTestServer({ settings: { auth: "accounts", allowedDomains: ["example.com"] } });
    try {
      const ada = headers(await server.signIn("ada@example.com"));
      expect((await server.request("/api/postgres/connections", { headers: ada })).status).toBe(404);
      expect((await server.request("/api/reports/r1/live-bindings", { headers: ada })).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("refuse private and metadata addresses before connecting when private networks are denied", async () => {
    const { server, ada } = await startServer("deny");
    const connect = (host: string) =>
      server.request("/api/postgres/connections", {
        method: "POST",
        headers: ada,
        body: JSON.stringify({ host, port: 5432, database: "app", user: "reader", password: "pw", sslmode: "disable" }),
      });
    const privateRes = await connect("127.0.0.1");
    expect(privateRes.status).toBe(502);
    expect(await privateRes.json()).toMatchObject({ code: "blocked_host", error: expect.stringMatching(/private network/) });
    expect(await (await connect("169.254.169.254")).json()).toMatchObject({ code: "blocked_host" });
    const list = (await (await server.request("/api/postgres/connections", { headers: ada })).json()) as { connections: unknown[]; privateNetworks: string };
    expect(list).toEqual({ connections: [], privateNetworks: "deny" });
  });
});

const ROWS = [
  ["2026-01-10", "APAC", 100, 15, true, "2026-01-10 08:30:00+00"],
  ["2026-01-15", "EMEA", 200, 40, true, "2026-01-15 23:59:59.5+00"],
  ["2026-02-05", "EMEA", 50, 10, false, "2026-02-05 00:00:00+00"],
  ["2026-02-20", "AMER", 300, 60, true, "2026-02-20 12:00:00+00"],
];

async function admin<T>(use: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: sourceUrl! });
  await client.connect();
  try {
    return await use(client);
  } finally {
    await client.end();
  }
}

function withSslmode(url: string): string {
  const parsed = new URL(url);
  if (!parsed.searchParams.has("sslmode")) parsed.searchParams.set("sslmode", "disable");
  return parsed.toString();
}

describe.skipIf(!sourceUrl)("PostgreSQL as a live source, against a real database", () => {
  beforeAll(async () => {
    await admin(async (client) => {
      await client.query(`DROP SCHEMA IF EXISTS ${SOURCE_SCHEMA} CASCADE`);
      await client.query(`CREATE SCHEMA ${SOURCE_SCHEMA}`);
      await client.query(
        `CREATE TABLE ${SOURCE_SCHEMA}.orders (order_date date, region text, revenue numeric(12, 2), secret_margin double precision, active boolean, placed_at timestamptz, tags text[])`,
      );
      for (const row of ROWS) {
        await client.query(`INSERT INTO ${SOURCE_SCHEMA}.orders VALUES ($1, $2, $3, $4, $5, $6, '{}')`, row);
      }
      await client.query(`CREATE VIEW ${SOURCE_SCHEMA}.region_totals AS SELECT region, sum(revenue) AS revenue FROM ${SOURCE_SCHEMA}.orders GROUP BY region`);
    });
  });
  afterAll(async () => {
    await admin((client) => client.query(`DROP SCHEMA IF EXISTS ${SOURCE_SCHEMA} CASCADE`));
  });

  it("connects, binds a table, answers charts, controls and filters, caches until a refresh, and keeps viewers to the saved report", async () => {
    const { server, ada } = await startServer("allow", "personal");

    const connectRes = await server.request("/api/postgres/connections", {
      method: "POST",
      headers: ada,
      body: JSON.stringify({ url: withSslmode(sourceUrl!) }),
    });
    expect(connectRes.status).toBe(201);
    const connected = (await connectRes.json()) as { connection: Record<string, unknown>; tables: { schema: string; name: string; kind: string }[] };
    expect(connected.connection).not.toHaveProperty("password");
    expect(connected.tables).toEqual(
      expect.arrayContaining([
        { schema: SOURCE_SCHEMA, name: "orders", kind: "table" },
        { schema: SOURCE_SCHEMA, name: "region_totals", kind: "view" },
      ]),
    );
    const listed = (await (await server.request("/api/postgres/connections", { headers: ada })).json()) as { connections: Record<string, unknown>[] };
    expect(listed.connections).toHaveLength(1);
    expect(listed.connections[0]).not.toHaveProperty("password");

    const base = createEmptyReport("Orders");
    const created = (await (await server.request("/api/reports", { method: "POST", headers: ada, body: serializeReport(base) })).json()) as { id: string; rev: number };
    const reportId = created.id;
    const bindRes = await server.request(`/api/reports/${reportId}/live-bindings`, {
      method: "POST",
      headers: ada,
      body: JSON.stringify({ connector: "postgres", dataSourceId: "ds_pg", connectionId: connected.connection.id, schema: SOURCE_SCHEMA, table: "orders" }),
    });
    expect(bindRes.status).toBe(200);
    const bound = (await bindRes.json()) as { fields: DataSource["fields"]; skipped: { name: string }[] };
    expect(bound.fields.map((f) => [f.id, f.type])).toEqual([
      ["order_date", "date"],
      ["region", "text"],
      ["revenue", "number"],
      ["secret_margin", "number"],
      ["active", "boolean"],
      ["placed_at", "date"],
    ]);
    expect(bound.skipped).toEqual([{ name: "tags", type: "text[]" }]);

    const source: DataSource = { id: "ds_pg", name: "Orders", kind: "postgres", fileName: `${SOURCE_SCHEMA}.orders`, fields: bound.fields, postgres: { schema: SOURCE_SCHEMA, table: "orders" } };
    const bar: DataWidget = {
      id: "w_bar",
      type: "bar",
      dataSourceId: "ds_pg",
      layout: { x: 0, y: 0, w: 12, h: 8 },
      query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [{ column: "m0", dir: "desc" }] },
      style: {},
    };
    const dropdown: DataWidget = {
      id: "w_drop",
      type: "dropdown",
      dataSourceId: "ds_pg",
      layout: { x: 0, y: 8, w: 8, h: 3 },
      query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] },
      style: {},
    };
    const report: Report = { ...base, id: reportId, dataSources: [source], pages: [{ ...base.pages[0]!, widgets: [bar, dropdown] }] };
    const saved = await server.request(`/api/reports/${reportId}?baseRev=${created.rev}`, { method: "PUT", headers: ada, body: serializeReport(report) });
    expect(saved.status).toBe(200);

    const sourceRevision = liveQuerySchemaSignature(source);
    const query = (body: Record<string, unknown>, who: Record<string, string> = ada) =>
      server.request(`/api/reports/${reportId}/live/query`, { method: "POST", headers: who, body: JSON.stringify({ dataSourceId: "ds_pg", sourceRevision, ...body }) });
    const widgetQuery = { kind: "widget", widgetId: bar.id, widget: bar, interaction: { filters: {}, drill: {} }, today: "2026-03-01" };

    const first = (await (await query(widgetQuery)).json()) as { status: string; cached: boolean; results: { main: { rows: unknown[][] } } };
    expect(first).toMatchObject({ status: "ready", cached: false });
    expect(first.results.main.rows).toEqual([["AMER", 300], ["EMEA", 250], ["APAC", 100]]);

    const filtered = (await (
      await query({
        ...widgetQuery,
        interaction: { filters: { f: { dataSourceId: "ds_pg", sourceWidgetId: dropdown.id, clause: { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] } } }, drill: {} },
      })
    ).json()) as { results: { main: { rows: unknown[][] } } };
    expect(filtered.results.main.rows).toEqual([["EMEA", 250]]);

    const options = (await (await query({ kind: "controlOptions", widgetId: dropdown.id, widget: dropdown, filters: {} })).json()) as { result: { rows: unknown[][] } };
    expect(options.result.rows).toEqual([["EMEA", 2], ["AMER", 1], ["APAC", 1]]);
    const range = (await (await query({ kind: "range", dimension: { fieldId: "placed_at" } })).json()) as { result: { rows: unknown[][] } };
    expect(range.result.rows).toEqual([["2026-01-10T08:30:00", "2026-02-20T12:00:00"]]);

    const byMonth: DataWidget = {
      ...bar,
      id: "w_line",
      type: "line",
      query: { ...bar.query, dimensions: [{ fieldId: "placed_at", granularity: "month" }], sort: [{ column: "d0", dir: "asc" }] },
    };
    const months = (await (await query({ ...widgetQuery, widgetId: byMonth.id, widget: byMonth })).json()) as { results: { main: { rows: unknown[][] } } };
    expect(months.results.main.rows).toEqual([["2026-01-01", 300], ["2026-02-01", 350]]);
    const score: DataWidget = {
      ...bar,
      id: "w_score",
      type: "scorecard",
      query: { ...bar.query, dimensions: [], sort: [] },
      dateRangeDimension: "order_date",
      comparison: "previousPeriod",
      dateRange: { kind: "fixed", from: "2026-02-01", to: "2026-02-28" },
    };
    const scored = (await (await query({ ...widgetQuery, widgetId: score.id, widget: score })).json()) as { results: Record<string, { rows: unknown[][] }> };
    expect(scored.results.main!.rows).toEqual([[350]]);
    expect(scored.results.comparison!.rows).toEqual([[300]]);

    await admin((client) => client.query(`UPDATE ${SOURCE_SCHEMA}.orders SET revenue = revenue * 10`));
    const cached = (await (await query(widgetQuery)).json()) as { cached: boolean; results: { main: { rows: unknown[][] } } };
    expect(cached.cached).toBe(true);
    expect(cached.results.main.rows[0]).toEqual(["AMER", 300]);
    expect((await server.request(`/api/reports/${reportId}/live-bindings/ds_pg/refresh`, { method: "POST", headers: ada, body: "{}" })).status).toBe(200);
    const fresh = (await (await query(widgetQuery)).json()) as { cached: boolean; results: { main: { rows: unknown[][] } } };
    expect(fresh.cached).toBe(false);
    expect(fresh.results.main.rows[0]).toEqual(["AMER", 3000]);

    const link = (await (
      await server.request(`/api/reports/${reportId}/links`, { method: "POST", headers: ada, body: JSON.stringify({ label: "View", role: "view" }) })
    ).json()) as { token: string };
    const viewer = headers({ [SHARE_TOKEN_HEADER]: link.token });
    const viewerBindings = (await (await server.request(`/api/reports/${reportId}/live-bindings`, { headers: viewer })).json()) as {
      bindings: Record<string, unknown>;
    };
    expect(viewerBindings.bindings.ds_pg).toEqual({ freshnessSeconds: 900, revision: expect.any(Number), lastSyncedAt: expect.any(String) });
    expect((await server.request("/api/postgres/connections", { headers: viewer })).status).toBe(401);

    const tampered: DataWidget = { ...bar, query: { ...bar.query, metrics: [{ fieldId: "secret_margin", agg: "sum" }] } };
    const viewed = (await (await query({ ...widgetQuery, widget: tampered, bypassCache: true }, viewer)).json()) as {
      results: { main: { rows: unknown[][] } };
    };
    expect(viewed.results.main.rows).toEqual([["AMER", 3000], ["EMEA", 2500], ["APAC", 1000]]);

    await admin((client) => client.query(`ALTER TABLE ${SOURCE_SCHEMA}.orders RENAME TO orders_moved`));
    try {
      const editorError = await query({ ...widgetQuery, bypassCache: true });
      expect(editorError.status).toBe(404);
      expect(await editorError.json()).toMatchObject({ code: "no_access", error: "The table or view could not be found." });
      const uncached = { filters: { f: { dataSourceId: "ds_pg", sourceWidgetId: dropdown.id, clause: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] } } }, drill: {} };
      const viewerError = await query({ ...widgetQuery, interaction: uncached }, viewer);
      const viewerText = await viewerError.text();
      expect(viewerText).toContain("This data source is currently unavailable.");
      expect(viewerText).not.toContain(SOURCE_SCHEMA);
      expect(viewerText).not.toContain("relation");
    } finally {
      await admin((client) => client.query(`ALTER TABLE ${SOURCE_SCHEMA}.orders_moved RENAME TO orders`));
    }

    const db = server.database.db;
    await takeDownReport(db, reportId, new Date());
    expect((await query({ ...widgetQuery, bypassCache: true }, viewer)).status).toBe(401);
    await restoreReport(db, reportId);
    expect((await query(widgetQuery, viewer)).status).toBe(200);
    await suspendAccount(db, "ada@example.com", new Date());
    expect((await query({ ...widgetQuery, bypassCache: true }, viewer)).status).toBe(401);
  });

  const sourceConnection = () => {
    const url = new URL(sourceUrl!);
    return {
      host: url.hostname,
      port: Number(url.port || 5432),
      database: url.pathname.slice(1),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      sslmode: "disable" as const,
    };
  };

  it("only ever reads: writes, a second statement and a data-modifying CTE all fail and change nothing", async () => {
    const pools = createPostgresPools({ privateNetworks: "allow" });
    const connection = sourceConnection();
    const table = `${SOURCE_SCHEMA}.orders`;
    const attempt = (sql: string) => pools.run("k", connection, sql).result.then(() => null, (error: unknown) => error);
    try {
      expect(await attempt(`DELETE FROM ${table}`)).toMatchObject({ kind: "invalid_query" });
      expect(await attempt(`SELECT 1; DELETE FROM ${table}`)).toBeInstanceOf(ConnectionError);
      expect(await attempt(`WITH gone AS (DELETE FROM ${table} RETURNING *) SELECT * FROM gone`)).toBeInstanceOf(ConnectionError);
      expect(await attempt(`SELECT * FROM ${table} FOR UPDATE`)).toBeInstanceOf(ConnectionError);
      expect(await attempt(`SELECT 1) AS x; COMMIT; DELETE FROM ${table}; SELECT (1`)).toBeInstanceOf(ConnectionError);
      const count = await pools.run("k", connection, `SELECT count(*) FROM ${table}`).result;
      expect(count.rows).toEqual([[ROWS.length]]);
    } finally {
      await pools.close();
    }
  });

  it("runs histogram and box plot queries, leaving out blanks, NaN and infinities", async () => {
    const pools = createPostgresPools({ privateNetworks: "allow" });
    const connection = sourceConnection();
    const fields: Field[] = [
      { id: "grp", sourceName: "grp", name: "Group", type: "text", role: "dimension" },
      { id: "v", sourceName: "v", name: "Value", type: "number", role: "dimension" },
    ];
    const source = (table: string): SqlSource => ({ table: postgresTablePath(SOURCE_SCHEMA, table), fields, dialect: postgresDialect });
    const spec = (dimensions: QuerySpec["dimensions"]): QuerySpec => ({ dimensions, metrics: [], filters: [], sort: [], limit: 12 });
    const run = async (sql: string) => {
      const { columns, rows } = await pools.run("k", connection, sql).result;
      return rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]])));
    };
    await admin(async (client) => {
      await client.query(`CREATE TABLE ${SOURCE_SCHEMA}.dist (grp text, v double precision)`);
      await client.query(`CREATE TABLE ${SOURCE_SCHEMA}.dist_empty (grp text, v double precision)`);
      await client.query(
        `INSERT INTO ${SOURCE_SCHEMA}.dist SELECT 'a', g::float8 FROM generate_series(1, 10) AS g ` +
          `UNION ALL VALUES ('b', 5::float8), ('b', NULL), ('b', 'NaN'::float8), ('b', '-Infinity'::float8)`,
      );
      await client.query(
        `INSERT INTO ${SOURCE_SCHEMA}.dist SELECT 'w', 10 + g % 5 FROM generate_series(1, 300) AS g ` +
          `UNION ALL SELECT 'w', 1300 + g FROM generate_series(0, 99) AS g`,
      );
    });
    try {
      const empty = await run(buildHistogramQuery(spec([{ fieldId: "v" }]), source("dist_empty"))!);
      expect(empty).toMatchObject([{ bin: null, bin_count: 0, null_count: 0 }]);

      const bySum = (rows: Record<string, unknown>[], key: string) =>
        rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [String(r[key])]: (acc[String(r[key])] ?? 0) + Number(r.m0) }), {});
      const notW: FilterClause = { kind: "in", dimension: { fieldId: "grp" }, values: ["a", "b"] };
      const hist = await run(buildHistogramQuery({ ...spec([{ fieldId: "v" }]), filters: [notW] }, source("dist"))!);
      expect(hist[0]).toMatchObject({ null_count: 3, bin_min: 1, bin_max: 10, bin_whole: 1 });
      expect(hist.reduce((n, r) => n + Number(r.m0), 0)).toBe(11);
      const split = await run(buildHistogramQuery({ ...spec([{ fieldId: "v" }, { fieldId: "grp" }]), filters: [notW] }, source("dist"))!);
      expect(bySum(split, "d1")).toEqual({ a: 10, b: 1 });

      const boxes = await run(buildBoxplotQuery(spec([{ fieldId: "grp" }, { fieldId: "v" }]), source("dist"))!);
      const w = boxes.find((r) => r.__kind === "box" && r.d0 === "w")!;
      expect(w).toMatchObject({ q3: 335.5, n: 400 });
      expect(w.high).toBe(335.5);
      expect(Number(w.low)).toBeLessThanOrEqual(Number(w.q1));
      expect(boxes.find((r) => r.__kind === "box" && r.d0 === "b")).toMatchObject({ min: 5, max: 5, n: 1 });
    } finally {
      await pools.close();
      await admin((client) => client.query(`DROP TABLE ${SOURCE_SCHEMA}.dist, ${SOURCE_SCHEMA}.dist_empty`));
    }
  });

  it("still answers statements queued on a pool that is being replaced", async () => {
    const pools = createPostgresPools({ privateNetworks: "allow" });
    const connection = sourceConnection();
    try {
      await pools.run("k", connection, "SELECT 1").result;
      const queued = Array.from({ length: 7 }, () => pools.run("k", connection, "SELECT 1 FROM pg_sleep(0.2)").result);
      // A turn lets every run reach the pool: five get a client and two wait in its queue.
      await new Promise((resolve) => setImmediate(resolve));
      void pools.discard("k");
      expect(await Promise.all(queued)).toHaveLength(7);
    } finally {
      await pools.close();
    }
  });
});
