import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { parseReport, serializeReport } from "../../src/document/serialize";
import type { DataSource, DataWidget, Report } from "../../src/document/types";
import { liveQuerySchemaSignature } from "../../src/query/liveProtocol";
import { createAesGcmCipher } from "../google/credentials";
import { SHARE_TOKEN_HEADER } from "../links/store";
import { createSnowflakeClient } from "../snowflake/client";
import { FAKE_CONNECTION, startFakeSnowflake, table, type FakeAnswer } from "../test/fakeSnowflake";
import { ORIGIN, startTestServer } from "../test/harness";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const headers = (extra: Record<string, string> = {}) => ({ origin: ORIGIN, "x-requested-with": "QueryCast", "content-type": "application/json", ...extra });

const TABLE = { catalog: "SALES DB", schema: "PUBLIC", table: "Orders" };
const TABLE_SQL = '"SALES DB"."PUBLIC"."Orders"';
const objects = (...names: [name: string, kind: string, database: string, schema: string][]) =>
  table([["name", "text"], ["kind", "text"], ["database_name", "text"], ["schema_name", "text"]], ...names);

/** A warehouse with one table. Text in its errors must never reach a browser. */
function warehouse(sql: string): FakeAnswer {
  if (sql === "SHOW WAREHOUSES") return table([["name", "text"]], ["OTHER"], ["WH"]);
  if (sql.startsWith("SHOW TERSE OBJECTS IN ACCOUNT")) {
    return objects(["Orders", "TABLE", "SALES DB", "PUBLIC"], ["TOTALS", "VIEW", "SALES DB", "PUBLIC"], ["TABLES", "VIEW", "SALES DB", "INFORMATION_SCHEMA"], ["Orders", "TABLE", "ARCHIVE", "PUBLIC"]);
  }
  if (sql.startsWith("SHOW TERSE OBJECTS IN DATABASE")) return objects(["Orders", "TABLE", "ARCHIVE", "PUBLIC"]);
  if (sql === `DESCRIBE TABLE ${TABLE_SQL}`) {
    return table([["name", "text"], ["type", "text"], ["comment", "text"]], ["REGION", "VARCHAR(20)", null], ["Revenue", "NUMBER(12,2)", "In euros"], ["MARGIN", "FLOAT", null], ["TAGS", "VARIANT", null]);
  }
  if (sql.includes("gone")) return { error: { status: 422, code: "002003", sqlState: "02000", message: "Object 'SECRET_NAME' does not exist or not authorized." } };
  if (sql.includes("MARGIN")) return table([["D0", "text"], ["M0", "fixed"]], ["leaked", "1"]);
  return table([["D0", "text"], ["M0", "fixed"]], ["EMEA", "250.50"], ["APAC", "100"]);
}

async function start() {
  const fake = startFakeSnowflake(warehouse);
  const logLines: string[] = [];
  const server = await startTestServer({
    settings: { auth: "accounts", workspaces: "shared", allowedDomains: ["example.com"] },
    snowflake: { cipher: createAesGcmCipher(new Uint8Array(randomBytes(32))), client: createSnowflakeClient(fake.fetch) },
    logLines,
  });
  closers.push(fake.close, server.close);
  const ada = headers(await server.signIn("ada@example.com"));
  const send = async (method: string, path: string, body?: object, who: Record<string, string> = ada) => {
    const res = await server.request(path, { method, headers: who, ...(body && { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, text, json: (text ? JSON.parse(text) : null) as any };
  };
  return { fake, server, logLines, ada, send };
}

describe("Snowflake as a live source", () => {
  it("connects, binds a table, survives a save, answers charts, and keeps the login and the table from viewers", async () => {
    const { fake, server, logLines, send } = await start();

    const refused = await send("POST", "/api/snowflake/connections", { ...FAKE_CONNECTION, account: "evil.example#" });
    expect(refused.status).toBe(400);
    expect(fake.hosts.size).toBe(0);
    const noWarehouse = await send("POST", "/api/snowflake/connections", { ...FAKE_CONNECTION, warehouse: "nope" });
    expect(noWarehouse).toMatchObject({ status: 404, json: { error: expect.stringContaining("NOPE") } });

    const connected = await send("POST", "/api/snowflake/connections", FAKE_CONNECTION);
    expect(connected.status).toBe(201);
    expect(connected.json.tables).toEqual([
      { catalog: "SALES DB", schema: "PUBLIC", name: "Orders", kind: "table" },
      { catalog: "SALES DB", schema: "PUBLIC", name: "TOTALS", kind: "view" },
      { catalog: "ARCHIVE", schema: "PUBLIC", name: "Orders", kind: "table" },
    ]);
    const connectionId = connected.json.connection.id as string;
    // A blank key keeps the stored one.
    const edited = await send("PUT", `/api/snowflake/connections/${connectionId}`, { ...FAKE_CONNECTION, privateKey: "", database: "archive" });
    expect(edited.json.tables).toHaveLength(1);
    expect(fake.statements.at(-1)!.sql).toContain('IN DATABASE "ARCHIVE"');
    for (const answer of [connected, edited, await send("GET", "/api/snowflake/connections")]) expect(answer.text).not.toMatch(/PRIVATE KEY|privateKey/);

    const base = createEmptyReport("Orders");
    const created = (await server.request("/api/reports", { method: "POST", headers: headers(await server.signIn("ada@example.com")), body: serializeReport(base) }).then((r) => r.json())) as { id: string; rev: number };
    const reportId = created.id;
    const bind = (body: object, who?: Record<string, string>) => send("POST", `/api/reports/${reportId}/live-bindings`, { connector: "snowflake", dataSourceId: "ds_sf", connectionId, ...TABLE, ...body }, who);
    expect((await bind({ catalog: undefined })).status).toBe(400);
    const grace = headers(await server.signIn("grace@example.com"));
    expect((await bind({}, grace)).status).toBe(404);
    const bound = await bind({});
    expect(bound.status).toBe(200);
    expect(bound.json.fields).toMatchObject([
      { id: "REGION", type: "text", nativeType: "VARCHAR(20)" },
      { id: "Revenue", type: "number", description: "In euros" },
      { id: "MARGIN", type: "number" },
    ]);
    expect(bound.json.skipped).toEqual([{ name: "TAGS", type: "VARIANT" }]);

    const source: DataSource = { id: "ds_sf", name: "Orders", kind: "snowflake", fileName: "SALES DB.PUBLIC.Orders", fields: bound.json.fields, liveTable: TABLE };
    const bar: DataWidget = {
      id: "w_bar",
      type: "bar",
      dataSourceId: "ds_sf",
      layout: { x: 0, y: 0, w: 12, h: 8 },
      query: { dimensions: [{ fieldId: "REGION" }], metrics: [{ fieldId: "Revenue", agg: "sum" }], filters: [], sort: [{ column: "m0", dir: "desc" }] },
      style: {},
    };
    const report: Report = { ...base, id: reportId, dataSources: [source], pages: [{ ...base.pages[0]!, widgets: [bar] }] };
    expect(parseReport(serializeReport(report))).toMatchObject({ ok: true, report: { dataSources: [source] } });
    const saved = await server.request(`/api/reports/${reportId}?baseRev=${created.rev}`, { method: "PUT", headers: headers(await server.signIn("ada@example.com")), body: serializeReport(report) });
    expect(saved.status).toBe(200);

    const query = (widget: DataWidget, who?: Record<string, string>) =>
      send("POST", `/api/reports/${reportId}/live/query`, { dataSourceId: "ds_sf", sourceRevision: liveQuerySchemaSignature(source), kind: "widget", widgetId: bar.id, widget, interaction: { filters: {}, drill: {} }, today: "2026-03-01", bypassCache: true }, who);
    const answered = await query(bar);
    expect(answered.json).toMatchObject({ status: "ready", results: { main: { columns: ["d0", "m0"], rows: [["EMEA", 250.5], ["APAC", 100]] } } });
    expect(fake.statements.at(-1)!.sql).toContain(`FROM ${TABLE_SQL}`);

    const link = await send("POST", `/api/reports/${reportId}/links`, { label: "View", role: "view" });
    const viewer = headers({ [SHARE_TOKEN_HEADER]: link.json.token });
    const tampered: DataWidget = { ...bar, query: { ...bar.query, metrics: [{ fieldId: "MARGIN", agg: "sum" }] } };
    const viewed = await query(tampered, viewer);
    expect(viewed.json.results.main.rows[0]).toEqual(["EMEA", 250.5]);
    const bindings = await send("GET", `/api/reports/${reportId}/live-bindings`, undefined, viewer);
    expect(bindings.json.bindings.ds_sf).toEqual({ freshnessSeconds: 900, revision: expect.any(Number), lastSyncedAt: expect.any(String) });
    expect((await send("GET", "/api/snowflake/connections", undefined, viewer)).status).toBe(401);

    const missing: DataWidget = { ...bar, query: { ...bar.query, filters: [{ kind: "in", dimension: { fieldId: "REGION" }, values: ["gone"] }] } };
    const failed = await query(missing);
    expect(failed.status).toBe(404);
    expect(failed.text).not.toContain("SECRET_NAME");
    expect(logLines.join("\n")).toContain("SECRET_NAME");
    expect(logLines.join("\n")).not.toContain("PRIVATE KEY");

    // Connected again on the same table, its charts go on.
    expect((await bind({})).status).toBe(200);
    expect((await query(bar)).status).toBe(200);
  });
});
