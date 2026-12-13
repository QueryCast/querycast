import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { serializeReport } from "../../src/document/serialize";
import type { DataSource, Report } from "../../src/document/types";
import { PENDING_TTL_SECONDS } from "../google/credentials";
import { createFakeGoogle, type FakeGoogle } from "../test/fakeGoogle";
import { ORIGIN, startTestServer, type TestServer, type TestServerOptions } from "../test/harness";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

async function serve(options: TestServerOptions = {}): Promise<TestServer> {
  const server = await startTestServer(options);
  open.push(server);
  return server;
}

const send = (method: string, body?: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method,
  headers: { "content-type": "application/json", origin: ORIGIN, "x-requested-with": "QueryCast", ...headers },
  ...(body !== undefined && { body: JSON.stringify(body) }),
});

const FILE = "1AbcFile_id-9";
const SALES = [
  ["region", "amount"],
  ["EMEA", "10"],
];

type Headers = Record<string, string>;
type Summary = { id: string; name: string; brokenSources?: number };
type BrokenSource = { reportId: string; reportName: string; dataSourceId: string; sourceName: string; reason: string };

function sheetSource(id: string, name: string, sheetId: number): DataSource {
  return {
    id,
    name,
    kind: "sheets",
    fileName: name,
    fields: [{ id: "f_region", name: "region", sourceName: "region", type: "text", role: "dimension" }],
    sheet: { id: FILE, published: false, private: true, gid: String(sheetId), tabName: name, dataCredentials: "owner" },
  };
}

async function createReport(server: TestServer, name: string, sources: DataSource[], headers: Headers = {}): Promise<string> {
  const report: Report = { ...createEmptyReport(name), dataSources: sources };
  const res = await server.request("/api/reports", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: serializeReport(report) });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const connect = (server: TestServer, google: FakeGoogle, sub: string, email: string, headers: Headers = {}) =>
  server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub, email, issuedAt: server.now() }), flow: "popup" }, headers));

async function bind(server: TestServer, reportId: string, dataSourceId: string, sheetId: number, headers: Headers = {}) {
  const res = await server.request(`/api/reports/${reportId}/bindings/${dataSourceId}`, send("PUT", { fileId: FILE, sheetId }, headers));
  expect(res.status).toBe(200);
}

/** Breaks one binding the way a refresh does: the tab is gone, and Refresh now (past its cooldown) finds out. */
async function breakByDeletedTab(server: TestServer, google: FakeGoogle, reportId: string, dataSourceId: string, sheetId: number, headers: Headers = {}) {
  google.deleteSheet(FILE, sheetId);
  server.advanceSeconds(61);
  const res = await server.request(`/api/reports/${reportId}/bindings/${dataSourceId}/refresh`, send("POST", {}, headers));
  expect(res.status).toBeGreaterThanOrEqual(400);
}

async function library(server: TestServer, headers: Headers = {}): Promise<Summary[]> {
  const res = await server.request("/api/reports", { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as Summary[];
}

async function connection(server: TestServer, headers: Headers = {}) {
  return (await (await server.request("/api/google/connection", { headers })).json()) as {
    connected: boolean;
    email?: string;
    status?: string;
    brokenSources?: BrokenSource[];
  };
}

const bindingRows = (server: TestServer) =>
  server.database.db.selectFrom("sheet_bindings").select(["data_source_id", "status", "broken_reason", "credential_user_id"]).orderBy("data_source_id").execute();
const credentialRow = (server: TestServer) =>
  server.database.db.selectFrom("google_credentials").select(["user_id", "google_sub", "google_email", "revision", "status"]).executeTakeFirstOrThrow();

async function team(google: FakeGoogle) {
  const server = await serve({ google, settings: { auth: "accounts" } });
  return { server, ada: await server.signIn("ada@example.com"), grace: await server.signIn("grace@example.com") };
}

describe("the library's warning dot", () => {
  it("flags reports with a broken source on the reader's own connection, and only for that connection's owner", async () => {
    const google = createFakeGoogle();
    const { server, ada, grace } = await team(google);
    google.setSheet(FILE, 7, SALES);
    google.setSheet(FILE, 8, SALES);
    google.setSheet(FILE, 9, SALES);
    expect((await connect(server, google, "g-ada", "ada@example.com", ada)).status).toBe(200);
    expect((await connect(server, google, "g-grace", "grace@example.com", grace)).status).toBe(200);
    // One shared workspace (self-host allow-list): both edit every report.
    const sales = await createReport(server, "Sales", [sheetSource("ds1", "Orders", 7), sheetSource("ds2", "Targets", 8)], ada);
    const fine = await createReport(server, "Fine", [sheetSource("ds1", "Orders", 9)], ada);
    await bind(server, sales, "ds1", 7, ada);
    await bind(server, sales, "ds2", 8, grace);
    await bind(server, fine, "ds1", 9, ada);

    expect((await library(server, ada)).every((r) => r.brokenSources === undefined)).toBe(true);
    await breakByDeletedTab(server, google, sales, "ds1", 7, ada);

    const adaSees = await library(server, ada);
    expect(adaSees.find((r) => r.id === sales)!.brokenSources).toBe(1);
    expect(adaSees.find((r) => r.id === fine)!.brokenSources).toBeUndefined();
    // Grace edits the same report, but the broken source is on Ada's connection: no dot for her.
    expect((await library(server, grace)).every((r) => r.brokenSources === undefined)).toBe(true);

    // Grace's own source breaking flags it for her, and doesn't add to Ada's count.
    await breakByDeletedTab(server, google, sales, "ds2", 8, grace);
    expect((await library(server, grace)).find((r) => r.id === sales)!.brokenSources).toBe(1);
    expect((await library(server, ada)).find((r) => r.id === sales)!.brokenSources).toBe(1);
  });

  it("flags every source on a broken connection, on the shared connection with no sign-in too", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    google.setSheet(FILE, 7, SALES);
    expect((await connect(server, google, "g-1", "team@example.com")).status).toBe(200);
    const sales = await createReport(server, "Sales", [sheetSource("ds1", "Orders", 7)]);
    await bind(server, sales, "ds1", 7);
    // Google refuses the token at a Picker request once the cached access token expires: the credential breaks, so its sources can't refresh either.
    google.expire(google.refreshTokenFor("g-1"));
    server.advanceSeconds(3600);
    expect((await server.request("/api/google/picker-token", send("POST", {}))).status).toBe(409);
    expect((await library(server)).find((r) => r.id === sales)!.brokenSources).toBe(1);
    expect((await connection(server)).brokenSources).toEqual([
      { reportId: sales, reportName: "Sales", dataSourceId: "ds1", sourceName: "Orders", reason: "credential_broken" },
    ]);
  });
});

describe("Account > Google connection's broken sources", () => {
  it("lists only the user's own broken bindings, with report, source and reason", async () => {
    const google = createFakeGoogle();
    const { server, ada, grace } = await team(google);
    for (const sheetId of [7, 8, 9]) google.setSheet(FILE, sheetId, SALES);
    expect((await connect(server, google, "g-ada", "ada@example.com", ada)).status).toBe(200);
    expect((await connect(server, google, "g-grace", "grace@example.com", grace)).status).toBe(200);
    const sales = await createReport(server, "Sales", [sheetSource("ds1", "Orders", 7), sheetSource("ds2", "Targets", 8), sheetSource("ds3", "Stock", 9)], ada);
    await bind(server, sales, "ds1", 7, ada);
    await bind(server, sales, "ds2", 8, ada);
    await bind(server, sales, "ds3", 9, grace);
    await breakByDeletedTab(server, google, sales, "ds1", 7, ada);
    await breakByDeletedTab(server, google, sales, "ds3", 9, grace);

    expect((await connection(server, ada)).brokenSources).toEqual([
      { reportId: sales, reportName: "Sales", dataSourceId: "ds1", sourceName: "Orders", reason: "not_found" },
    ]);
    expect((await connection(server, grace)).brokenSources).toEqual([
      { reportId: sales, reportName: "Sales", dataSourceId: "ds3", sourceName: "Stock", reason: "not_found" },
    ]);
  });
});

describe("connecting a different Google account", () => {
  it("asks first, with how many sources the old connection keeps up to date; nothing changes until then", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    google.setSheet(FILE, 7, SALES);
    google.setSheet(FILE, 8, SALES);
    expect((await connect(server, google, "g-1", "ada@example.com")).status).toBe(200);
    const sales = await createReport(server, "Sales", [sheetSource("ds1", "Orders", 7), sheetSource("ds2", "Targets", 8)]);
    await bind(server, sales, "ds1", 7);
    await bind(server, sales, "ds2", 8);
    const before = await credentialRow(server);

    const res = await connect(server, google, "g-2", "grace@example.com");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "replace_account", breaks: 2, email: "grace@example.com", previousEmail: "ada@example.com" });
    // The shared connection with no sign-in: still asked. The old credential is untouched and still in use.
    expect(await credentialRow(server)).toEqual(before);
    expect(google.revoked).toEqual([]);
    expect((await bindingRows(server)).map((b) => b.status)).toEqual(["active", "active"]);
    expect((await server.request("/api/google/picker-token", send("POST", {}))).status).toBe(200);
    expect(google.refreshedWith.at(-1)).toBe(google.refreshTokenFor("g-1"));
    // The waiting token is sealed, never stored in the clear.
    const pending = await server.database.db.selectFrom("google_pending_credentials").selectAll().execute();
    expect(pending).toHaveLength(1);
    expect(JSON.stringify(pending)).not.toContain(google.refreshTokenFor("g-2"));
  });

  it("confirming revokes the old credential, replaces it and breaks its bindings until they are picked again", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    google.setSheet(FILE, 7, SALES);
    google.setSheet(FILE, 8, SALES);
    expect((await connect(server, google, "g-1", "ada@example.com")).status).toBe(200);
    const sales = await createReport(server, "Sales", [sheetSource("ds1", "Orders", 7), sheetSource("ds2", "Targets", 8)]);
    await bind(server, sales, "ds1", 7);
    await bind(server, sales, "ds2", 8);
    const before = await credentialRow(server);
    expect((await connect(server, google, "g-2", "grace@example.com")).status).toBe(409);

    const res = await server.request("/api/google/connect/replace", send("POST", {}));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accessToken: expect.stringMatching(/^ya29\./),
      expiresIn: expect.any(Number),
      email: "grace@example.com",
      scopes: ["https://www.googleapis.com/auth/drive.file", "openid"],
      broke: 2,
    });
    expect(google.revoked).toEqual([google.refreshTokenFor("g-1")]);
    const after = await credentialRow(server);
    expect(after).toMatchObject({ google_sub: "g-2", google_email: "grace@example.com", status: "active", revision: Number(before.revision) + 1 });
    expect(await bindingRows(server)).toEqual([
      { data_source_id: "ds1", status: "broken", broken_reason: "account_replaced", credential_user_id: "server" },
      { data_source_id: "ds2", status: "broken", broken_reason: "account_replaced", credential_user_id: "server" },
    ]);
    expect(await server.database.db.selectFrom("google_pending_credentials").selectAll().execute()).toEqual([]);

    // Editors are told to pick the sheet again; the library and Account list show them; reconnecting doesn't clear them.
    const view = (await (await server.request(`/api/reports/${sales}`)).json()) as { bindings: Record<string, { failure?: unknown }> };
    expect(view.bindings.ds1!.failure).toMatchObject({ kind: "broken", reason: "account_replaced" });
    expect((await library(server)).find((r) => r.id === sales)!.brokenSources).toBe(2);
    expect((await connection(server)).brokenSources!.map((s) => [s.sourceName, s.reason])).toEqual([
      ["Orders", "account_replaced"],
      ["Targets", "account_replaced"],
    ]);
    // Refresh now says what happened and what to do: never "connection expired".
    server.advanceSeconds(61);
    const refreshNow = await server.request(`/api/reports/${sales}/bindings/ds2/refresh`, send("POST", {}));
    expect(refreshNow.status).toBe(409);
    expect(await refreshNow.json()).toEqual({
      code: "broken",
      reason: "account_replaced",
      error: "The Google account that picked this sheet was replaced. Pick it again.",
    });
    expect((await connect(server, google, "g-2", "grace@example.com")).status).toBe(200);
    expect((await connection(server)).brokenSources).toHaveLength(2);

    // Picking the sheet again with the new account fixes that source.
    await bind(server, sales, "ds1", 7);
    expect((await bindingRows(server)).map((b) => b.status)).toEqual(["active", "broken"]);
    expect((await library(server)).find((r) => r.id === sales)!.brokenSources).toBe(1);
    // Nothing waits any more: a second confirm has nothing to confirm.
    expect(await (await server.request("/api/google/connect/replace", send("POST", {}))).json()).toMatchObject({ code: "no_pending" });
  });

  it("cancelling discards the new account's token and leaves the old credential and its bindings intact", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    google.setSheet(FILE, 7, SALES);
    expect((await connect(server, google, "g-1", "ada@example.com")).status).toBe(200);
    const sales = await createReport(server, "Sales", [sheetSource("ds1", "Orders", 7)]);
    await bind(server, sales, "ds1", 7);
    const before = await credentialRow(server);
    expect((await connect(server, google, "g-2", "grace@example.com")).status).toBe(409);

    expect((await server.request("/api/google/connect/pending", send("DELETE"))).status).toBe(204);
    expect(google.revoked).toEqual([google.refreshTokenFor("g-2")]);
    expect(await credentialRow(server)).toEqual(before);
    expect((await bindingRows(server)).map((b) => b.status)).toEqual(["active"]);
    expect(await server.database.db.selectFrom("google_pending_credentials").selectAll().execute()).toEqual([]);
    expect(await (await server.request("/api/google/connect/replace", send("POST", {}))).json()).toMatchObject({ code: "no_pending" });
    expect(await connection(server)).toMatchObject({ email: "ada@example.com", status: "active", brokenSources: [] });
  });

  it("a waiting account expires; a newer one replaces (and revokes) an older one", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    expect((await connect(server, google, "g-1", "ada@example.com")).status).toBe(200);
    expect((await connect(server, google, "g-2", "grace@example.com")).status).toBe(409);
    expect((await connect(server, google, "g-3", "alan@example.com")).status).toBe(409);
    expect(google.revoked).toEqual([google.refreshTokenFor("g-2")]);
    server.advanceSeconds(PENDING_TTL_SECONDS + 1);
    const late = await server.request("/api/google/connect/replace", send("POST", {}));
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ code: "no_pending" });
    expect(await credentialRow(server)).toMatchObject({ google_sub: "g-1" });
  });

  it("the same Google account reconnecting is never asked", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    expect((await connect(server, google, "g-1", "ada@example.com")).status).toBe(200);
    expect((await connect(server, google, "g-1", "ada@example.com")).status).toBe(200);
    expect(await server.database.db.selectFrom("google_pending_credentials").selectAll().execute()).toEqual([]);
  });

  it("with user accounts, only the signed-in user's own credential and bindings are replaced", async () => {
    const google = createFakeGoogle();
    const { server, ada, grace } = await team(google);
    google.setSheet(FILE, 7, SALES);
    google.setSheet(FILE, 8, SALES);
    expect((await connect(server, google, "g-ada", "ada@example.com", ada)).status).toBe(200);
    expect((await connect(server, google, "g-grace", "grace@example.com", grace)).status).toBe(200);
    const sales = await createReport(server, "Sales", [sheetSource("ds1", "Orders", 7), sheetSource("ds2", "Targets", 8)], ada);
    await bind(server, sales, "ds1", 7, ada);
    await bind(server, sales, "ds2", 8, grace);

    const res = await connect(server, google, "g-ada-2", "ada.work@example.com", ada);
    expect(await res.json()).toMatchObject({ code: "replace_account", breaks: 1 });
    // Grace has nothing waiting: she can't confirm Ada's replace.
    expect((await server.request("/api/google/connect/replace", send("POST", {}, grace))).status).toBe(409);
    expect((await server.request("/api/google/connect/replace", send("POST", {}, ada))).status).toBe(200);
    expect(await bindingRows(server)).toEqual([
      { data_source_id: "ds1", status: "broken", broken_reason: "account_replaced", credential_user_id: expect.any(String) },
      { data_source_id: "ds2", status: "active", broken_reason: null, credential_user_id: expect.any(String) },
    ]);
    expect(google.revoked).toEqual([google.refreshTokenFor("g-ada")]);
    expect((await connection(server, grace)).brokenSources).toEqual([]);
  });
});
