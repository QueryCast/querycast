// Ada (allow-listed) owns the reports; Bea and Cal are outsiders who join through edit links.

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { takeDownReport, restoreReport } from "../abuseCommands";
import { createReportSession } from "../../src/app/session";
import { createEmptyReport } from "../../src/document/factory";
import { serializeReport } from "../../src/document/serialize";
import type { DataSource, Report } from "../../src/document/types";
import { createHttpFileRepository, createHttpReportRepository, SNAPSHOT_TYPE, type FetchLike } from "../../src/persistence/httpRepositories";
import { createMemoryStore } from "../../src/persistence/kvStore";
import { createUnsavedBuffer, type UnsavedRecord } from "../../src/persistence/unsavedBuffer";
import { ORIGIN, startTestServer, type TestServer, type TestServerOptions } from "../test/harness";

const SHARE_HEADER = "x-querycast-share-token";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

const start = async (options?: TestServerOptions) => {
  const server = await startTestServer(options);
  open.push(server);
  return server;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Headers = Record<string, string>;
const jsonInit = (method: string, body: unknown, headers: Headers = {}): RequestInit => ({
  method,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

type LinkSummary = { id: string; role: "view" | "edit"; url?: string | null; members?: { userId: string; email: string; joinedAt: string }[] };
type Created = { link: LinkSummary; token: string; url: string };

async function accountsServer() {
  const server = await start({ settings: { auth: "accounts", allowedEmails: ["ada@example.com"] } });
  const as = (email: string, verified = true): Promise<Headers> => server.signIn(email, { verified });
  return { server, as, ada: await as("ada@example.com") };
}

/** The report repositories as a signed-in user sees them, so saves and uploads go through the app's own client. */
function clientFor(server: TestServer, headers: Headers) {
  const fetch: FetchLike = (url, init) => server.fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } });
  const options = { baseUrl: ORIGIN, fetch };
  return { reports: createHttpReportRepository(options), files: createHttpFileRepository(options) };
}

async function createReport(server: TestServer, headers: Headers, report: Report = createEmptyReport("Q4 Sales")) {
  const res = await server.request("/api/reports", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: serializeReport(report) });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; rev: number; report: Report };
}

async function createLink(server: TestServer, headers: Headers, reportId: string, body: { label: string; role?: string; expiresAt?: string }) {
  const res = await server.request(`/api/reports/${reportId}/links`, jsonInit("POST", body, headers));
  expect(res.status).toBe(201);
  return (await res.json()) as Created;
}

const join = (server: TestServer, token: string, headers: Headers = {}) =>
  server.request("/api/share/join", { method: "POST", headers: { ...headers, [SHARE_HEADER]: token } });

async function joined(server: TestServer, token: string, headers: Headers) {
  const res = await join(server, token, headers);
  expect(res.status).toBe(200);
  return (await res.json()) as { reportId: string };
}

async function listLinks(server: TestServer, headers: Headers, reportId: string) {
  const res = await server.request(`/api/reports/${reportId}/links`, { headers });
  expect(res.status).toBe(200);
  return ((await res.json()) as { links: LinkSummary[] }).links;
}

const getReport = (server: TestServer, headers: Headers, id: string) => server.request(`/api/reports/${id}`, { headers });

describe("edit links with accounts", () => {
  it("asks for sign-in: the token alone names the report but opens nothing", async () => {
    const { server, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const { token, link } = await createLink(server, ada, report.id, { label: "Client edits", role: "edit" });
    expect(link.role).toBe("edit");

    const share = await server.request("/api/share", { headers: { [SHARE_HEADER]: token } });
    expect(share.status).toBe(200);
    expect(await share.json()).toEqual({ role: "edit", name: "Q4 Sales" });

    expect((await server.request(`/api/reports/${report.id}`, { headers: { [SHARE_HEADER]: token } })).status).toBe(404);
    expect((await join(server, token)).status).toBe(401);
  });

  it("lets an outsider who signs in join, then edit that one report, with conflicts against the owner", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const other = await createReport(server, ada, createEmptyReport("Other"));
    const { token } = await createLink(server, ada, report.id, { label: "Client edits", role: "edit" });
    const bea = await as("bea@client.example");

    // Not on the allow-list, so nothing until she joins.
    expect((await server.request("/api/me", { headers: bea })).status).toBe(403);
    expect(await joined(server, token, bea)).toEqual({ reportId: report.id });
    expect(await joined(server, token, bea)).toEqual({ reportId: report.id });

    expect((await server.request("/api/me", { headers: bea })).status).toBe(200);
    const opened = await getReport(server, bea, report.id);
    expect(opened.status).toBe(200);
    expect(((await opened.json()) as { access: unknown }).access).toEqual({ role: "edit", manage: false });
    expect(((await (await getReport(server, ada, report.id)).json()) as { access: unknown }).access).toEqual({ role: "edit", manage: true });

    // Only that report: not the owner's library, not another report.
    expect((await getReport(server, bea, other.id)).status).toBe(404);
    expect((await server.request("/api/reports", { headers: bea })).status).toBe(403);

    const beaClient = clientFor(server, bea);
    const adaClient = clientFor(server, ada);
    const stored = (await beaClient.reports.get(report.id))!;
    const edited: Report = { ...stored.report, pages: [{ ...stored.report.pages[0]!, name: "Bea's page" }] };
    const saved = await beaClient.reports.save(report.id, edited, stored.rev);
    expect(saved.ok).toBe(true);
    expect((await adaClient.reports.get(report.id))!.report.pages[0]!.name).toBe("Bea's page");

    // A stale save conflicts, whoever makes it.
    expect(await adaClient.reports.save(report.id, stored.report, stored.rev)).toEqual({ ok: false, reason: "conflict", currentRev: stored.rev + 1 });

    // Uploads land in the report's workspace, and once the report names them both can read them.
    await beaClient.files.put(report.id, "ds_1", new File(["a,b\n1,2\n"], "data.csv", { type: "text/csv" }));
    const source: DataSource = { id: "ds_1", name: "data", kind: "csv", fileName: "data.csv", rowCount: 1, fields: [] };
    const current = (await beaClient.reports.get(report.id))!;
    expect((await beaClient.reports.save(report.id, { ...current.report, dataSources: [source] }, current.rev)).ok).toBe(true);
    expect(await (await adaClient.files.get(report.id, "ds_1"))!.text()).toBe("a,b\n1,2\n");
    expect(await (await beaClient.files.get(report.id, "ds_1"))!.text()).toBe("a,b\n1,2\n");
  });

  it("refuses a grantee the owner's powers: rename, delete, duplicate in place and link management", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const { token, link } = await createLink(server, ada, report.id, { label: "Client edits", role: "edit" });
    const bea = await as("bea@client.example");
    await joined(server, token, bea);
    const stored = (await clientFor(server, bea).reports.get(report.id))!;

    expect((await server.request(`/api/reports/${report.id}`, jsonInit("PATCH", { name: "Mine" }, bea))).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}/duplicate`, { method: "POST", headers: bea })).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}`, { method: "DELETE", headers: bea })).status).toBe(403);
    const beaList = await server.request(`/api/reports/${report.id}/links`, { headers: bea });
    expect(beaList.status).toBe(403);
    expect(await beaList.text()).not.toContain(token);
    // The owner, by contrast, gets the edit link's URL.
    expect((await listLinks(server, ada, report.id)).map((l) => l.url)).toEqual([`/s/${token}`]);
    expect((await server.request(`/api/reports/${report.id}/links`, jsonInit("POST", { label: "Mine", role: "view" }, bea))).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}/links/${link.id}/reset`, { method: "POST", headers: bea })).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}/links/${link.id}`, { method: "DELETE", headers: bea })).status).toBe(403);
    const renamed = await clientFor(server, bea).reports.save(report.id, { ...stored.report, name: "Mine" }, stored.rev);
    expect(renamed).toMatchObject({ ok: false, reason: "error" });

    const after = await (await getReport(server, ada, report.id)).json();
    expect(after).toMatchObject({ name: "Q4 Sales", rev: stored.rev });
    expect(await listLinks(server, ada, report.id)).toHaveLength(1);
  });

  it("lists who joined through each edit link, and Remove locks out one person while the others keep editing", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const edit = await createLink(server, ada, report.id, { label: "Client edits", role: "edit" });
    const view = await createLink(server, ada, report.id, { label: "Board", role: "view" });
    const bea = await as("bea@client.example");
    const cal = await as("cal@agency.example");
    await joined(server, edit.token, bea);
    await joined(server, edit.token, cal);
    // A member already edits everything in the workspace: joining adds no grant.
    expect(await joined(server, edit.token, ada)).toEqual({ reportId: report.id });

    const links = await listLinks(server, ada, report.id);
    const editLink = links.find((l) => l.id === edit.link.id)!;
    expect(editLink.members!.map((m) => m.email).sort()).toEqual(["bea@client.example", "cal@agency.example"]);
    expect(links.find((l) => l.id === view.link.id)!.members).toBeUndefined();

    const beaId = editLink.members!.find((m) => m.email === "bea@client.example")!.userId;
    expect((await server.request(`/api/reports/${report.id}/grants/${beaId}`, { method: "DELETE", headers: cal })).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}/grants/${beaId}`, { method: "DELETE", headers: ada })).status).toBe(204);

    // With no grant left, someone outside the allow-list is refused at sign-in.
    expect((await getReport(server, bea, report.id)).status).toBe(403);
    expect((await server.request("/api/me", { headers: bea })).status).toBe(403);
    expect((await getReport(server, cal, report.id)).status).toBe(200);
    const after = (await listLinks(server, ada, report.id)).find((l) => l.id === edit.link.id)!;
    expect(after.members!.map((m) => m.email)).toEqual(["cal@agency.example"]);
  });

  it("revoking the link locks out every grantee at once", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const edit = await createLink(server, ada, report.id, { label: "Client edits", role: "edit" });
    const bea = await as("bea@client.example");
    const cal = await as("cal@agency.example");
    await joined(server, edit.token, bea);
    await joined(server, edit.token, cal);

    expect((await server.request(`/api/reports/${report.id}/links/${edit.link.id}`, { method: "DELETE", headers: ada })).status).toBe(204);
    expect((await getReport(server, bea, report.id)).status).toBe(403);
    expect((await getReport(server, cal, report.id)).status).toBe(403);
    expect((await join(server, edit.token, bea)).status).toBe(404);
  });

  it("resetting the link removes its grants; the new URL lets people join again, the old one does not", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const edit = await createLink(server, ada, report.id, { label: "Client edits", role: "edit" });
    const other = await createLink(server, ada, report.id, { label: "Agency", role: "edit" });
    const bea = await as("bea@client.example");
    const cal = await as("cal@agency.example");
    await joined(server, edit.token, bea);
    await joined(server, other.token, cal);

    const reset = await server.request(`/api/reports/${report.id}/links/${edit.link.id}/reset`, { method: "POST", headers: ada });
    expect(reset.status).toBe(200);
    const { token } = (await reset.json()) as Created;

    expect((await getReport(server, bea, report.id)).status).toBe(403);
    expect((await getReport(server, cal, report.id)).status).toBe(200);
    expect((await join(server, edit.token, bea)).status).toBe(404);
    await joined(server, token, bea);
    expect((await getReport(server, bea, report.id)).status).toBe(200);
  });

  it("deleting the report removes its links and grants", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const edit = await createLink(server, ada, report.id, { label: "Client edits", role: "edit" });
    const bea = await as("bea@client.example");
    await joined(server, edit.token, bea);

    expect((await server.request(`/api/reports/${report.id}`, { method: "DELETE", headers: ada })).status).toBe(204);
    expect((await server.request("/api/share", { headers: { [SHARE_HEADER]: edit.token } })).status).toBe(404);
    expect((await join(server, edit.token, bea)).status).toBe(404);
    expect((await getReport(server, bea, report.id)).status).toBe(403);
    expect((await server.request("/api/me", { headers: bea })).status).toBe(403);
  });

  it("a grantee who still holds another grant gets the deleted report as missing, and keeps the other", async () => {
    const { server, as, ada } = await accountsServer();
    const first = await createReport(server, ada);
    const second = await createReport(server, ada, createEmptyReport("Second"));
    const bea = await as("bea@client.example");
    await joined(server, (await createLink(server, ada, first.id, { label: "One", role: "edit" })).token, bea);
    await joined(server, (await createLink(server, ada, second.id, { label: "Two", role: "edit" })).token, bea);

    expect((await server.request(`/api/reports/${first.id}`, { method: "DELETE", headers: ada })).status).toBe(204);
    expect((await getReport(server, bea, first.id)).status).toBe(404);
    expect((await getReport(server, bea, second.id)).status).toBe(200);
  });

  it("refuses joining with an expired, unknown or view link, and an unverified email", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    const expiring = await createLink(server, ada, report.id, { label: "Short", role: "edit", expiresAt: tomorrow });
    const view = await createLink(server, ada, report.id, { label: "Board", role: "view" });
    const bea = await as("bea@client.example");

    expect((await join(server, "not-a-token", bea)).status).toBe(404);
    expect((await join(server, view.token, bea)).status).toBe(404);
    expect((await join(server, expiring.token, await as("dan@client.example", false))).status).toBe(403);
    server.advanceSeconds(2 * 24 * 3600);
    expect((await join(server, expiring.token, bea)).status).toBe(410);
    expect((await getReport(server, bea, report.id)).status).toBe(403);
  });

  it("ends a grantee's access when the link they joined through expires: report, bytes and sign-in", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const adaClient = clientFor(server, ada);
    await adaClient.files.put(report.id, "ds_1", new File(["shared\n1\n"], "shared.csv", { type: "text/csv" }));
    const stored = (await adaClient.reports.get(report.id))!;
    const source: DataSource = { id: "ds_1", name: "shared", kind: "csv", fileName: "shared.csv", rowCount: 1, fields: [] };
    expect((await adaClient.reports.save(report.id, { ...stored.report, dataSources: [source] }, stored.rev)).ok).toBe(true);
    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    const expiring = await createLink(server, ada, report.id, { label: "Short", role: "edit", expiresAt: tomorrow });
    const bea = await as("bea@client.example");
    await joined(server, expiring.token, bea);
    const hash = sha256(new TextEncoder().encode("shared\n1\n"));
    expect((await getReport(server, bea, report.id)).status).toBe(200);
    expect((await server.request(`/api/blobs/${hash}?report=${report.id}`, { headers: bea })).status).toBe(200);

    server.advanceSeconds(2 * 24 * 3600);
    // Her only grant came through the expired link: outside the allow-list, she is refused at sign-in.
    expect((await server.request("/api/me", { headers: bea })).status).toBe(403);
    expect((await getReport(server, bea, report.id)).status).toBe(403);
    expect((await server.request(`/api/blobs/${hash}?report=${report.id}`, { headers: bea })).status).toBe(403);
    expect((await server.request("/api/shared-reports", { headers: bea })).status).toBe(403);
    expect((await getReport(server, ada, report.id)).status).toBe(200);
  });

  it("lets a grantee whose link expired back in through a new edit link, and moves them to it", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    const expiring = await createLink(server, ada, report.id, { label: "Short", role: "edit", expiresAt: tomorrow });
    const bea = await as("bea@client.example");
    await joined(server, expiring.token, bea);

    server.advanceSeconds(2 * 24 * 3600);
    expect((await getReport(server, bea, report.id)).status).toBe(403);

    const lasting = await createLink(server, ada, report.id, { label: "Lasting", role: "edit" });
    await joined(server, lasting.token, bea);
    expect((await getReport(server, bea, report.id)).status).toBe(200);
    const links = await listLinks(server, ada, report.id);
    expect(links.find((l) => l.id === lasting.link.id)?.members?.map((m) => m.email)).toEqual(["bea@client.example"]);
    expect(links.find((l) => l.id === expiring.link.id)?.members ?? []).toEqual([]);
  });

  it("limits a grantee's blob reads to what the granted report references", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const other = await createReport(server, ada, createEmptyReport("Other"));
    const adaClient = clientFor(server, ada);
    await adaClient.files.put(report.id, "ds_1", new File(["shared\n1\n"], "shared.csv", { type: "text/csv" }));
    await adaClient.files.put(other.id, "ds_1", new File(["secret\n2\n"], "secret.csv", { type: "text/csv" }));
    const { token } = await createLink(server, ada, report.id, { label: "Client edits", role: "edit" });
    const bea = await as("bea@client.example");
    await joined(server, token, bea);

    // A file is referenced once the report names its source.
    const stored = (await adaClient.reports.get(report.id))!;
    const source: DataSource = { id: "ds_1", name: "shared", kind: "csv", fileName: "shared.csv", rowCount: 1, fields: [] };
    const withSource: Report = { ...stored.report, dataSources: [source] };
    expect((await adaClient.reports.save(report.id, withSource, stored.rev)).ok).toBe(true);

    const shared = sha256(new TextEncoder().encode("shared\n1\n"));
    const secret = sha256(new TextEncoder().encode("secret\n2\n"));
    expect((await server.request(`/api/blobs/${shared}`, { headers: bea })).status).toBe(200);
    expect((await server.request(`/api/blobs/${shared}?report=${report.id}`, { headers: bea })).status).toBe(200);
    expect((await server.request(`/api/blobs/${secret}`, { headers: bea })).status).toBe(404);
    expect((await server.request(`/api/blobs/${secret}?report=${other.id}`, { headers: bea })).status).toBe(404);
    expect((await server.request(`/api/reports/${other.id}/files/ds_1`, { headers: bea })).status).toBe(404);

    // Through a named report, only what that report references: a second grant does not widen it.
    const second = await createReport(server, ada, createEmptyReport("Second"));
    await joined(server, (await createLink(server, ada, second.id, { label: "Second", role: "edit" })).token, bea);
    expect((await server.request(`/api/blobs/${shared}?report=${second.id}`, { headers: bea })).status).toBe(404);
    expect((await server.request(`/api/blobs/${shared}`, { headers: bea })).status).toBe(200);

    // Taking down a report cuts off its blobs even when the caller omits `?report=` (and keeps another grant).
    await takeDownReport(server.database.db, report.id, new Date());
    expect((await server.request(`/api/blobs/${shared}`, { headers: bea })).status).toBe(404);
    expect((await server.request(`/api/blobs/${shared}?report=${report.id}`, { headers: bea })).status).toBe(404);

    // When every report a grantee has is taken down, an outsider is refused at sign-in too.
    await takeDownReport(server.database.db, second.id, new Date());
    expect((await server.request("/api/me", { headers: bea })).status).toBe(403);
    expect((await server.request(`/api/blobs/${shared}`, { headers: bea })).status).toBe(403);

    await restoreReport(server.database.db, report.id);
    expect((await server.request("/api/me", { headers: bea })).status).toBe(200);
    expect((await server.request(`/api/blobs/${shared}`, { headers: bea })).status).toBe(200);
  });

  it("asks for uploads into the report's workspace only with edit access to that report", async () => {
    const { server, as, ada } = await accountsServer();
    const report = await createReport(server, ada);
    const other = await createReport(server, ada, createEmptyReport("Other"));
    const { token } = await createLink(server, ada, report.id, { label: "Client edits", role: "edit" });
    const bea = await as("bea@client.example");
    await joined(server, token, bea);
    const bytes = new TextEncoder().encode("x\n1\n");
    const body = { sha256: sha256(bytes), size: bytes.byteLength };

    expect((await server.request("/api/blobs/uploads", jsonInit("POST", body, bea))).status).toBe(403);
    expect((await server.request("/api/blobs/uploads", jsonInit("POST", { ...body, reportId: report.id }, bea))).status).toBe(200);
    expect((await server.request("/api/blobs/uploads", jsonInit("POST", { ...body, reportId: other.id }, bea))).status).toBe(403);
  });
});

describe("edit links with personal workspaces (hosted)", () => {
  async function hostedServer() {
    const server = await start({ settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["*"] } });
    return { server, ada: await server.signIn("ada@example.com"), bea: await server.signIn("bea@client.example") };
  }

  it("lets a user join a report in someone else's workspace, store bytes there and read them back by hash", async () => {
    const { server, ada, bea } = await hostedServer();
    const report = await createReport(server, ada);
    const own = await createReport(server, bea, createEmptyReport("Bea's own"));
    await joined(server, (await createLink(server, ada, report.id, { label: "Client edits", role: "edit" })).token, bea);

    // Her library is still her own workspace's; the shared report opens by its id.
    const library = (await (await server.request("/api/reports", { headers: bea })).json()) as { id: string }[];
    expect(library.map((r) => r.id)).toEqual([own.id]);
    expect(((await (await getReport(server, bea, report.id)).json()) as { access: unknown }).access).toEqual({ role: "edit", manage: false });

    const beaClient = clientFor(server, bea);
    await beaClient.files.put(report.id, "ds_1", new File(["a,b\n1,2\n"], "data.csv", { type: "text/csv" }));
    const source: DataSource = { id: "ds_1", name: "data", kind: "csv", fileName: "data.csv", rowCount: 1, fields: [] };
    const current = (await beaClient.reports.get(report.id))!;
    expect((await beaClient.reports.save(report.id, { ...current.report, dataSources: [source] }, current.rev)).ok).toBe(true);
    expect(await (await clientFor(server, ada).files.get(report.id, "ds_1"))!.text()).toBe("a,b\n1,2\n");

    const hash = sha256(new TextEncoder().encode("a,b\n1,2\n"));
    // The bytes live in Ada's workspace: by hash they are found through the report that references them.
    expect((await server.request(`/api/blobs/${hash}?report=${report.id}`, { headers: bea })).status).toBe(200);
    expect((await server.request(`/api/blobs/${hash}`, { headers: bea })).status).toBe(404);
    expect(await (await beaClient.files.getByHash!(hash, "data.csv", "text/csv", report.id))!.text()).toBe("a,b\n1,2\n");
  });

  it("ends a user's access to a shared report and its bytes when the link they joined through expires", async () => {
    const { server, ada, bea } = await hostedServer();
    const report = await createReport(server, ada);
    const adaClient = clientFor(server, ada);
    await adaClient.files.put(report.id, "ds_1", new File(["a,b\n1,2\n"], "data.csv", { type: "text/csv" }));
    const stored = (await adaClient.reports.get(report.id))!;
    const source: DataSource = { id: "ds_1", name: "data", kind: "csv", fileName: "data.csv", rowCount: 1, fields: [] };
    expect((await adaClient.reports.save(report.id, { ...stored.report, dataSources: [source] }, stored.rev)).ok).toBe(true);
    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    await joined(server, (await createLink(server, ada, report.id, { label: "Short", role: "edit", expiresAt: tomorrow })).token, bea);
    const hash = sha256(new TextEncoder().encode("a,b\n1,2\n"));
    expect((await server.request(`/api/blobs/${hash}?report=${report.id}`, { headers: bea })).status).toBe(200);

    server.advanceSeconds(2 * 24 * 3600);
    expect((await getReport(server, bea, report.id)).status).toBe(404);
    expect((await server.request(`/api/blobs/${hash}?report=${report.id}`, { headers: bea })).status).toBe(404);
    expect((await (await server.request("/api/shared-reports", { headers: bea })).json()) as unknown[]).toEqual([]);
  });

  it("deleting the grantee's account removes them from the link; deleting the owner's removes the link and the access", async () => {
    const { server, ada, bea } = await hostedServer();
    const report = await createReport(server, ada);
    const edit = await createLink(server, ada, report.id, { label: "Client edits", role: "edit" });
    await joined(server, edit.token, bea);
    expect((await listLinks(server, ada, report.id))[0]!.members!.map((m) => m.email)).toEqual(["bea@client.example"]);

    expect((await server.request("/api/me", { method: "DELETE", headers: bea })).status).toBe(204);
    expect((await listLinks(server, ada, report.id))[0]!.members).toEqual([]);

    // A new account with the same email starts empty: the old grant went with the old one.
    const beaAgain = await server.signIn("bea@client.example");
    await joined(server, edit.token, beaAgain);
    expect((await getReport(server, beaAgain, report.id)).status).toBe(200);
    expect((await server.request("/api/me", { method: "DELETE", headers: ada })).status).toBe(204);
    expect((await getReport(server, beaAgain, report.id)).status).toBe(404);
    expect((await server.request("/api/share", { headers: { [SHARE_HEADER]: edit.token } })).status).toBe(404);
  });
});

describe("Save as copy after a conflict, for someone with an edit link", () => {
  it("brings the image their unsaved change added, and asks again for its data", async () => {
    const server = await start({ settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["*"] } });
    const ada = await server.signIn("ada@acme.example");
    const bea = await server.signIn("bea@client.example");
    const { report, rev } = await createReport(server, ada);
    await joined(server, (await createLink(server, ada, report.id, { label: "Bea", role: "edit" })).token, bea);

    const { reports, files } = clientFor(server, bea);
    const session = createReportSession({ reports, files, buffer: createUnsavedBuffer(createMemoryStore<UnsavedRecord>()) });
    session.activate((await reports.get(report.id))!);

    const hash = createHash("sha256").update("rows Bea added").digest("hex");
    await files.put(report.id, "ds_new", new File(["rows Bea added"], "new.parquet", { type: SNAPSHOT_TYPE }));
    await session.cacheFile(report, "img_new", new File(["pixels"], "logo.png", { type: "image/png" }));
    const draft: Report = {
      ...report,
      name: "Bea's",
      dataSources: [{ id: "ds_new", name: "New", kind: "csv", fileName: "new.csv", fields: [], snapshot: { hash, rowCount: 1, createdAt: "2026-01-01T00:00:00.000Z" } }],
      pages: [{ ...report.pages[0]!, widgets: [{ id: "w_img", kind: "image", layout: { x: 0, y: 0, w: 4, h: 4 }, image: { fileId: "img_new", fit: "fit", alt: "" } }] }],
    };
    expect(await clientFor(server, ada).reports.save(report.id, { ...report, name: "Ada's" }, rev)).toMatchObject({ ok: true });
    expect(await session.save(draft)).toMatchObject({ ok: false, reason: "conflict" });

    const copy = await session.saveAsCopy(draft);
    if (!copy.ok) throw new Error(copy.error);
    expect(await (await files.get(copy.id, "img_new"))?.text()).toBe("pixels");
    expect((await reports.get(copy.id))!.report.dataSources).toMatchObject([{ id: "ds_new", fileName: "new.csv" }]);
    expect((await reports.get(copy.id))!.report.dataSources[0]!.snapshot).toBeUndefined();
  });
});
