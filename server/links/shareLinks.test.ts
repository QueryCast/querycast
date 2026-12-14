import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { serializeReport } from "../../src/document/serialize";
import type { DataSource, DecorationWidget, Report } from "../../src/document/types";
import { DEFAULT_WORKSPACE_ID } from "../db/schema";
import { folderAssets } from "../routes/assets";
import { createReportStore } from "../reports/store";
import { startTestServer, type TestServer, type TestServerOptions } from "../test/harness";

const SHARE_HEADER = "x-querycast-share-token";

const open: TestServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const start = async (options?: TestServerOptions) => {
  const server = await startTestServer(options);
  open.push(server);
  return server;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jsonInit = (method: string, body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

/** A new session each time, as from another browser. */
const signIn = async (server: TestServer): Promise<string> => (await server.signIn("ada@example.com")).cookie;

async function createReport(server: TestServer, cookie: string, report: Report = createEmptyReport("Q4 Sales")) {
  const res = await server.request("/api/reports", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: serializeReport(report),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; rev: number; report: Report };
}

async function uploadBlob(server: TestServer, cookie: string, bytes: Uint8Array): Promise<string> {
  const hash = sha256(bytes);
  const ask = await server.request("/api/blobs/uploads", jsonInit("POST", { sha256: hash, size: bytes.byteLength }, { cookie }));
  expect(ask.status).toBe(200);
  const answer = (await ask.json()) as { exists: true } | { exists: false; url: string; method: string; headers: Record<string, string> };
  if (!answer.exists) {
    const put = await server.fetch(`http://querycast.test${answer.url}`, {
      method: answer.method,
      headers: answer.headers,
      body: bytes as BodyInit,
    });
    if (!put.ok) throw new Error(`blob upload failed with status ${put.status}`);
  }
  return hash;
}

async function registerFile(
  server: TestServer,
  cookie: string,
  reportId: string,
  fileId: string,
  bytes: Uint8Array,
  meta: { name: string; type: string },
): Promise<string> {
  const hash = await uploadBlob(server, cookie, bytes);
  const res = await server.request(
    `/api/reports/${reportId}/files/${encodeURIComponent(fileId)}`,
    jsonInit("PUT", { sha256: hash, name: meta.name, type: meta.type }, { cookie }),
  );
  expect(res.status).toBe(204);
  return hash;
}

type CreatedLink = {
  link: {
    id: string;
    reportId: string;
    label: string;
    role: "view" | "edit";
    expiresAt: string | null;
    createdAt: string;
    expired: boolean;
    embed: boolean;
  };
  token: string;
  url: string;
};

async function createShareLink(
  server: TestServer,
  cookie: string,
  reportId: string,
  body: { label: string; role?: string; expiresAt?: string | null },
) {
  return server.request(`/api/reports/${reportId}/links`, jsonInit("POST", body, { cookie }));
}

function builtApp() {
  const dir = mkdtempSync(join(tmpdir(), "querycast-share-assets-"));
  dirs.push(dir);
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>QueryCast</title>");
  writeFileSync(join(dir, "icon.svg"), "<svg></svg>");
  writeFileSync(join(dir, "assets", "app-abc123.js"), "console.log(1)");
  return folderAssets(dir);
}

describe("share links on AUTH=none", () => {
  it("refuses creating and managing share links with the required message, and resolves no share links", async () => {
    const server = await start({ settings: { auth: "none" } });
    const created = await server.reports.create(createEmptyReport("Local"));

    const createRes = await server.request(`/api/reports/${created.id}/links`, jsonInit("POST", { label: "Public" }));
    expect(createRes.status).toBe(403);
    expect((await createRes.json()) as { error: string }).toEqual({ error: "Turn on sign-in to share: set QUERYCAST_AUTH=accounts." });

    const listRes = await server.request(`/api/reports/${created.id}/links`);
    expect(listRes.status).toBe(403);
    expect((await listRes.json()) as { error: string }).toEqual({ error: "Turn on sign-in to share: set QUERYCAST_AUTH=accounts." });

    // Every management route answers the same, removing someone who joined included.
    for (const [method, path] of [
      ["POST", `/api/reports/${created.id}/links/some-link/reset`],
      ["DELETE", `/api/reports/${created.id}/links/some-link`],
      ["DELETE", `/api/reports/${created.id}/grants/some-user`],
    ] as const) {
      const res = await server.request(path, { method });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Turn on sign-in to share: set QUERYCAST_AUTH=accounts." });
    }

    const shareRes = await server.request("/api/share", { headers: { [SHARE_HEADER]: "any-token" } });
    expect(shareRes.status).toBe(404);
    expect(await shareRes.json()).toEqual({ status: "inactive", error: "This link is no longer active" });
  });
});

describe("view share links with accounts", () => {
  it("lets an owner create, list, reset and revoke view links, the list giving each link's URL but never its hash", async () => {
    const server = await start({ settings: { auth: "accounts" } });
    const cookie = await signIn(server);
    const report = await createReport(server, cookie);
    const future = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();

    const createdRes = await createShareLink(server, cookie, report.id, { label: "Board pack", expiresAt: future });
    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get("cache-control")).toBe("no-store");
    const created = (await createdRes.json()) as CreatedLink;
    expect(created.link).toMatchObject({ reportId: report.id, label: "Board pack", role: "view", expiresAt: future, expired: false });
    expect(created.token.length).toBeGreaterThanOrEqual(32);
    expect(created.url).toBe(`/s/${created.token}`);
    expect(created.link).toMatchObject({ url: created.url });

    // Listing gives the owner the link's URL (copyable at any time, from any browser), never the token hash.
    const listRes = await server.request(`/api/reports/${report.id}/links`, { headers: { cookie } });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { links: Record<string, unknown>[]; maxLinks: number };
    expect(listed.maxLinks).toBe(20);
    expect(listed.links).toHaveLength(1);
    expect(listed.links[0]).toMatchObject({ id: created.link.id, label: "Board pack", role: "view", expiresAt: future, expired: false });
    expect(listed.links[0]!.url).toBe(created.url);
    expect(listed.links[0]).not.toHaveProperty("token");
    expect(listed.links[0]).not.toHaveProperty("token_hash");
    expect(listed.links[0]).not.toHaveProperty("tokenHash");

    // Reset replaces the token while keeping label, role and expiry, and immediately invalidates the old URL.
    const resetRes = await server.request(`/api/reports/${report.id}/links/${created.link.id}/reset`, {
      method: "POST",
      headers: { cookie },
    });
    expect(resetRes.status).toBe(200);
    const reset = (await resetRes.json()) as CreatedLink;
    expect(reset.link).toMatchObject({ id: created.link.id, label: "Board pack", role: "view", expiresAt: future });
    expect(reset.token).not.toBe(created.token);
    expect(reset.url).toBe(`/s/${reset.token}`);
    const relisted = (await (await server.request(`/api/reports/${report.id}/links`, { headers: { cookie } })).json()) as { links: { url: string | null }[] };
    expect(relisted.links.map((l) => l.url)).toEqual([reset.url]);

    expect((await server.request("/api/share", { headers: { [SHARE_HEADER]: created.token } })).status).toBe(404);
    expect((await server.request(`/api/reports/${report.id}`, { headers: { [SHARE_HEADER]: created.token } })).status).toBe(401);

    const resolved = await server.request("/api/share", { headers: { [SHARE_HEADER]: reset.token } });
    expect(resolved.status).toBe(200);
    expect(resolved.headers.get("set-cookie")).toBeNull();

    // Revoke stops the new token working at once and removes the link from the list.
    const revokeRes = await server.request(`/api/reports/${report.id}/links/${created.link.id}`, {
      method: "DELETE",
      headers: { cookie },
    });
    expect(revokeRes.status).toBe(204);

    const afterRevoke = await server.request("/api/share", { headers: { [SHARE_HEADER]: reset.token } });
    expect(afterRevoke.status).toBe(404);
    expect(await afterRevoke.json()).toEqual({ status: "inactive", error: "This link is no longer active" });
    // Even if the caller also sends a valid session cookie, a revoked share-token header must not silently pass.
    expect((await server.request(`/api/reports/${report.id}`, { headers: { cookie, [SHARE_HEADER]: reset.token } })).status).toBe(401);

    const emptyList = (await (await server.request(`/api/reports/${report.id}/links`, { headers: { cookie } })).json()) as { links: unknown[] };
    expect(emptyList.links).toEqual([]);
  });

  it("gives each link's URL only to the report's owner: never to a view link, an anonymous caller or /api/share", async () => {
    const server = await start({ settings: { auth: "accounts" } });
    const cookie = await signIn(server);
    const report = await createReport(server, cookie);
    const first = (await (await createShareLink(server, cookie, report.id, { label: "Board" })).json()) as CreatedLink;
    // The harness clock stands still: without this both links share a creation time and list in either order.
    server.advanceSeconds(1);
    const second = (await (await createShareLink(server, cookie, report.id, { label: "Client" })).json()) as CreatedLink;

    // A later request, as from another browser after a reload: the owner still gets every link's URL.
    const listRes = await server.request(`/api/reports/${report.id}/links`, { headers: { cookie: await signIn(server) } });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    const listed = (await listRes.json()) as { links: { id: string; url: string | null }[] };
    expect(listed.links.map((l) => [l.id, l.url])).toEqual([
      [second.link.id, second.url],
      [first.link.id, first.url],
    ]);
    const listedToken = listed.links[1]!.url!.replace(/^\/s\//, "");
    expect((await server.request("/api/share", { headers: { [SHARE_HEADER]: listedToken } })).status).toBe(200);

    const leaks = async (res: Response) => {
      const text = await res.text();
      return [first.token, second.token].some((token) => text.includes(token));
    };
    const asLink = { [SHARE_HEADER]: first.token };
    const viewList = await server.request(`/api/reports/${report.id}/links`, { headers: asLink });
    expect(viewList.status).toBe(403);
    expect(await leaks(viewList)).toBe(false);
    const anonymous = await server.request(`/api/reports/${report.id}/links`);
    expect(anonymous.status).toBe(401);
    expect(await leaks(anonymous)).toBe(false);
    const share = await server.request("/api/share", { headers: asLink });
    expect(share.status).toBe(200);
    expect(await leaks(share)).toBe(false);
    const reportRes = await server.request(`/api/reports/${report.id}`, { headers: asLink });
    expect(reportRes.status).toBe(200);
    expect(await leaks(reportRes)).toBe(false);
  });

  it("lists a link made before URLs were kept without a URL until it is reset", async () => {
    const server = await start({ settings: { auth: "accounts" } });
    const cookie = await signIn(server);
    const report = await createReport(server, cookie);
    const token = "pre-existing-share-token-0123456789abcdef";
    await server.database.db
      .insertInto("share_links")
      .values({
        id: "00000000-0000-7000-8000-0000000000cc",
        workspace_id: DEFAULT_WORKSPACE_ID,
        report_id: report.id,
        label: "Old",
        role: "view",
        token_hash: createHash("sha256").update(token, "utf8").digest("hex"),
        expires_at: null,
        created_by: null,
        created_at: new Date().toISOString(),
        embed: 0,
      })
      .execute();
    const fresh = (await (await createShareLink(server, cookie, report.id, { label: "New" })).json()) as CreatedLink;

    const list = async () =>
      ((await (await server.request(`/api/reports/${report.id}/links`, { headers: { cookie } })).json()) as { links: { label: string; url: string | null }[] }).links;
    expect(Object.fromEntries((await list()).map((l) => [l.label, l.url]))).toEqual({ New: fresh.url, Old: null });
    expect((await server.request("/api/share", { headers: { [SHARE_HEADER]: token } })).status).toBe(200);

    const reset = (await (await server.request(`/api/reports/${report.id}/links/00000000-0000-7000-8000-0000000000cc/reset`, { method: "POST", headers: { cookie } })).json()) as CreatedLink;
    expect((await list()).find((l) => l.label === "Old")!.url).toBe(reset.url);
  });

  it("lets an anonymous browser open /s/<token>, load app assets, and read the report without any cookie", async () => {
    const server = await start({ settings: { auth: "accounts" }, assets: builtApp() });
    const cookie = await signIn(server);
    const report = await createReport(server, cookie, createEmptyReport("Client Dashboard"));
    const other = await createReport(server, cookie, createEmptyReport("Internal"));
    const { token } = (await (await createShareLink(server, cookie, report.id, { label: "Client" })).json()) as CreatedLink;

    // App shell and static assets load anonymously without setting cookies.
    for (const path of [`/s/${token}`, "/assets/app-abc123.js", "/icon.svg"]) {
      const res = await server.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("set-cookie")).toBeNull();
    }

    // Resolving the share link via header returns the report in view role, with no cookie.
    const share = await server.request("/api/share", { headers: { [SHARE_HEADER]: token } });
    expect(share.status).toBe(200);
    expect(share.headers.get("set-cookie")).toBeNull();
    expect(share.headers.get("cache-control")).toBe("no-store");
    const shareBody = (await share.json()) as { role: string; report: { id: string; name: string } };
    expect(shareBody.role).toBe("view");
    expect(shareBody.report).toMatchObject({ id: report.id, name: "Client Dashboard" });

    // Token works on the linked report's read endpoints, is refused on mutations, and hides other reports as 404.
    const headers = { [SHARE_HEADER]: token };
    expect((await server.request(`/api/reports/${report.id}`, { headers })).status).toBe(200);
    expect((await server.request(`/api/reports/${report.id}?baseRev=1`, { method: "PUT", headers, body: serializeReport(report.report) })).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}`, jsonInit("PATCH", { name: "Hacked" }, headers))).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}/duplicate`, { method: "POST", headers })).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}`, { method: "DELETE", headers })).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}/links`, { headers })).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}/links`, jsonInit("POST", { label: "Escalation" }, headers))).status).toBe(403);
    expect((await server.request("/api/reports", { headers })).status).toBe(403);
    expect((await server.request("/api/reports", { method: "POST", headers, body: serializeReport(createEmptyReport("New")) })).status).toBe(403);
    expect((await server.request("/api/blobs/uploads", jsonInit("POST", { sha256: "a".repeat(64), size: 10 }, headers))).status).toBe(403);

    // Another report in the same workspace answers identically to a missing report (no existence leak).
    const hidden = await server.request(`/api/reports/${other.id}`, { headers });
    const missing = await server.request("/api/reports/does-not-exist", { headers });
    expect([hidden.status, await hidden.json()]).toEqual([missing.status, await missing.json()]);
    expect(hidden.status).toBe(404);
  });

  it("distinguishes expired links from revoked/unknown links and never reveals whether a report exists", async () => {
    const server = await start({ settings: { auth: "accounts" } });
    const cookie = await signIn(server);
    const report = await createReport(server, cookie);
    const expiresAt = new Date(Date.now() + 60_000).toISOString();

    const { token, link } = (await (await createShareLink(server, cookie, report.id, { label: "Temp", expiresAt })).json()) as CreatedLink;
    expect((await server.request("/api/share", { headers: { [SHARE_HEADER]: token } })).status).toBe(200);

    server.advanceSeconds(61);

    const expired = await server.request("/api/share", { headers: { [SHARE_HEADER]: token } });
    expect(expired.status).toBe(410);
    expect(await expired.json()).toEqual({ status: "expired", error: "This link has expired" });

    // Expired token is rejected on report endpoints without revealing report existence.
    const expExisting = await server.request(`/api/reports/${report.id}`, { headers: { [SHARE_HEADER]: token } });
    const expMissing = await server.request("/api/reports/missing", { headers: { [SHARE_HEADER]: token } });
    expect([expExisting.status, await expExisting.json()]).toEqual([expMissing.status, await expMissing.json()]);
    expect(expExisting.status).toBe(401);

    const listed = (await (await server.request(`/api/reports/${report.id}/links`, { headers: { cookie } })).json()) as {
      links: { id: string; expired: boolean }[];
    };
    expect(listed.links.find((item) => item.id === link.id)?.expired).toBe(true);

    // Unknown token, revoked token, and a link whose report was deleted all answer identically.
    const unknown = await server.request("/api/share", { headers: { [SHARE_HEADER]: "completely-unknown-token" } });
    expect(unknown.status).toBe(404);
    const unknownBody = await unknown.json();
    expect(unknownBody).toEqual({ status: "inactive", error: "This link is no longer active" });

    const { token: deletedReportToken } = (await (await createShareLink(server, cookie, report.id, { label: "Will cascade" })).json()) as CreatedLink;
    expect((await server.request(`/api/reports/${report.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(204);

    const cascaded = await server.request("/api/share", { headers: { [SHARE_HEADER]: deletedReportToken } });
    expect([cascaded.status, await cascaded.json()]).toEqual([unknown.status, unknownBody]);
  });

  it("never serves a source's rows, only the images the linked report shows", async () => {
    const server = await start({ settings: { auth: "accounts" } });
    const cookie = await signIn(server);

    const dataSnapBytes = new TextEncoder().encode("PAR1-report-a-data");
    const imageBytes = new TextEncoder().encode("PNG-report-a-logo");
    const orphanBytes = new TextEncoder().encode("ORPHAN-file-on-report-a");
    const otherSnapBytes = new TextEncoder().encode("PAR1-report-b-secret");
    const otherImageBytes = new TextEncoder().encode("PNG-report-b-secret");
    const looseWorkspaceBytes = new TextEncoder().encode("UNREFERENCED-workspace-blob");

    const dataSnapHash = await uploadBlob(server, cookie, dataSnapBytes);
    const otherSnapHash = await uploadBlob(server, cookie, otherSnapBytes);
    const looseHash = await uploadBlob(server, cookie, looseWorkspaceBytes);

    const reportADoc = createEmptyReport("Report A");
    const sourceA: DataSource = {
      id: "ds_a",
      name: "Sales",
      kind: "csv",
      fileName: "sales.csv",
      rowCount: 10,
      fields: [],
      snapshot: {
        hash: dataSnapHash,
        rowCount: 10,
        createdAt: "2026-11-27T00:00:00.000Z",
      },
    };
    const imgWidgetA: DecorationWidget = {
      id: "w_img_a",
      kind: "image",
      layout: { x: 0, y: 0, w: 6, h: 4 },
      image: { fileId: "img_logo_a", fit: "fit", alt: "Logo" },
    };
    reportADoc.dataSources.push(sourceA);
    reportADoc.pages[0]!.widgets.push(imgWidgetA);

    const reportBDoc = createEmptyReport("Report B");
    reportBDoc.dataSources.push({
      id: "ds_b",
      name: "Payroll",
      kind: "csv",
      fileName: "payroll.csv",
      rowCount: 5,
      fields: [],
      snapshot: { hash: otherSnapHash, rowCount: 5, createdAt: "2026-11-27T00:00:00.000Z" },
    });
    reportBDoc.pages[0]!.widgets.push({
      id: "w_img_b",
      kind: "image",
      layout: { x: 0, y: 0, w: 6, h: 4 },
      image: { fileId: "img_secret_b", fit: "fit", alt: "" },
    });

    const reportA = await createReport(server, cookie, reportADoc);
    const reportB = await createReport(server, cookie, reportBDoc);

    await registerFile(server, cookie, reportA.id, "ds_a", dataSnapBytes, { name: "ds_a.parquet", type: "application/vnd.apache.parquet" });
    const imageHash = await registerFile(server, cookie, reportA.id, "img_logo_a", imageBytes, { name: "logo.png", type: "image/png" });
    const orphanHash = await registerFile(server, cookie, reportA.id, "img_removed", orphanBytes, { name: "old.png", type: "image/png" });

    await registerFile(server, cookie, reportB.id, "ds_b", otherSnapBytes, { name: "ds_b.parquet", type: "application/vnd.apache.parquet" });
    const otherImageHash = await registerFile(server, cookie, reportB.id, "img_secret_b", otherImageBytes, { name: "secret.png", type: "image/png" });

    const { token } = (await (await createShareLink(server, cookie, reportA.id, { label: "External" })).json()) as CreatedLink;
    const headers = { [SHARE_HEADER]: token };

    const signedRes = await server.request(`/api/blobs/${imageHash}`, { headers });
    expect(signedRes.status).toBe(200);
    const signed = (await signedRes.json()) as { url: string };
    expect(await (await server.request(signed.url)).text()).toBe("PNG-report-a-logo");

    for (const path of [
      `/api/blobs/${dataSnapHash}`,
      `/api/blobs/${dataSnapHash}?report=${reportA.id}`,
      `/api/reports/${reportA.id}/files/ds_a`,
    ]) {
      expect((await server.request(path, { headers })).status, path).toBe(404);
      expect((await server.request(path, { headers: { cookie } })).status, path).toBe(200);
    }

    const imgFileRes = await server.request(`/api/reports/${reportA.id}/files/img_logo_a`, { headers });
    expect(imgFileRes.status).toBe(200);
    const imgFile = (await imgFileRes.json()) as { download: { url: string } };
    expect(await (await server.request(imgFile.download.url)).text()).toBe("PNG-report-a-logo");

    // Denied: Report B's snapshot & image, unreferenced workspace blob, and unreferenced orphan file on Report A.
    for (const forbiddenHash of [otherSnapHash, otherImageHash, looseHash, orphanHash]) {
      expect((await server.request(`/api/blobs/${forbiddenHash}`, { headers })).status, forbiddenHash).toBe(404);
    }
    expect((await server.request(`/api/reports/${reportA.id}/files/img_removed`, { headers })).status).toBe(404);
    expect((await server.request(`/api/reports/${reportB.id}/files/img_secret_b`, { headers })).status).toBe(404);
  });

  it("refuses the 21st link by default and respects a configured limit", async () => {
    const server = await start({ settings: { auth: "accounts" } });
    const cookie = await signIn(server);
    const report = await createReport(server, cookie);

    for (let i = 1; i <= 20; i++) {
      const res = await createShareLink(server, cookie, report.id, { label: `Link ${i}` });
      expect(res.status, `link ${i}`).toBe(201);
    }
    const twentyFirst = await createShareLink(server, cookie, report.id, { label: "Link 21" });
    expect(twentyFirst.status).toBe(409);
    const refusal = (await twentyFirst.json()) as { error: string };
    expect(refusal.error).toMatch(/20/);

    const small = await start({ settings: { auth: "accounts", maxShareLinksPerReport: 2 } });
    const smallCookie = await signIn(small);
    const smallReport = await createReport(small, smallCookie);
    const first = (await (await createShareLink(small, smallCookie, smallReport.id, { label: "One" })).json()) as CreatedLink;
    expect((await createShareLink(small, smallCookie, smallReport.id, { label: "Two" })).status).toBe(201);
    const third = await createShareLink(small, smallCookie, smallReport.id, { label: "Three" });
    expect(third.status).toBe(409);
    expect(((await third.json()) as { error: string }).error).toMatch(/2/);

    expect((await small.request(`/api/reports/${smallReport.id}/links/${first.link.id}`, { method: "DELETE", headers: { cookie: smallCookie } })).status).toBe(204);
    expect((await createShareLink(small, smallCookie, smallReport.id, { label: "Replacement" })).status).toBe(201);
  });

  it("validates label, role and expiry date on link creation", async () => {
    const server = await start({ settings: { auth: "accounts" } });
    const cookie = await signIn(server);
    const report = await createReport(server, cookie);

    expect((await createShareLink(server, cookie, report.id, { label: "   " })).status).toBe(400);
    expect((await createShareLink(server, cookie, report.id, { label: "Owner?", role: "owner" })).status).toBe(400);
    expect((await createShareLink(server, cookie, report.id, { label: "Bad date", expiresAt: "not-a-date" })).status).toBe(400);
    expect((await createShareLink(server, cookie, report.id, { label: "Past", expiresAt: new Date(Date.now() - 1000).toISOString() })).status).toBe(400);
  });

  it("scopes a share link in another workspace to that workspace's report only", async () => {
    const OTHER_WORKSPACE = "00000000-0000-7000-8000-0000000000aa";
    const server = await start({ settings: { auth: "accounts" } });
    const cookie = await signIn(server);
    const defaultReport = await createReport(server, cookie, createEmptyReport("Default"));
    const defaultBytes = new TextEncoder().encode("default-ws-bytes");
    const defaultHash = await registerFile(server, cookie, defaultReport.id, "ds_def", defaultBytes, { name: "d.csv", type: "text/csv" });

    const db = server.database.db;
    const now = new Date().toISOString();
    await db.insertInto("workspaces").values({ id: OTHER_WORKSPACE, name: "Other", created_at: now }).execute();
    const otherBytes = new TextEncoder().encode("other-ws-snapshot");
    const otherHash = sha256(otherBytes);
    const upload = await server.blobs.signUpload({ workspaceId: OTHER_WORKSPACE, sha256: otherHash }, { size: otherBytes.byteLength });
    expect((await server.fetch(`http://querycast.test${upload.url}`, { method: upload.method, headers: upload.headers, body: otherBytes as BodyInit })).ok).toBe(true);
    await db.insertInto("blobs").values({ workspace_id: OTHER_WORKSPACE, sha256: otherHash, size: otherBytes.byteLength, kind: "snapshot", created_at: now }).execute();
    const otherDoc = createEmptyReport("Other WS Report");
    otherDoc.dataSources.push({
      id: "ds_other",
      name: "Other",
      kind: "csv",
      fileName: "other.csv",
      rowCount: 1,
      fields: [],
      snapshot: { hash: otherHash, rowCount: 1, createdAt: now },
    });
    const otherStore = createReportStore(db, { blobs: server.blobs, workspaceId: OTHER_WORKSPACE });
    const otherReport = await otherStore.create(otherDoc);

    const token = "other-workspace-share-token-0123456789abcdef";
    await db
      .insertInto("share_links")
      .values({
        id: "00000000-0000-7000-8000-0000000000bb",
        workspace_id: OTHER_WORKSPACE,
        report_id: otherReport.id,
        label: "Partner",
        role: "view",
        token_hash: createHash("sha256").update(token, "utf8").digest("hex"),
        expires_at: null,
        created_by: null,
        created_at: now,
        embed: 0,
      })
      .execute();

    const headers = { [SHARE_HEADER]: token };
    expect((await server.request("/api/share", { headers })).status).toBe(200);
    expect((await server.request(`/api/blobs/${defaultHash}`, { headers })).status).toBe(404);
    expect((await server.request(`/api/reports/${defaultReport.id}`, { headers })).status).toBe(404);
  });
});

describe("embedding view links", () => {
  const INTRANET = "https://intranet.example.com";
  const frameAncestors = async (server: TestServer, path: string) =>
    /frame-ancestors ([^;]+)/.exec((await server.request(path)).headers.get("content-security-policy") ?? "")?.[1];
  const setEmbed = (server: TestServer, headers: Record<string, string>, reportId: string, linkId: string, embed: unknown) =>
    server.request(`/api/reports/${reportId}/links/${linkId}`, jsonInit("PATCH", { embed }, headers));

  it("lets the embed origins frame only the embed page of a view link that allows it", async () => {
    const server = await start({ settings: { auth: "accounts", embedOrigins: [INTRANET, "https://*.example.org"] }, assets: builtApp() });
    const cookie = await signIn(server);
    const report = await createReport(server, cookie);
    const { link, token } = (await (await createShareLink(server, cookie, report.id, { label: "Wiki" })).json()) as CreatedLink;
    expect(link.embed).toBe(false);
    expect(await frameAncestors(server, `/e/${token}`)).toBe("'self'");

    expect((await setEmbed(server, { cookie }, report.id, link.id, true)).status).toBe(204);
    expect(await frameAncestors(server, `/e/${token}`)).toBe(`'self' ${INTRANET} https://*.example.org`);
    // The full view link and every page behind sign-in stay QueryCast's own.
    for (const path of [`/s/${token}`, `/%65/${token}`, `/e/${token}/more`, "/e/unknown-token", "/", `/r/${report.id}`, "/set-password"]) {
      expect(await frameAncestors(server, path), path).toBe("'self'");
    }
    const listed = (await (await server.request(`/api/reports/${report.id}/links`, { headers: { cookie } })).json()) as {
      links: { id: string; embed: boolean }[];
      embedOrigins: string[];
    };
    expect(listed.links).toEqual([expect.objectContaining({ id: link.id, embed: true })]);
    expect(listed.embedOrigins).toEqual([INTRANET, "https://*.example.org"]);

    // A view link's own token can't turn embedding on for itself.
    expect((await setEmbed(server, { [SHARE_HEADER]: token }, report.id, link.id, false)).status).toBe(403);

    // Resetting keeps the setting at the new address; the old one is just an unknown token.
    const reset = (await (await server.request(`/api/reports/${report.id}/links/${link.id}/reset`, { method: "POST", headers: { cookie } })).json()) as CreatedLink;
    expect(reset.link.embed).toBe(true);
    expect(await frameAncestors(server, `/e/${token}`)).toBe("'self'");
    expect(await frameAncestors(server, `/e/${reset.token}`)).toBe(`'self' ${INTRANET} https://*.example.org`);

    expect((await setEmbed(server, { cookie }, report.id, link.id, false)).status).toBe(204);
    expect(await frameAncestors(server, `/e/${reset.token}`)).toBe("'self'");

    const edit = (await (await createShareLink(server, cookie, report.id, { label: "Team", role: "edit" })).json()) as CreatedLink;
    const editEmbed = await setEmbed(server, { cookie }, report.id, edit.link.id, true);
    expect([editEmbed.status, await editEmbed.json()]).toEqual([400, { error: "Only view links can be embedded." }]);
    expect(await frameAncestors(server, `/e/${edit.token}`)).toBe("'self'");

    expect((await setEmbed(server, { cookie }, report.id, link.id, "yes")).status).toBe(400);
    expect((await setEmbed(server, { cookie }, report.id, "no-such-link", true)).status).toBe(404);
  });

  it("turns embedding on only for a link that works now, and always lets it be turned off", async () => {
    const server = await start({ settings: { auth: "accounts", embedOrigins: [INTRANET] }, assets: builtApp() });
    const db = server.database.db;
    const cookie = await signIn(server);
    const report = await createReport(server, cookie);
    const { link } = (await (await createShareLink(server, cookie, report.id, { label: "Old" })).json()) as CreatedLink;
    await db.updateTable("share_links").set({ expires_at: "2000-01-01T00:00:00.000Z" }).where("id", "=", link.id).execute();
    const expired = await setEmbed(server, { cookie }, report.id, link.id, true);
    expect([expired.status, await expired.json()]).toEqual([400, { error: "This link has expired, so it can't be embedded." }]);
    expect((await setEmbed(server, { cookie }, report.id, link.id, false)).status).toBe(204);

    const fresh = (await (await createShareLink(server, cookie, report.id, { label: "Fresh" })).json()) as CreatedLink;
    await db.updateTable("reports").set({ taken_down_at: new Date().toISOString() }).where("id", "=", report.id).execute();
    const takenDown = await setEmbed(server, { cookie }, report.id, fresh.link.id, true);
    expect([takenDown.status, await takenDown.json()]).toEqual([403, { error: "This report was taken down, so it can't be embedded." }]);
    expect((await setEmbed(server, { cookie }, report.id, fresh.link.id, false)).status).toBe(204);
  });

  it("keeps embedding off on a server with no embed origins", async () => {
    const server = await start({ settings: { auth: "accounts" }, assets: builtApp() });
    const cookie = await signIn(server);
    const report = await createReport(server, cookie);
    const { link, token } = (await (await createShareLink(server, cookie, report.id, { label: "Wiki" })).json()) as CreatedLink;

    const refused = await setEmbed(server, { cookie }, report.id, link.id, true);
    expect([refused.status, await refused.json()]).toEqual([403, { error: "Embedding is turned off on this server: set QUERYCAST_EMBED_ORIGINS." }]);
    expect((await setEmbed(server, { cookie }, report.id, link.id, false)).status).toBe(204);
    // A link that allowed embedding before the operator turned it off is framed by no one.
    await server.database.db.updateTable("share_links").set({ embed: 1 }).where("id", "=", link.id).execute();
    expect(await frameAncestors(server, `/e/${token}`)).toBe("'self'");
    const listed = (await (await server.request(`/api/reports/${report.id}/links`, { headers: { cookie } })).json()) as { embedOrigins: string[] };
    expect(listed.embedOrigins).toEqual([]);
  });
});
