import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { parseReport, serializeReport } from "../../src/document/serialize";
import type { DataSource, DataWidget, Report } from "../../src/document/types";
import { liveQuerySchemaSignature } from "../../src/query/liveProtocol";
import { createAesGcmCipher } from "../google/credentials";
import { SHARE_TOKEN_HEADER } from "../links/store";
import { createMotherduckPools, type MotherduckPools } from "../motherduck/client";
import { FAKE_HOST, FAKE_TOKEN, startFakeMotherduck, type FakeMotherduck } from "../test/fakeMotherduck";
import { ORIGIN, startTestServer, type TestServer } from "../test/harness";

const open: { server: TestServer; pools: MotherduckPools; fake: FakeMotherduck }[] = [];
afterEach(async () => {
  for (const { server, pools, fake } of open.splice(0)) {
    await server.close();
    await pools.close();
    await fake.close();
  }
});

const headers = (extra: Record<string, string> = {}) => ({ origin: ORIGIN, "x-requested-with": "QueryCast", "content-type": "application/json", ...extra });

async function start() {
  const fake = await startFakeMotherduck();
  // A share is attached beside the account's own databases, under a name of its own.
  await fake.exec(`ATTACH ':memory:' AS "team.share"`);
  await fake.exec(`CREATE TABLE "team.share".main.orders (region VARCHAR, revenue DECIMAL(12,2), secret_margin DOUBLE, tags VARCHAR[])`);
  await fake.exec(`INSERT INTO "team.share".main.orders VALUES ('EMEA', 200, 1, []), ('EMEA', 50.5, 2, []), ('AMER', 300, 3, [])`);
  await fake.exec(`CREATE TABLE memory.main.other (region VARCHAR)`);
  const pools = createMotherduckPools({ privateNetworks: "allow", port: fake.port, ca: fake.ca, resolve: async () => ["127.0.0.1"] });
  const logLines: string[] = [];
  const server = await startTestServer({
    settings: { auth: "accounts", allowedDomains: ["example.com"] },
    motherduck: { cipher: createAesGcmCipher(new Uint8Array(randomBytes(32))), pools },
    logLines,
  });
  open.push({ server, pools, fake });
  const signIn = async (email: string) => headers(await server.signIn(email));
  return { server, fake, logLines, ada: await signIn("ada@example.com"), bob: await signIn("bob@example.com") };
}

describe("MotherDuck as a live source", () => {
  it("sends a token to MotherDuck's own hosts only", async () => {
    const { server, fake, ada } = await start();
    for (const host of ["pg.evil.example", "pg.x.motherduck.com.evil.example", "evil.example/.motherduck.com", "127.0.0.1", "motherduck.com", "pg.a.b.motherduck.com", ""]) {
      const res = await server.request("/api/motherduck/connections", { method: "POST", headers: ada, body: JSON.stringify({ host, token: FAKE_TOKEN }) });
      expect(res.status).toBe(400);
    }
    expect(fake.startups).toEqual([]);
  });

  it("connects a shared database's table, answers charts, and keeps the token and other tables from everyone else", async () => {
    const { server, logLines, ada, bob } = await start();
    const post = (path: string, body: unknown, who: Record<string, string> = ada) => server.request(path, { method: "POST", headers: who, body: typeof body === "string" ? body : JSON.stringify(body) });

    const refused = await post("/api/motherduck/connections", { host: FAKE_HOST, token: "wrong-secret" });
    expect(await refused.json()).toMatchObject({ code: "auth_failed" });

    const connectRes = await post("/api/motherduck/connections", { name: "Sales", host: FAKE_HOST, token: FAKE_TOKEN });
    expect(connectRes.status).toBe(201);
    const connected = (await connectRes.json()) as { connection: { id: string }; tables: unknown[] };
    expect(connected.connection).toEqual({ id: expect.any(String), label: "Sales", host: FAKE_HOST });
    expect(connected.tables).toEqual([
      { catalog: "memory", schema: "main", name: "other", kind: "table" },
      { catalog: "team.share", schema: "main", name: "orders", kind: "table" },
    ]);

    // An edit that leaves the token blank keeps it.
    const renamed = await server.request(`/api/motherduck/connections/${connected.connection.id}`, { method: "PUT", headers: ada, body: JSON.stringify({ name: "Sales EU", host: FAKE_HOST, token: "" }) });
    expect(await renamed.json()).toMatchObject({ connection: { label: "Sales EU" } });

    const base = createEmptyReport("Orders");
    const { id: reportId, rev } = (await (await post("/api/reports", serializeReport(base))).json()) as { id: string; rev: number };
    const liveTable = { catalog: "team.share", schema: "main", table: "orders" };
    const bind = (who: Record<string, string>, table: object) =>
      post(`/api/reports/${reportId}/live-bindings`, { connector: "motherduck", dataSourceId: "ds", connectionId: connected.connection.id, ...table }, who);
    expect((await bind(bob, liveTable)).status).toBeGreaterThanOrEqual(400);
    expect((await bind(ada, { ...liveTable, catalog: undefined })).status).toBe(400);
    const bindRes = await bind(ada, liveTable);
    expect(bindRes.status).toBe(200);
    const bound = (await bindRes.json()) as { fields: DataSource["fields"]; skipped: unknown[] };
    expect(bound.fields.map((f) => [f.id, f.type])).toEqual([["region", "text"], ["revenue", "number"], ["secret_margin", "number"]]);
    expect(bound.skipped).toEqual([{ name: "tags", type: "VARCHAR[]" }]);

    const source: DataSource = { id: "ds", name: "Orders", kind: "motherduck", fileName: "orders", fields: bound.fields, liveTable };
    const bar: DataWidget = {
      id: "w",
      type: "bar",
      dataSourceId: "ds",
      layout: { x: 0, y: 0, w: 12, h: 8 },
      query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [{ column: "m0", dir: "desc" }] },
      style: {},
    };
    const report: Report = { ...base, id: reportId, dataSources: [source], pages: [{ ...base.pages[0]!, widgets: [bar] }] };
    expect(parseReport(serializeReport(report))).toMatchObject({ report: { dataSources: [source] } });
    expect((await server.request(`/api/reports/${reportId}?baseRev=${rev}`, { method: "PUT", headers: ada, body: serializeReport(report) })).status).toBe(200);

    const ask = (widget: DataWidget, who: Record<string, string>, ds = source) =>
      post(`/api/reports/${reportId}/live/query`, { dataSourceId: "ds", sourceRevision: liveQuerySchemaSignature(ds), kind: "widget", widgetId: "w", widget, interaction: { filters: {}, drill: {} }, today: "2026-03-01" }, who);
    const rows = [["AMER", 300], ["EMEA", 250.5]];
    expect(await (await ask(bar, ada)).json()).toMatchObject({ status: "ready", results: { main: { rows } } });

    // The table comes from the binding, never from the report JSON.
    const elsewhere = { ...source, liveTable: { catalog: "memory", schema: "main", table: "other" } };
    expect(await (await ask(bar, ada, elsewhere)).json()).toMatchObject({ results: { main: { rows } } });

    const link = (await (await post(`/api/reports/${reportId}/links`, { label: "View", role: "view" })).json()) as { token: string };
    const viewer = headers({ [SHARE_TOKEN_HEADER]: link.token });
    const secret: DataWidget = { ...bar, query: { ...bar.query, metrics: [{ fieldId: "secret_margin", agg: "sum" }] } };
    expect(await (await ask(secret, viewer)).json()).toMatchObject({ results: { main: { rows } } });
    const shared = await (await server.request(`/api/reports/${reportId}`, { headers: viewer })).text();
    const bindings = await (await server.request(`/api/reports/${reportId}/live-bindings`, { headers: viewer })).text();
    for (const text of [shared, bindings]) {
      expect(text).not.toContain("Sales EU");
      expect(text).not.toContain(FAKE_HOST);
    }

    const preview = await post(`/api/reports/${reportId}/live-bindings/ds/preview`, {});
    expect(await preview.json()).toMatchObject({ rows: [["EMEA", 200, 1], ["EMEA", 50.5, 2], ["AMER", 300, 3]] });

    for (const text of [logLines.join("\n"), await (await server.request("/api/motherduck/connections", { headers: ada })).text()]) {
      expect(text).not.toContain(FAKE_TOKEN);
      expect(text).not.toContain("wrong-secret");
    }
    expect((await (await server.request("/api/motherduck/connections", { headers: bob })).json()) as object).toMatchObject({ connections: [] });
  });
});
