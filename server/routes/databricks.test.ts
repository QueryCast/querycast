import { randomBytes } from "node:crypto";
import { afterEach, expect, it } from "bun:test";
import { createEmptyReport } from "../../src/document/factory";
import { parseReport, serializeReport } from "../../src/document/serialize";
import type { DataSource, DataWidget, Report } from "../../src/document/types";
import { liveQuerySchemaSignature } from "../../src/query/liveProtocol";
import { createDatabricksClient } from "../databricks/client";
import { createAesGcmCipher } from "../google/credentials";
import { SHARE_TOKEN_HEADER } from "../links/store";
import { createFakeDatabricks, FAKE_CONNECTION, type FakeAnswer } from "../test/fakeDatabricks";
import { ORIGIN, startTestServer } from "../test/harness";

const open: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

const TABLE = { catalog: "sales prod", schema: "gold", table: "orders" };
const SOURCE_COLUMNS: FakeAnswer["columns"] = [["region", "STRING"], ["revenue", "DECIMAL(12,2)"], ["secret_margin", "DOUBLE"], ["tags", "ARRAY<STRING>"]];

it("connects, binds a table by catalog, keeps it through save and load, and keeps viewers to the saved report", async () => {
  let gone = false;
  let slow = false;
  const fake = createFakeDatabricks((sql) => {
    if (sql.includes("information_schema")) {
      return {
        columns: [["table_catalog", "STRING"], ["table_schema", "STRING"], ["table_name", "STRING"], ["table_type", "STRING"]],
        rows: [...Array.from({ length: 300 }, (_, i) => [`cat_${i}`, "default", "orders", "MANAGED"]), ["sales prod", "gold", "orders", "MANAGED"], ["sales prod", "gold", "by_region", "VIEW"], ["bad\\name", "gold", "orders", "MANAGED"]],
        chunkRows: 100,
      };
    }
    if (gone) return { error: { error_code: "BAD_REQUEST", message: "[TABLE_OR_VIEW_NOT_FOUND] The table or view `sales prod`.`gold`.`orders` cannot be found." } };
    if (sql === "SELECT * FROM `sales prod`.`gold`.`orders` LIMIT 0") return { columns: SOURCE_COLUMNS, rows: [] };
    if (!sql.includes("FROM `sales prod`.`gold`.`orders`") || sql.includes("secret_margin")) return { error: { error_code: "BAD_REQUEST", message: `Unexpected: ${sql}` } };
    return { columns: [["d0", "STRING"], ["m0", "DECIMAL(22,2)"]], rows: [["EMEA", "250.00"], ["APAC", "100.50"]], polls: slow ? Infinity : 1 };
  });
  const client = createDatabricksClient(fake.options);
  const server = await startTestServer({
    settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["example.com"] },
    databricks: { cipher: createAesGcmCipher(new Uint8Array(randomBytes(32))), client },
  });
  open.push(fake.close, client.close, server.close);
  const headers = (extra: Record<string, string>): Record<string, string> => ({ origin: ORIGIN, "x-requested-with": "QueryCast", "content-type": "application/json", ...extra });
  const ada = headers(await server.signIn("ada@example.com"));
  const bob = headers(await server.signIn("bob@example.com"));
  const post = (path: string, body: unknown, who = ada, method = "POST") => server.request(path, { method, headers: who, body: typeof body === "string" ? body : JSON.stringify(body) });

  expect((await post("/api/databricks/connections", { ...FAKE_CONNECTION, host: "evil.example.com" })).status).toBe(400);
  const connectRes = await post("/api/databricks/connections", FAKE_CONNECTION);
  expect(connectRes.status).toBe(201);
  const connectText = await connectRes.text();
  const connected = JSON.parse(connectText) as { connection: { id: string }; tables: unknown[] };
  expect(connected.tables).toHaveLength(302);
  expect(connected.tables).toContainEqual({ catalog: "sales prod", schema: "gold", name: "by_region", kind: "view" });
  const listed = await (await server.request("/api/databricks/connections", { headers: ada })).text();
  for (const sent of [connectText, listed]) expect(sent).not.toContain(FAKE_CONNECTION.clientSecret);

  // An edit that leaves the secret blank keeps the stored one.
  const edited = await post(`/api/databricks/connections/${connected.connection.id}`, { ...FAKE_CONNECTION, clientSecret: "" }, ada, "PUT");
  expect(edited.status).toBe(200);

  const base = createEmptyReport("Orders");
  const { id: reportId, rev } = (await (await post("/api/reports", serializeReport(base))).json()) as { id: string; rev: number };
  const bindings = `/api/reports/${reportId}/live-bindings`;
  const bind = { connector: "databricks", dataSourceId: "ds", connectionId: connected.connection.id, ...TABLE };
  expect((await post(bindings, { ...bind, catalog: undefined })).status).toBe(400);
  expect([403, 404]).toContain((await post(bindings, bind, bob)).status);
  const bound = (await (await post(bindings, bind)).json()) as { fields: DataSource["fields"]; skipped: unknown };
  expect(bound.fields.map((f) => [f.id, f.type, f.nativeType])).toEqual([["region", "text", "STRING"], ["revenue", "number", "DECIMAL"], ["secret_margin", "number", "DOUBLE"]]);
  expect(bound.skipped).toEqual([{ name: "tags", type: "ARRAY<STRING>" }]);

  const source: DataSource = { id: "ds", name: "Orders", kind: "databricks", fileName: "sales prod.gold.orders", fields: bound.fields, liveTable: TABLE };
  const bar: DataWidget = {
    id: "w",
    type: "bar",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 8 },
    query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [{ column: "m0", dir: "desc" }] },
    style: {},
  };
  const dropdown: DataWidget = { ...bar, id: "drop", type: "dropdown", layout: { x: 0, y: 8, w: 8, h: 3 }, query: { dimensions: [{ fieldId: "region" }], metrics: [], filters: [], sort: [] } };
  const report: Report = { ...base, id: reportId, dataSources: [source], pages: [{ ...base.pages[0]!, widgets: [bar, dropdown] }] };
  expect((await post(`/api/reports/${reportId}?baseRev=${rev}`, serializeReport(report), ada, "PUT")).status).toBe(200);
  const parsed = parseReport(serializeReport(report));
  if (!parsed.ok) throw new Error(parsed.error);
  const loaded = parsed.report.dataSources[0]!;
  expect(loaded.liveTable).toEqual(TABLE);

  const sourceRevision = liveQuerySchemaSignature(loaded);
  const query = (who: Record<string, string>, widget = bar, extra = {}) =>
    post(`/api/reports/${reportId}/live/query`, { kind: "widget", dataSourceId: "ds", sourceRevision, widgetId: "w", widget, interaction: { filters: {}, drill: {} }, today: "2026-03-01", ...extra }, who);
  expect(await (await query(ada)).json()).toMatchObject({ status: "ready", results: { main: { rows: [["EMEA", 250], ["APAC", 100.5]] } } });

  const link = (await (await post(`/api/reports/${reportId}/links`, { label: "View", role: "view" })).json()) as { token: string };
  const viewer = headers({ [SHARE_TOKEN_HEADER]: link.token });
  const tampered: DataWidget = { ...bar, query: { ...bar.query, metrics: [{ fieldId: "secret_margin", agg: "sum" }] } };
  expect(await (await query(viewer, tampered)).json()).toMatchObject({ results: { main: { rows: [["EMEA", 250], ["APAC", 100.5]] } } });
  expect(await (await server.request(bindings, { headers: viewer })).text()).not.toContain(FAKE_CONNECTION.host);

  gone = true;
  const uncached = { interaction: { filters: { f: { dataSourceId: "ds", sourceWidgetId: "drop", clause: { kind: "in", dimension: { fieldId: "region" }, values: ["APAC"] } } }, drill: {} } };
  const refused = await (await query(viewer, bar, uncached)).text();
  expect(refused).toContain("This data source is currently unavailable.");
  expect(refused).not.toContain("gold");
  gone = false;
  expect((await post(bindings, bind)).status).toBe(200);
  expect(await (await query(ada, bar, uncached)).json()).toMatchObject({ status: "ready", cached: false });

  // A query whose caller has gone is stopped, not left running on the warehouse.
  slow = true;
  const leaving = new AbortController();
  const polled = fake.answered(/statements\/[^/]+$/);
  const cancelled = fake.answered(/\/cancel$/);
  const abandoned = server.request(`/api/reports/${reportId}/live/query`, {
    method: "POST",
    headers: ada,
    body: JSON.stringify({ kind: "widget", dataSourceId: "ds", sourceRevision, widgetId: "w", widget: { ...bar, query: { ...bar.query, limit: 1 } }, interaction: { filters: {}, drill: {} }, today: "2026-03-01" }),
    signal: leaving.signal,
  });
  await polled;
  leaving.abort();
  await cancelled;
  await abandoned.catch(() => undefined);
});
