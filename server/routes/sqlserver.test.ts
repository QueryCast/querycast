import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { parseReport, serializeReport } from "../../src/document/serialize";
import type { DataSource, DataWidget, Report } from "../../src/document/types";
import { liveQuerySchemaSignature } from "../../src/query/liveProtocol";
import { sqlserverDialect } from "../../src/query/sqlserverDialect";
import { createAesGcmCipher } from "../google/credentials";
import { SHARE_TOKEN_HEADER } from "../links/store";
import { createSqlserverPools, type SqlserverPools } from "../sqlserver/client";
import { ORIGIN, startTestServer, type TestServer } from "../test/harness";
import { sqlserverAdmin, testSqlserverLogin, testSqlserverUrl } from "../test/sqlserver";

const SCHEMA = "querycast_test_source";

const open: { server: TestServer; pools: SqlserverPools }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map(async ({ server, pools }) => {
    await server.close();
    await pools.close();
  }));
});

const headers = (extra: Record<string, string> = {}) => ({ origin: ORIGIN, "x-requested-with": "QueryCast", "content-type": "application/json", ...extra });

async function startServer(privateNetworks: "allow" | "deny") {
  const pools = createSqlserverPools({ privateNetworks });
  const server = await startTestServer({
    settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["example.com"] },
    sqlserver: { cipher: createAesGcmCipher(new Uint8Array(randomBytes(32))), pools },
  });
  open.push({ server, pools });
  const ada = headers(await server.signIn("ada@example.com"));
  const post = (path: string, body: unknown, who: Record<string, string> = ada) => server.request(path, { method: "POST", headers: who, body: JSON.stringify(body) });
  return { server, ada, post };
}

it("refuses a SQL Server server on a private or metadata address before connecting when private networks are denied", async () => {
  const { post } = await startServer("deny");
  for (const host of ["127.0.0.1", "169.254.169.254"]) {
    const res = await post("/api/sqlserver/connections", { host, port: 1433, database: "app", user: "reader", password: "pw", sslmode: "disable" });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "blocked_host" });
  }
});

const setUp = (statements: string[]) =>
  sqlserverAdmin(statements);

describe.skipIf(!testSqlserverUrl())("SQL Server as a live source, against a real database", () => {
  const drop = [`DROP VIEW IF EXISTS ${SCHEMA}.moved_orders`, `DROP TABLE IF EXISTS ${SCHEMA}.orders`, `DROP SCHEMA IF EXISTS ${SCHEMA}`];
  beforeAll(() =>
    setUp([
      ...drop,
      `CREATE SCHEMA ${SCHEMA}`,
      `CREATE TABLE ${SCHEMA}.orders (order_date date, region varchar(50) COLLATE Latin1_General_100_CI_AS, revenue decimal(12, 2), secret_margin float, active bit, placed_at datetime2(3), tags xml)`,
      `INSERT INTO ${SCHEMA}.orders VALUES
        ('2026-01-10', 'APAC', 100, 15, 1, '2026-01-10T08:30:00', '<t/>'),
        ('2026-01-15', 'EMEA', 200, 40, 1, '2026-01-15T23:59:59.5', '<t/>'),
        ('2026-02-05', 'EMEA', 50, 10, 0, '2026-02-05T00:00:00', '<t/>'),
        ('2026-02-20', 'AMER', 300, 60, NULL, '2026-02-20T12:00:00', '<t/>')`,
      `CREATE VIEW ${SCHEMA}.moved_orders AS SELECT order_date, region, revenue * 2 AS revenue, secret_margin, active, placed_at FROM ${SCHEMA}.orders`,
    ]),
  );
  afterAll(() => setUp(drop));

  it("connects, binds a table, answers charts and controls, moves to another table, and keeps viewers to the saved report", async () => {
    const { server, ada, post } = await startServer("allow");
    const login = testSqlserverLogin();
    const connectRes = await post("/api/sqlserver/connections", login);
    expect(connectRes.status).toBe(201);
    const connectText = await connectRes.text();
    expect(connectText).not.toContain(login.password);
    const connected = JSON.parse(connectText) as { connection: { id: string }; tables: unknown[] };
    expect(connected.tables).toEqual(
      expect.arrayContaining([
        { schema: SCHEMA, name: "orders", kind: "table" },
        { schema: SCHEMA, name: "moved_orders", kind: "view" },
      ]),
    );

    const base = createEmptyReport("Orders");
    const { id: reportId, rev } = (await (await server.request("/api/reports", { method: "POST", headers: ada, body: serializeReport(base) })).json()) as { id: string; rev: number };
    const bind = async (table: string) => {
      const res = await post(`/api/reports/${reportId}/live-bindings`, { connector: "sqlserver", dataSourceId: "ds_ms", connectionId: connected.connection.id, schema: SCHEMA, table });
      expect(res.status).toBe(200);
      return (await res.json()) as { fields: DataSource["fields"]; skipped: unknown[] };
    };
    const bound = await bind("orders");
    expect(bound.fields.map((f) => [f.id, f.type])).toEqual([
      ["order_date", "date"],
      ["region", "text"],
      ["revenue", "number"],
      ["secret_margin", "number"],
      ["active", "boolean"],
      ["placed_at", "date"],
    ]);
    expect(bound.skipped).toEqual([{ name: "tags", type: "xml" }]);

    const source: DataSource = { id: "ds_ms", name: "Orders", kind: "sqlserver", fileName: `${SCHEMA}.orders`, fields: bound.fields, liveTable: { schema: SCHEMA, table: "orders" } };
    const bar: DataWidget = {
      id: "w_bar",
      type: "bar",
      dataSourceId: "ds_ms",
      layout: { x: 0, y: 0, w: 12, h: 8 },
      query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [{ column: "m0", dir: "desc" }] },
      style: {},
    };
    const byActive: DataWidget = { ...bar, id: "w_active", query: { ...bar.query, dimensions: [{ fieldId: "active" }] } };
    const dropdown: DataWidget = { ...bar, id: "w_drop", type: "dropdown", layout: { x: 0, y: 8, w: 8, h: 3 }, query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] } };
    const report: Report = { ...base, id: reportId, dataSources: [source], pages: [{ ...base.pages[0]!, widgets: [bar, byActive, dropdown] }] };
    expect((await server.request(`/api/reports/${reportId}?baseRev=${rev}`, { method: "PUT", headers: ada, body: serializeReport(report) })).status).toBe(200);
    const loaded = (await (await server.request(`/api/reports/${reportId}`, { headers: ada })).json()) as { report: unknown };
    expect(parseReport(JSON.stringify(loaded.report))).toMatchObject({ report: { dataSources: [source] } });

    const query = (body: Record<string, unknown>, who = ada, ds = source) =>
      post(`/api/reports/${reportId}/live/query`, { dataSourceId: "ds_ms", sourceRevision: liveQuerySchemaSignature(ds), ...body }, who);
    const widgetQuery = (widget: DataWidget, filters: Record<string, unknown> = {}) => ({ kind: "widget", widgetId: widget.id, widget, interaction: { filters, drill: {} }, today: "2026-03-01" });
    const rows = async (res: Response | Promise<Response>) => ((await (await res).json()) as { results: { main: { rows: unknown[][] } } }).results.main.rows;

    expect(await rows(query(widgetQuery(bar)))).toEqual([["AMER", 300], ["EMEA", 250], ["APAC", 100]]);
    expect(await rows(query(widgetQuery(byActive)))).toEqual(expect.arrayContaining([[true, 300], [null, 300], [false, 50]]));
    const onlyTrue = { f: { dataSourceId: "ds_ms", sourceWidgetId: "w_active", clause: { kind: "in", dimension: { fieldId: "active" }, values: [true] } } };
    expect(await rows(query(widgetQuery(bar, onlyTrue)))).toEqual([["EMEA", 200], ["APAC", 100]]);
    const options = (await (await query({ kind: "controlOptions", widgetId: dropdown.id, widget: dropdown, filters: {} })).json()) as { result: { rows: unknown[][] } };
    expect(options.result.rows).toEqual([["EMEA", 2], ["AMER", 1], ["APAC", 1]]);
    const range = (await (await query({ kind: "range", dimension: { fieldId: "placed_at" } })).json()) as { result: { rows: unknown[][] } };
    expect(range.result.rows).toEqual([["2026-01-10T08:30:00", "2026-02-20T12:00:00"]]);

    const link = (await (await post(`/api/reports/${reportId}/links`, { label: "View", role: "view" })).json()) as { token: string };
    const viewer = headers({ [SHARE_TOKEN_HEADER]: link.token });
    const viewerBindings = await (await server.request(`/api/reports/${reportId}/live-bindings`, { headers: viewer })).text();
    for (const secret of [login.password, login.user, login.host]) expect(viewerBindings).not.toContain(secret);
    expect((await server.request("/api/sqlserver/connections", { headers: viewer })).status).toBe(401);
    const tampered: DataWidget = { ...bar, query: { ...bar.query, metrics: [{ fieldId: "secret_margin", agg: "sum" }] } };
    expect(await rows(query({ ...widgetQuery(tampered), bypassCache: true }, viewer))).toEqual([["AMER", 300], ["EMEA", 250], ["APAC", 100]]);

    const moved = await bind("moved_orders");
    const movedSource: DataSource = { ...source, fields: moved.fields, liveTable: { schema: SCHEMA, table: "moved_orders" } };
    expect(await rows(query(widgetQuery(bar), ada, movedSource))).toEqual([["AMER", 600], ["EMEA", 500], ["APAC", 200]]);

    await setUp([`DROP VIEW ${SCHEMA}.moved_orders`]);
    const editorError = await query({ ...widgetQuery(bar), bypassCache: true }, ada, movedSource);
    expect(editorError.status).toBe(404);
    expect(await editorError.json()).toMatchObject({ error: "The table or view could not be found." });
  });

  it("only ever reads: writes and a second statement fail and change nothing", async () => {
    const pools = createSqlserverPools({ privateNetworks: "allow" });
    const table = `[${SCHEMA}].[orders]`;
    const attempt = (sql: string) => pools.run("k", testSqlserverLogin(), sql).result.then(() => null, (error: unknown) => error);
    try {
      expect(await attempt(`DELETE FROM ${table}`)).toMatchObject({ kind: "invalid_query" });
      expect(await attempt(`SELECT 1 DELETE FROM ${table}`)).toMatchObject({ kind: "invalid_query" });
      expect(await attempt(`SELECT * INTO ${SCHEMA}.copied FROM ${table}`)).toMatchObject({ kind: "invalid_query" });
      const text = `it's \\' "; DELETE FROM ${table}; -- /* ] é \\\nnext`;
      expect((await pools.run("k", testSqlserverLogin(), `SELECT ${sqlserverDialect.literal(text)}`).result).rows).toEqual([[text]]);
      expect((await pools.run("k", testSqlserverLogin(), `SELECT COUNT(*) FROM ${table}`).result).rows).toEqual([[4]]);
    } finally {
      await pools.close();
    }
  });
});
