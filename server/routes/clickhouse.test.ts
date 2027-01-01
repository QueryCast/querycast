import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { parseReport, serializeReport } from "../../src/document/serialize";
import type { DataSource, DataWidget, Report } from "../../src/document/types";
import { liveQuerySchemaSignature } from "../../src/query/liveProtocol";
import { createClickHouseServers, type ClickHouseServers } from "../clickhouse/client";
import { createAesGcmCipher } from "../google/credentials";
import { SHARE_TOKEN_HEADER } from "../links/store";
import { clickhouseAdmin, testClickHouse } from "../test/clickhouse";
import { ORIGIN, startTestServer, type TestServer } from "../test/harness";

const DATABASE = "querycast_test_source";
const connection = testClickHouse(DATABASE);

const open: { server: TestServer; servers: ClickHouseServers }[] = [];
afterEach(async () => {
  for (const { server, servers } of open.splice(0)) {
    await server.close();
    await servers.close();
  }
});

const headers = (extra: Record<string, string> = {}) => ({ origin: ORIGIN, "x-requested-with": "QueryCast", "content-type": "application/json", ...extra });

async function startServer(privateNetworks: "allow" | "deny") {
  const logLines: string[] = [];
  const servers = createClickHouseServers({ privateNetworks });
  const server = await startTestServer({
    settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["example.com"] },
    clickhouse: { cipher: createAesGcmCipher(new Uint8Array(randomBytes(32))), servers },
    logLines,
  });
  open.push({ server, servers });
  return { server, logLines, ada: headers(await server.signIn("ada@example.com")), eve: headers(await server.signIn("eve@example.com")) };
}

describe("ClickHouse connections", () => {
  it("refuse private and metadata addresses, and a login written into the URL", async () => {
    const { server, ada } = await startServer("deny");
    const connect = (url: string) =>
      server.request("/api/clickhouse/connections", { method: "POST", headers: ada, body: JSON.stringify({ url, database: "default", user: "reader", password: "pw" }) });
    expect(await (await connect("http://127.0.0.1:8123")).json()).toMatchObject({ code: "blocked_host", error: expect.stringMatching(/private network/) });
    expect(await (await connect("http://169.254.169.254/latest")).json()).toMatchObject({ code: "blocked_host" });
    expect((await connect("https://reader:pw@example.com")).status).toBe(400);
  });
});

describe.skipIf(!connection)("ClickHouse as a live source, against a real database", () => {
  const admin = (sql: string) => clickhouseAdmin(connection!, sql);
  beforeAll(async () => {
    await admin(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin(`CREATE DATABASE ${DATABASE}`);
    await admin(`CREATE TABLE ${DATABASE}.\`or.ders\` (placed_at DateTime('Asia/Tokyo'), region LowCardinality(String), revenue Decimal(12, 2), secret_margin Float64, tags Array(String)) ENGINE = MergeTree ORDER BY placed_at`);
    await admin(`INSERT INTO ${DATABASE}.\`or.ders\` VALUES ('2026-02-01 08:00:00', 'EMEA', 200, 40, []), ('2026-02-20 12:00:00', 'AMER', 300, 60, []), ('2026-01-10 12:00:00', 'EMEA', 50, 10, [])`);
  });
  afterAll(() => admin(`DROP DATABASE IF EXISTS ${DATABASE}`));

  it("connects, binds a table, keeps its reference through a save, connects it again, and keeps viewers to the saved report", async () => {
    const { server, ada, eve, logLines } = await startServer("allow");
    const post = (path: string, body: unknown, who = ada) => server.request(path, { method: "POST", headers: who, body: JSON.stringify(body) });

    const connectRes = await post("/api/clickhouse/connections", connection);
    expect(connectRes.status).toBe(201);
    const connected = (await connectRes.json()) as { connection: { id: string } & Record<string, unknown>; tables: { schema: string; name: string }[] };
    expect(connected.connection).not.toHaveProperty("password");
    expect(connected.tables[0]).toEqual({ schema: DATABASE, name: "or.ders", kind: "table" });
    const { id: connectionId } = connected.connection;

    const base = createEmptyReport("Orders");
    const created = (await (await server.request("/api/reports", { method: "POST", headers: ada, body: serializeReport(base) })).json()) as { id: string; rev: number };
    const reportPath = `/api/reports/${created.id}`;
    const liveTable = { schema: DATABASE, table: "or.ders" };
    const binding = { connector: "clickhouse", dataSourceId: "ds_ch", connectionId, ...liveTable };
    const bindRes = await post(`${reportPath}/live-bindings`, binding);
    expect(bindRes.status).toBe(200);
    const bound = (await bindRes.json()) as { fields: DataSource["fields"]; skipped: { name: string }[] };
    expect(bound.fields.map((f) => [f.id, f.type])).toEqual([["placed_at", "date"], ["region", "text"], ["revenue", "number"], ["secret_margin", "number"]]);
    expect(bound.skipped).toEqual([{ name: "tags", type: "Array(String)" }]);

    const source: DataSource = { id: "ds_ch", name: "Orders", kind: "clickhouse", fileName: "orders", fields: bound.fields, liveTable };
    const line: DataWidget = {
      id: "w",
      type: "line",
      dataSourceId: source.id,
      layout: { x: 0, y: 0, w: 12, h: 8 },
      query: { dimensions: [{ fieldId: "placed_at", granularity: "month" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [{ column: "d0", dir: "asc" }] },
      style: {},
    };
    const report: Report = { ...base, id: created.id, dataSources: [source], pages: [{ ...base.pages[0]!, widgets: [line] }] };
    expect((await server.request(`${reportPath}?baseRev=${created.rev}`, { method: "PUT", headers: ada, body: serializeReport(report) })).status).toBe(200);
    expect(parseReport(serializeReport(report))).toMatchObject({ ok: true, report: { dataSources: [{ kind: "clickhouse", liveTable }] } });

    const query = (who: ReturnType<typeof headers>, widget: DataWidget, bypassCache = false) =>
      post(`${reportPath}/live/query`, { dataSourceId: source.id, sourceRevision: liveQuerySchemaSignature(source), kind: "widget", widgetId: line.id, widget, interaction: { filters: {}, drill: {} }, today: "2026-03-01", bypassCache }, who);
    const months = [["2026-01-01", 250], ["2026-02-01", 300]];
    // The first order was placed on 1 February in Tokyo, and on 31 January in UTC.
    expect(await (await query(ada, line)).json()).toMatchObject({ status: "ready", results: { main: { rows: months } } });

    expect((await post(`${reportPath}/live-bindings`, { ...binding, connectionId: "someone-elses" })).status).toBe(404);
    expect((await server.request("/api/clickhouse/connections", { headers: eve })).status).toBe(200);
    expect((await server.request(`/api/clickhouse/connections/${connectionId}/tables`, { headers: eve })).status).toBe(404);
    expect((await post(`${reportPath}/live-bindings`, binding)).status).toBe(200);

    const link = (await (await post(`${reportPath}/links`, { label: "View", role: "view" })).json()) as { token: string };
    const viewer = headers({ [SHARE_TOKEN_HEADER]: link.token });
    const tampered: DataWidget = { ...line, query: { ...line.query, metrics: [{ fieldId: "secret_margin", agg: "sum" }] } };
    expect(await (await query(viewer, tampered)).json()).toMatchObject({ results: { main: { rows: months } } });
    const viewerBindings = await (await server.request(`${reportPath}/live-bindings`, { headers: viewer })).text();
    expect(viewerBindings).not.toContain(new URL(connection!.url).host);

    await admin(`RENAME TABLE ${DATABASE}.\`or.ders\` TO ${DATABASE}.moved`);
    const editorError = await query(ada, line, true);
    expect(await editorError.json()).toMatchObject({ code: "no_access", error: "The table or view could not be found." });
    expect(logLines.join("\n")).toContain("UNKNOWN_TABLE");
  });
});
