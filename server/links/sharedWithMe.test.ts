import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { serializeReport } from "../../src/document/serialize";
import type { DataSource, Report } from "../../src/document/types";
import { SNAPSHOT_TYPE, createHttpFileRepository, createHttpReportRepository, type FetchLike } from "../../src/persistence/httpRepositories";
import { GC_GRACE_MS, collectGarbage } from "../jobs/gc";
import { ORIGIN, startTestServer, type TestServer, type TestServerOptions } from "../test/harness";

const SHARE_HEADER = "x-querycast-share-token";
type Headers = Record<string, string>;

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
const jsonInit = (method: string, body: unknown, headers: Headers = {}): RequestInit => ({
  method,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

/** Hosted (`personal`) or self-host (`shared`, Ada on the allow-list). Bea and Cal are other people with accounts. */
async function accountsServer(workspaces: "personal" | "shared") {
  const settings = workspaces === "personal" ? { auth: "accounts" as const, workspaces, allowedDomains: ["*"] } : { auth: "accounts" as const, allowedEmails: ["ada@example.com"] };
  const server = await start({ settings });
  return { server, ada: await server.signIn("ada@example.com"), bea: await server.signIn("bea@client.example"), cal: await server.signIn("cal@agency.example") };
}

/** The repositories as a signed-in user's app sees them. */
function clientFor(server: TestServer, headers: Headers) {
  const fetch: FetchLike = (url, init) => server.fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } });
  const options = { baseUrl: ORIGIN, fetch };
  return { reports: createHttpReportRepository(options), files: createHttpFileRepository(options) };
}

async function createReport(server: TestServer, headers: Headers, name: string) {
  const res = await server.request("/api/reports", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: serializeReport(createEmptyReport(name)) });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; rev: number; report: Report };
}

async function shareForEditing(server: TestServer, owner: Headers, reportId: string, joiner: Headers) {
  const res = await server.request(`/api/reports/${reportId}/links`, jsonInit("POST", { label: "Edits", role: "edit" }, owner));
  expect(res.status).toBe(201);
  const { token, link } = (await res.json()) as { token: string; link: { id: string } };
  const joined = await server.request("/api/share/join", { method: "POST", headers: { ...joiner, [SHARE_HEADER]: token } });
  expect(joined.status).toBe(200);
  return { token, linkId: link.id };
}

type Shared = { id: string; name: string; owner: string | null; updatedAt: string; rev: number };

async function sharedWith(server: TestServer, headers: Headers): Promise<Shared[]> {
  const res = await server.request("/api/shared-reports", { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as Shared[];
}

const CSV = "region,revenue\nAPAC,100\nEMEA,250\n";
const TYPED = "typed parquet bytes";
const IMAGE = "png bytes";

/** Gives the report a data snapshot, a typed snapshot and an image, uploaded and saved as the app does. */
async function withData(server: TestServer, headers: Headers, reportId: string): Promise<Report> {
  const client = clientFor(server, headers);
  await client.files.put(reportId, "ds_1", new File([CSV], "sales.parquet", { type: SNAPSHOT_TYPE }));
  await client.files.put(reportId, "ds_1.typed", new File([TYPED], "sales.typed.parquet", { type: SNAPSHOT_TYPE }));
  await client.files.put(reportId, "img_1", new File([IMAGE], "logo.png", { type: "image/png" }));
  const source: DataSource = {
    id: "ds_1",
    name: "sales",
    kind: "csv",
    fileName: "sales.csv",
    rowCount: 2,
    fields: [],
    snapshot: {
      hash: sha256(new TextEncoder().encode(CSV)),
      rowCount: 2,
      createdAt: "2026-11-27T00:00:00.000Z",
      typed: { hash: sha256(new TextEncoder().encode(TYPED)), signature: sha256(new TextEncoder().encode("schema")) },
    },
  };
  const current = (await client.reports.get(reportId))!;
  const page = current.report.pages[0]!;
  const image = { id: "w_img", kind: "image", image: { fileId: "img_1", alt: "Logo", fit: "fit" }, layout: { x: 0, y: 0, w: 2, h: 2 } };
  const report = { ...current.report, dataSources: [source], pages: [{ ...page, widgets: [...page.widgets, image] }] } as Report;
  expect(await client.reports.save(reportId, report, current.rev)).toMatchObject({ ok: true });
  return report;
}

describe("Shared with me", () => {
  it("lists the reports the user joined, with owner and last edited, most recent first; not their own", async () => {
    const { server, ada, bea, cal } = await accountsServer("personal");
    const first = await createReport(server, ada, "Q4 Sales");
    const second = await createReport(server, cal, "Agency plan");
    await createReport(server, bea, "Bea's own");
    await shareForEditing(server, ada, first.id, bea);
    await shareForEditing(server, cal, second.id, bea);

    // Ada edits hers later, so it comes first.
    const adaClient = clientFor(server, ada);
    const stored = (await adaClient.reports.get(first.id))!;
    expect((await adaClient.reports.save(first.id, { ...stored.report, pages: [{ ...stored.report.pages[0]!, name: "Later" }] }, stored.rev)).ok).toBe(true);

    const shared = await sharedWith(server, bea);
    expect(shared.map((r) => [r.name, r.owner])).toEqual([
      ["Q4 Sales", "ada@example.com"],
      ["Agency plan", "cal@agency.example"],
    ]);
    const adaSummary = (await adaClient.reports.list())[0]!;
    expect(shared[0]).toMatchObject({ id: first.id, updatedAt: adaSummary.updatedAt, rev: adaSummary.rev });
    // The owner's own reports are not "shared with" them, and nothing is shared with Cal.
    expect(await sharedWith(server, ada)).toEqual([]);
    expect(await sharedWith(server, cal)).toEqual([]);
    expect((await clientFor(server, bea).reports.listShared!()).map((r) => r.id)).toEqual([first.id, second.id]);
  });

  it("drops a report once the grant is removed, the link revoked or the report deleted", async () => {
    const { server, ada, bea } = await accountsServer("personal");
    const removed = await createReport(server, ada, "Removed");
    const revoked = await createReport(server, ada, "Revoked");
    const deleted = await createReport(server, ada, "Deleted");
    const kept = await createReport(server, ada, "Kept");
    await shareForEditing(server, ada, removed.id, bea);
    const { linkId } = await shareForEditing(server, ada, revoked.id, bea);
    await shareForEditing(server, ada, deleted.id, bea);
    await shareForEditing(server, ada, kept.id, bea);
    expect((await sharedWith(server, bea)).map((r) => r.name).sort()).toEqual(["Deleted", "Kept", "Removed", "Revoked"]);

    const me = (await (await server.request("/api/me", { headers: bea })).json()) as { email: string };
    const members = (await (await server.request(`/api/reports/${removed.id}/links`, { headers: ada })).json()) as { links: { members: { userId: string; email: string }[] }[] };
    const beaId = members.links[0]!.members.find((m) => m.email === me.email)!.userId;
    expect((await server.request(`/api/reports/${removed.id}/grants/${beaId}`, { method: "DELETE", headers: ada })).status).toBe(204);
    expect((await server.request(`/api/reports/${revoked.id}/links/${linkId}`, { method: "DELETE", headers: ada })).status).toBe(204);
    expect((await server.request(`/api/reports/${deleted.id}`, { method: "DELETE", headers: ada })).status).toBe(204);

    expect((await sharedWith(server, bea)).map((r) => r.name)).toEqual(["Kept"]);
  });

  it("is empty with no sign-in: the implicit user has no account", async () => {
    const server = await start();
    expect(await sharedWith(server, {})).toEqual([]);
  });

  it("lists, on self-host, the reports an outsider joined, though they have no library of their own", async () => {
    const { server, ada, bea } = await accountsServer("shared");
    const report = await createReport(server, ada, "Client plan");
    await shareForEditing(server, ada, report.id, bea);
    expect((await sharedWith(server, bea)).map((r) => [r.name, r.owner])).toEqual([["Client plan", "ada@example.com"]]);
    // What the app asks at sign-in to know whether to show a library of their own.
    expect(await (await server.request("/api/me", { headers: bea })).json()).toEqual({ email: "bea@client.example", library: false });
    expect(await (await server.request("/api/me", { headers: ada })).json()).toEqual({ email: "ada@example.com", library: true });
  });
});

describe("Save a copy", () => {
  it("copies a shared report into the user's own workspace with its data, named Copy of …", async () => {
    const { server, ada, bea } = await accountsServer("personal");
    const original = await createReport(server, ada, "Q4 Sales");
    const document = await withData(server, ada, original.id);
    await shareForEditing(server, ada, original.id, bea);
    const beaClient = clientFor(server, bea);

    const copied = await server.request(`/api/reports/${original.id}/copy`, { method: "POST", headers: bea });
    expect(copied.status).toBe(201);
    const copy = (await copied.json()) as { id: string; name: string; rev: number };
    expect(copy).toMatchObject({ name: "Copy of Q4 Sales", rev: 1 });
    expect(copy.id).not.toBe(original.id);

    // It is hers: in her library, with the owner's powers; the original is untouched and Ada cannot see the copy.
    expect((await beaClient.reports.list()).map((r) => r.name)).toEqual(["Copy of Q4 Sales"]);
    const opened = (await beaClient.reports.get(copy.id))!;
    expect(opened.access).toEqual({ role: "edit", manage: true });
    expect(opened.report.dataSources).toEqual(document.dataSources);
    expect(opened.report.name).toBe("Copy of Q4 Sales");
    expect((await clientFor(server, ada).reports.get(original.id))!.report.name).toBe("Q4 Sales");
    expect((await server.request(`/api/reports/${copy.id}`, { headers: ada })).status).toBe(404);

    // It opens with its data, no reattach: every file and snapshot reads back through the copy.
    const expectData = async () => {
      expect(await (await beaClient.files.get(copy.id, "ds_1"))!.text()).toBe(CSV);
      expect(await (await beaClient.files.get(copy.id, "ds_1.typed"))!.text()).toBe(TYPED);
      expect(await (await beaClient.files.get(copy.id, "img_1"))!.text()).toBe(IMAGE);
      const snapshot = opened.report.dataSources[0]!.snapshot!;
      expect(await (await beaClient.files.getByHash!(snapshot.hash, "sales.parquet", SNAPSHOT_TYPE, copy.id))!.text()).toBe(CSV);
      expect(await (await beaClient.files.getByHash!(snapshot.typed!.hash, "sales.typed.parquet", SNAPSHOT_TYPE, copy.id))!.text()).toBe(TYPED);
    };
    await expectData();

    // The copy's bytes are its own: Ada deleting her account (and gc collecting her bytes) leaves it whole.
    expect((await server.request("/api/me", { method: "DELETE", headers: ada })).status).toBe(204);
    await collectGarbage(server.database.db, server.blobs, Date.now() + GC_GRACE_MS + 86400_000);
    await expectData();
    expect((await sharedWith(server, bea))).toEqual([]);
  });

  it("copies only the bytes the report references now: nothing the copier could not have read from it", async () => {
    const { server, ada, bea } = await accountsServer("personal");
    const original = await createReport(server, ada, "Q4 Sales");
    // A file registered to the report that the report no longer names (a removed source): not readable through it.
    const STALE = "old,secret\n1,2\n";
    await clientFor(server, ada).files.put(original.id, "ds_old", new File([STALE], "old.csv", { type: "text/csv" }));
    await withData(server, ada, original.id);
    await shareForEditing(server, ada, original.id, bea);
    const stale = sha256(new TextEncoder().encode(STALE));
    expect((await server.request(`/api/blobs/${stale}?report=${original.id}`, { headers: bea })).status).toBe(404);

    const beaClient = clientFor(server, bea);
    const copy = await beaClient.reports.saveCopy!(original.id);
    expect(await beaClient.files.get(copy.id, "ds_old")).toBeNull();
    expect((await server.request(`/api/blobs/${stale}`, { headers: bea })).status).toBe(404);
    expect((await server.request(`/api/blobs/${stale}?report=${copy.id}`, { headers: bea })).status).toBe(404);
    // What it does name comes along, derived snapshots included.
    expect(await (await beaClient.files.get(copy.id, "ds_1"))!.text()).toBe(CSV);
    expect(await (await beaClient.files.get(copy.id, "ds_1.typed"))!.text()).toBe(TYPED);
    expect(await (await beaClient.files.get(copy.id, "img_1"))!.text()).toBe(IMAGE);
  });

  it("goes through the app's client, and saving twice makes two copies", async () => {
    const { server, ada, bea } = await accountsServer("personal");
    const original = await createReport(server, ada, "Q4 Sales");
    await shareForEditing(server, ada, original.id, bea);
    const beaClient = clientFor(server, bea);
    const first = await beaClient.reports.saveCopy!(original.id);
    const second = await beaClient.reports.saveCopy!(original.id);
    expect(first.name).toBe("Copy of Q4 Sales");
    expect(second.id).not.toBe(first.id);
    expect((await beaClient.reports.list()).length).toBe(2);
  });

  it("lets an owner save a copy of their own report in their own workspace", async () => {
    const { server, ada } = await accountsServer("personal");
    const original = await createReport(server, ada, "Q4 Sales");
    await withData(server, ada, original.id);
    const copy = await clientFor(server, ada).reports.saveCopy!(original.id);
    expect(copy.name).toBe("Copy of Q4 Sales");
    expect(await (await clientFor(server, ada).files.get(copy.id, "ds_1"))!.text()).toBe(CSV);
  });

  it("answers a report the user cannot open as missing", async () => {
    const { server, ada, bea } = await accountsServer("personal");
    const original = await createReport(server, ada, "Private");
    expect((await server.request(`/api/reports/${original.id}/copy`, { method: "POST", headers: bea })).status).toBe(404);
    expect((await server.request(`/api/reports/does-not-exist/copy`, { method: "POST", headers: bea })).status).toBe(404);
    expect((await clientFor(server, bea).reports.list())).toEqual([]);
  });

  it("is refused to a self-host outsider, who has no workspace to copy into, and to a view link", async () => {
    const { server, ada, bea } = await accountsServer("shared");
    const original = await createReport(server, ada, "Client plan");
    await shareForEditing(server, ada, original.id, bea);
    const refused = await server.request(`/api/reports/${original.id}/copy`, { method: "POST", headers: bea });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toMatch(/workspace/i);

    const view = (await (await server.request(`/api/reports/${original.id}/links`, jsonInit("POST", { label: "Board", role: "view" }, ada))).json()) as { token: string };
    expect((await server.request(`/api/reports/${original.id}/copy`, { method: "POST", headers: { [SHARE_HEADER]: view.token } })).status).toBe(403);
    expect((await clientFor(server, ada).reports.list()).map((r) => r.name)).toEqual(["Client plan"]);
  });
});
