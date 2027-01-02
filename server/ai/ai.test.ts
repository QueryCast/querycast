import { sql } from "kysely";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportEdit } from "../../src/document/reportEdits";
import { createEmptyReport } from "../../src/document/factory";
import type { DataSource, Report } from "../../src/document/types";
import { listLiveBindings } from "../live/bindings";
import { ORIGIN, startTestServer, type TestServer, type TestServerOptions } from "../test/harness";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

const ACCOUNTS: TestServerOptions["settings"] = { auth: "accounts", allowedDomains: ["example.com"], workspaces: "personal" };
type Headers = Record<string, string>;
const page = (headers: Headers = {}): Headers => ({ "content-type": "application/json", origin: ORIGIN, "x-requested-with": "QueryCast", ...headers });

async function serve(settings: TestServerOptions["settings"] = {}) {
  const server = await startTestServer({ settings });
  open.push(server);
  const send = async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    const response = await server.request(path, { method, headers: page(headers), ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const rpc = (token: string | null, method: string, params: unknown = {}, headers: Headers = {}) =>
    server.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token && { authorization: `Bearer ${token}` }), ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const toolWith = (token: string) => async (name: string, args: unknown = {}) => {
    const response = await rpc(token, "tools/call", { name, arguments: args });
    const { result } = JSON.parse(/^data: (.*)$/m.exec(await response.text())![1]!);
    const text = result.content[0].text as string;
    return result.isError ? { error: text } : JSON.parse(text);
  };
  const connect = async (headers: Headers = {}) => {
    const { body } = await send("POST", "/api/ai-connections", { name: "Robot", days: 30 }, headers);
    return { call: toolWith(body.token), token: body.token as string, id: body.connection.id as string };
  };
  /** A report holding an uploaded file as its source `orders`. */
  const reportWithData = async (headers: Headers = {}, name = "Orders data") => {
    const created = (await send("POST", "/api/reports", reportNamed(name), headers)).body;
    const csv = "day,region,amount\n2026-01-01,North,10\n2026-01-02,South,20\n2026-02-01,North,30\n";
    const uploaded = await server.request(`/api/reports/${created.id}/sources/orders/upload?name=orders.csv`, { method: "POST", body: csv, headers: page(headers) });
    const { fields, snapshot } = JSON.parse((await uploaded.text()).trim().split("\n").at(-1)!);
    const report: Report = { ...created.report, dataSources: [{ id: "orders", name: "Orders", kind: "csv", fileName: "orders.csv", rowCount: 3, fields, snapshot }] };
    expect((await send("PUT", `/api/reports/${created.id}?baseRev=1`, report, headers)).status).toBe(200);
    return created.id as string;
  };
  const stored = async (id: string, headers: Headers = {}) => (await send("GET", `/api/reports/${id}`, undefined, headers)).body as { rev: number; report: Report };
  const savedId = async (headers: Headers = {}) => (await send("GET", "/api/data-sources", undefined, headers)).body.dataSources[0].id as string;
  return { server, send, rpc, connect, toolWith, reportWithData, savedId, stored };
}

const reportNamed = (name: string, dataSources: DataSource[] = []): Report => ({ ...createEmptyReport(name), dataSources, pages: [{ id: "p", name: "Page 1", widgets: [] }] });
const LIVE: DataSource = {
  id: "bq",
  name: "Orders",
  kind: "bigquery",
  fileName: "",
  fields: [{ id: "n", name: "n", sourceName: "n", type: "number", role: "metric" }],
  bigquery: { projectId: "p", datasetId: "d", tableId: "t" },
};

const bar = (id: string, agg = "sum"): ReportEdit => ({
  op: "add_widget",
  pageId: "p",
  widget: { id, type: "bar", query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "amount", agg }] } },
});

const withSource = (edit: ReportEdit): ReportEdit => (edit.op === "add_widget" ? { ...edit, widget: { ...edit.widget, dataSourceId: "orders" } } : edit);

describe("connecting", () => {
  it("needs a token of its own: neither reaching the server nor a session opens /mcp, and a removed or expired token stops at once", async () => {
    const { server, send, rpc, connect } = await serve(ACCOUNTS);
    const ada = await server.signIn("ada@example.com");
    expect((await rpc(null, "tools/list", {}, ada)).status).toBe(401);
    expect((await rpc("qc_wrong", "tools/list")).status).toBe(401);
    const first = await connect(ada);
    expect((await rpc(first.token, "tools/list")).status).toBe(200);
    expect(JSON.stringify(await server.database.db.selectFrom("ai_tokens").selectAll().execute())).not.toContain(first.token);
    // Someone else's connection is not theirs to remove.
    const grace = await server.signIn("grace@example.com");
    await send("DELETE", `/api/ai-connections/${first.id}`, undefined, grace);
    expect((await rpc(first.token, "tools/list")).status).toBe(200);
    await send("DELETE", `/api/ai-connections/${first.id}`, undefined, ada);
    expect((await rpc(first.token, "tools/list")).status).toBe(401);
    const second = await connect(ada);
    server.advanceSeconds(31 * 86_400);
    expect((await rpc(second.token, "tools/list")).status).toBe(401);
  });

  it("needs a token on a server without sign-in too, and lets in nobody who was suspended", async () => {
    const plain = await serve();
    expect((await plain.rpc(null, "tools/list")).status).toBe(401);
    expect((await plain.rpc((await plain.connect()).token, "tools/list")).status).toBe(200);

    const { server, rpc, connect } = await serve(ACCOUNTS);
    const { token } = await connect(await server.signIn("ada@example.com"));
    const { id } = await server.database.db.selectFrom("users").select("id").executeTakeFirstOrThrow();
    await server.database.db.insertInto("suspensions").values({ user_id: id, created_at: server.now().toISOString() }).execute();
    expect((await rpc(token, "tools/list")).status).toBe(401);
  });

  it("lets a tool sign in with the person's approval, until they remove it", async () => {
    const baseUrl = "http://localhost:4321";
    const { server, rpc } = await serve({ ...ACCOUNTS, baseUrl });
    const ada = await server.signIn("ada@example.com");
    const at = (path: string, init: RequestInit = {}) => server.fetch(`${baseUrl}${path}`, init);
    const challenge = (await rpc(null, "tools/list")).headers.get("www-authenticate")!;
    const metadata = await (await at(new URL(/resource_metadata="([^"]+)"/.exec(challenge)![1]!).pathname)).json();
    expect(metadata.resource).toBe(`${baseUrl}/mcp`);
    const issuer = new URL(metadata.authorization_servers[0]);
    const provider = await (await at(`/.well-known/oauth-authorization-server${issuer.pathname}`)).json();
    const path = (url: string) => url.slice(baseUrl.length);

    const redirect = "http://localhost:9999/callback";
    const registered = await at(path(provider.registration_endpoint), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Test Tool", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    });
    const { client_id: clientId } = await registered.json();
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      scope: "reports offline_access",
      state: "s",
      resource: metadata.resource,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const asked = await at(`${path(provider.authorization_endpoint)}?${query}`, { headers: ada });
    const consentPage = new URL(asked.headers.get("location")!, baseUrl);
    expect(consentPage.pathname).toBe("/connect");
    const agreed = await at("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { ...ada, "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ accept: true, oauth_query: consentPage.search.slice(1) }),
    });
    const { url } = await agreed.json();
    const exchanged = await at(path(provider.token_endpoint), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: new URL(url).searchParams.get("code")!, redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource: metadata.resource }).toString(),
    });
    let tokens = await exchanged.json();
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(200);
    const refresh = () =>
      at(path(provider.token_endpoint), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, resource: metadata.resource }).toString(),
      });

    // As after a restore onto a server with another auth secret.
    const { rows } = await sql<{ private_key: string }>`select private_key from oauth_signing_keys`.execute(server.database.db);
    const sealed = JSON.stringify((JSON.parse(rows[0]!.private_key) as string).replace(/.{8}$/, "00000000"));
    await sql`update oauth_signing_keys set private_key = ${sealed}`.execute(server.database.db);
    const renewed = await refresh();
    expect(renewed.status).toBe(200);
    tokens = await renewed.json();
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(200);

    const listed = await (await at("/api/ai-connections", { headers: ada })).json();
    expect(listed.connections).toMatchObject([{ kind: "sign-in", name: "Test Tool" }]);
    expect(listed.connections[0].lastUsedAt).not.toBeNull();
    await at(`/api/ai-connections/${listed.connections[0].id}`, { method: "DELETE", headers: { ...page(ada), origin: baseUrl } });
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(401);
    const refreshed = await refresh();
    expect(refreshed.status).toBeGreaterThanOrEqual(400);
  });
});

describe("building", () => {
  it("makes a report from saved data, with charts that ran, and makes it once when asked twice", async () => {
    const { connect, reportWithData, savedId, stored, server } = await serve();
    const from = await reportWithData();
    const { call } = await connect();
    const saved = await savedId();
    expect((await call("explore_data")).dataSources).toMatchObject([{ id: saved, name: "Orders", rowCount: 3, usedInReports: 1 }]);
    const explored = await call("explore_data", { sourceId: saved });
    expect(explored.fields.find((f: { id: string }) => f.id === "amount")).toMatchObject({ filled: 3, distinct: 3, min: 10, max: 30 });
    const args = {
      name: "Sales",
      changes: [
        { op: "add_source", savedSourceId: saved, id: "sales" },
        { op: "update_page", pageId: "page1", patch: { name: "Overview" } },
        { op: "add_widget", pageId: "page1", widget: { id: "total", type: "scorecard", dataSourceId: "sales", query: { metrics: [{ fieldId: "amount", agg: "sum" }] } } },
        { op: "add_widget", pageId: "page1", widget: { id: "by_region", type: "bar", dataSourceId: "sales", query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "amount", agg: "sum" }] } } },
      ],
    };
    const made = await call("create_report", args);
    expect(made.checks).toMatchObject([{ widgetId: "total", rows: [[60]] }, { widgetId: "by_region", rows: [["North", 40], ["South", 20]] }]);
    expect((await call("create_report", args)).id).toBe(made.id);
    const [one, other] = await Promise.all([1, 2].map(() => call("create_report", { ...args, name: "At once" })));
    expect(one.id).toBe(other.id);
    expect(await server.reports.list()).toHaveLength(3);
    // The data isn't the first report's: that one can go.
    await server.reports.delete(from);
    expect((await call("check_page", { reportId: made.id })).widgets[0].rows).toEqual([[60]]);
    expect((await stored(made.id)).report.pages[0]!.name).toBe("Overview");
  });

  it("saves an edit whole or not at all, says what is wrong, and leaves a way back", async () => {
    const { connect, reportWithData, stored, send } = await serve();
    const id = await reportWithData();
    const { call } = await connect();
    const wrong = await call("edit_report", { reportId: id, changes: [bar("good"), { op: "add_widget", pageId: "p", widget: { type: "bar", query: { dimensions: [{ fieldId: "Region" }], metrics: [{ fieldId: "*", agg: "count" }] } } }] });
    expect(wrong.error).toContain('use the field id "region"');
    expect((await stored(id)).rev).toBe(2);

    expect(await call("edit_report", { reportId: id, changes: [bar("good")] })).toMatchObject({ status: "saved", summary: "Added 1 chart" });
    const { rev, changes } = (await send("GET", `/api/reports/${id}/sync`)).body;
    expect(rev).toBe(3);
    expect(changes).toMatchObject([{ tool: "Robot", status: "applied", summary: "Added 1 chart", revAfter: 3 }]);
    const { before, after } = (await send("GET", `/api/reports/${id}/ai-changes/${changes[0].id}`)).body;
    expect([before.pages[0].widgets.length, after.pages[0].widgets.length]).toEqual([0, 1]);
    // A retry of the same request changes nothing.
    await call("edit_report", { reportId: id, changes: [bar("good")] });
    expect((await stored(id)).rev).toBe(3);
  });

  it("shows both sides of a comparison, so the tool can check what people will see", async () => {
    const { connect, reportWithData } = await serve();
    const id = await reportWithData();
    const { call } = await connect();
    const compared = (type: string, dimensions: unknown[] = []) => ({
      op: "add_widget",
      pageId: "p",
      widget: {
        id: type,
        type,
        dataSourceId: "orders",
        query: { dimensions, metrics: [{ fieldId: "amount", agg: "sum" }] },
        dateRange: { kind: "fixed", from: "2026-02-01", to: "2026-02-28" },
        comparison: "previousPeriod",
      },
    });
    const { checks } = await call("edit_report", { reportId: id, changes: [compared("scorecard"), compared("table", [{ fieldId: "region" }])] });
    const [scorecard, table] = checks;
    expect(scorecard).toMatchObject({ rows: [[30]], dates: "2026-02-01 to 2026-02-28", comparedWith: { dates: "2026-01-01 to 2026-01-31", rows: [[30]] } });
    expect(table.columns).toEqual(["Region", "Sum of Amount", "Sum of Amount (previous period)", "Sum of Amount (change)", "Sum of Amount (change as a fraction)"]);
    expect(table.rows).toEqual([["North", 30, 10, 20, 2]]);
  });
});

describe("what a tool may touch", () => {
  it("only its person's reports", async () => {
    const { server, connect, reportWithData, savedId } = await serve(ACCOUNTS);
    const ada = await server.signIn("ada@example.com");
    const id = await reportWithData(ada);
    const { call } = await connect(await server.signIn("grace@example.com"));
    expect((await call("list_reports")).reports).toEqual([]);
    for (const [name, args] of [
      ["read_report", {}],
      ["explore_data", { sourceId: "orders" }],
      ["edit_report", { changes: [bar("x")] }],
      ["check_page", {}],
    ] as const) {
      expect((await call(name, { reportId: id, ...args })).error).toContain("no such report");
    }
    const savedSourceId = await savedId(ada);
    expect((await call("explore_data")).dataSources).toEqual([]);
    expect((await call("explore_data", { sourceId: savedSourceId })).error).toContain("no such saved data");
    expect((await call("create_report", { name: "Mine", changes: [{ op: "add_source", savedSourceId, id: "o" }] })).error).toContain("no such saved data");
  });

  it("a report shared by link only through a preview the person applies, which later edits join and nobody else sees", async () => {
    const { server, send, connect, reportWithData, stored } = await serve(ACCOUNTS);
    const ada = await server.signIn("ada@example.com");
    const id = await reportWithData(ada);
    const { call } = await connect(ada);
    const link = (await send("POST", `/api/reports/${id}/links`, { label: "Team", role: "edit" }, ada)).body;
    const grace = await server.signIn("grace@example.com");
    await server.request("/api/share/join", { method: "POST", headers: { ...page(grace), "x-querycast-share-token": link.token } });

    expect(await call("edit_report", { reportId: id, changes: [bar("a")] })).toMatchObject({ status: "waiting for approval" });
    expect((await call("edit_report", { reportId: id, changes: [bar("b")] })).status).toBe("waiting for approval");
    expect((await stored(id, ada)).rev).toBe(2);
    expect((await call("read_report", { reportId: id })).pages[0].widgets.map((w: { id: string }) => w.id)).toEqual(["a", "b"]);
    expect((await send("GET", `/api/reports/${id}/sync`, undefined, grace)).body).toEqual({ rev: 2, changes: [] });
    const { changes } = (await send("GET", `/api/reports/${id}/sync`, undefined, ada)).body;
    expect(changes).toMatchObject([{ status: "proposed", summary: "Added 2 charts" }]);
    expect((await send("GET", `/api/reports/${id}/ai-changes/${changes[0].id}`, undefined, grace)).status).toBe(404);
    await send("DELETE", `/api/reports/${id}/ai-changes/${changes[0].id}`, undefined, ada);
    expect((await call("read_report", { reportId: id })).pages[0].widgets).toEqual([]);

    // Two at once: neither takes the other's place.
    await Promise.all(["d", "e"].map((widget) => call("edit_report", { reportId: id, changes: [bar(widget)] })));
    // The same one sent twice at once counts once.
    await Promise.all([1, 2].map(() => call("edit_report", { reportId: id, changes: [{ op: "add_page", page: { name: "Once" } }] })));
    expect((await call("read_report", { reportId: id })).pages.map((p: { name: string }) => p.name)).toEqual(["Page 1", "Once"]);
    expect((await call("read_report", { reportId: id })).pages[0].widgets.map((w: { id: string }) => w.id).sort()).toEqual(["d", "e"]);

    // Once the person has changed the same thing, adding to it would drop what it proposed.
    const renamed = (name: string) => ({ op: "update_page", pageId: "p", patch: { name } });
    expect((await call("edit_report", { reportId: id, changes: [renamed("Robot's")] })).status).toBe("waiting for approval");
    const current = await stored(id, ada);
    await send("PUT", `/api/reports/${id}?baseRev=${current.rev}`, { ...current.report, pages: [{ ...current.report.pages[0]!, name: "Ada's" }] }, ada);
    expect((await call("edit_report", { reportId: id, changes: [bar("f")] })).error).toContain("changed in the same place");
    const waiting = (await send("GET", `/api/reports/${id}/sync`, undefined, ada)).body.changes[0].id;
    expect((await send("GET", `/api/reports/${id}/ai-changes/${waiting}`, undefined, ada)).body.after.pages[0].name).toBe("Robot's");

    // Grace edits someone else's report, so hers waits too.
    const hers = await connect(grace);
    expect((await hers.call("edit_report", { reportId: id, changes: [bar("c")] })).status).toBe("waiting for approval");
  });

  it("saved data in a report shared by link only once the person applies it", async () => {
    const { server, send, connect, reportWithData, savedId } = await serve(ACCOUNTS);
    const ada = await server.signIn("ada@example.com");
    await reportWithData(ada);
    const savedSourceId = await savedId(ada);
    const { id, report } = (await send("POST", "/api/reports", reportNamed("Shared"), ada)).body;
    await send("POST", `/api/reports/${id}/links`, { label: "Team", role: "edit" }, ada);
    const { call } = await connect(ada);
    const links = () => server.database.db.selectFrom("saved_source_links").select("saved_id").where("report_id", "=", id).execute();

    expect(await call("edit_report", { reportId: id, changes: [{ op: "add_source", savedSourceId, id: "orders" }, withSource(bar("a"))] })).toMatchObject({ status: "waiting for approval", checks: [{ rowCount: 2 }] });
    expect(await call("edit_report", { reportId: id, changes: [withSource(bar("b", "max"))] })).toMatchObject({ status: "waiting for approval", checks: [{ rowCount: 2 }] });
    expect(await call("explore_data", { reportId: id, sourceId: "orders" })).toMatchObject({ sampleRows: { rows: expect.any(Array) } });
    expect(await links()).toEqual([]);

    const { changes } = (await send("GET", `/api/reports/${id}/sync`, undefined, ada)).body;
    const proposal = (await send("GET", `/api/reports/${id}/ai-changes/${changes[0].id}`, undefined, ada)).body;
    expect(proposal.sources).toEqual({ orders: savedSourceId });
    const named = { ...report, dataSources: proposal.after.dataSources };
    expect((await send("PUT", `/api/reports/${id}?baseRev=1`, named, ada)).status).toBe(200);
    expect(await links()).toEqual([]);
  });

  it("only data the server recorded for a report, whatever its document names", async () => {
    const { connect, reportWithData, stored, send, server } = await serve();
    const secret = (await stored(await reportWithData())).report.dataSources[0]!;
    const { id } = (await send("POST", "/api/reports", reportNamed("Other"))).body;
    const named: DataSource = { ...secret, sheet: { id: "s", gid: "0", published: false, private: true } };
    await server.database.db.updateTable("reports").set({ json: JSON.stringify(reportNamed("Other", [named])) }).where("id", "=", id).execute();
    const explored = await (await connect()).call("explore_data", { reportId: id, sourceId: "orders" });
    expect(explored.name).toBe("Orders");
    expect(explored.sampleRows).toBeUndefined();
  });

  it("a database someone else connected only once they share it", async () => {
    const { server, connect, savedId, stored, send } = await serve({ auth: "accounts", allowedDomains: ["example.com"], workspaces: "shared" });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    const created = (await send("POST", "/api/reports", reportNamed("Warehouse", [LIVE]), ada)).body;
    const adaId = (await server.database.db.selectFrom("users").select("id").where("email", "=", "ada@example.com").executeTakeFirstOrThrow()).id;
    const at = server.now().toISOString();
    await server.database.db
      .insertInto("live_bindings")
      .values({ report_id: created.id, data_source_id: "bq", connector: "bigquery", connection_id: null, credential_owner: adaId, target: "{}", freshness_seconds: 3600, revision: 1, last_synced_at: null, last_error_reason: null, last_error_at: null, created_at: at, updated_at: at })
      .execute();
    expect((await send("PUT", `/api/reports/${created.id}?baseRev=1`, created.report, ada)).status).toBe(200);
    const savedSourceId = await savedId(ada);
    const changes = [{ op: "add_source", savedSourceId, id: "bq2" }];
    const hers = await connect(grace);
    expect((await hers.call("explore_data")).dataSources).toEqual([]);
    expect((await hers.call("create_report", { name: "Hers", changes })).error).toContain("no such saved data");
    expect((await send("PATCH", `/api/data-sources/${savedSourceId}`, { shared: true }, grace)).status).toBe(404);

    expect((await send("PATCH", `/api/data-sources/${savedSourceId}`, { shared: true }, ada)).status).toBe(204);
    const made = await hers.call("create_report", { name: "Hers", changes });
    expect(made).toMatchObject({ status: "created", sourceIds: { bq2: "bq" } });
    expect(await listLiveBindings(server.database.db, made.id)).toMatchObject([{ dataSourceId: "bq", credentialOwner: adaId }]);

    // A proposal that uses it keeps saying which data it is, whoever may use that data meanwhile.
    const proposed = (await send("POST", "/api/reports", reportNamed("Shared"), grace)).body.id as string;
    await send("POST", `/api/reports/${proposed}/links`, { label: "Team", role: "edit" }, grace);
    expect((await hers.call("edit_report", { reportId: proposed, changes })).status).toBe("waiting for approval");
    expect((await send("PATCH", `/api/data-sources/${savedSourceId}`, { shared: false }, ada)).status).toBe(204);
    expect((await hers.call("edit_report", { reportId: proposed, changes: [{ op: "update_page", pageId: "p", patch: { name: "Sales" } }] })).status).toBe("waiting for approval");
    const [waiting] = (await send("GET", `/api/reports/${proposed}/sync`, undefined, grace)).body.changes;
    expect((await send("GET", `/api/reports/${proposed}/ai-changes/${waiting.id}`, undefined, grace)).body.sources).toEqual({ bq: savedSourceId });
    expect((await send("PATCH", `/api/data-sources/${savedSourceId}`, { shared: true }, ada)).status).toBe(204);

    // Taken back: her report keeps its charts but not the data.
    expect((await send("PATCH", `/api/data-sources/${savedSourceId}`, { shared: false }, ada)).status).toBe(204);
    expect(await listLiveBindings(server.database.db, made.id)).toEqual([]);
    expect((await stored(made.id, grace)).report.dataSources.map((ds) => ds.id)).toEqual(["bq"]);
  });
});
