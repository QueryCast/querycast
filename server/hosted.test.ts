import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { AccountError, removeAccount } from "./accounts";
import { createEmptyReport } from "../src/document/factory";
import { serializeReport } from "../src/document/serialize";
import { restoreReport, suspendAccount, takeDownReport, unsuspendAccount } from "./abuseCommands";
import { credentialStillEdits } from "./bindings/editAccess";
import type { ServerExtensions, WorkspaceLimits } from "./extensions";
import { GC_GRACE_MS, PENDING_UPLOAD_EXPIRY_MS, collectGarbage } from "./jobs/gc";
import { LimitExceeded, createLimits } from "./limits";
import { SHARE_TOKEN_HEADER } from "./links/store";
import { createReportStore } from "./reports/store";
import { startTestServer, type TestServer, type TestServerOptions } from "./test/harness";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

async function startHosted(options: TestServerOptions = {}) {
  // Hosted sign-up open to any verified email, unless a test sets its own allow-list.
  const server = await startTestServer({ ...options, settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["*"], ...options.settings } });
  open.push(server);
  return server;
}

async function createReport(server: TestServer, headers: Record<string, string>, name: string): Promise<string> {
  const res = await server.request("/api/reports", { method: "POST", headers, body: serializeReport(createEmptyReport(name)) });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Uploads `text` as a file of the report, as the app does: ask for a signed URL, PUT the bytes, register them. */
async function uploadFile(server: TestServer, headers: Record<string, string>, reportId: string, fileId: string, text: string) {
  const bytes = new TextEncoder().encode(text);
  const json = { ...headers, "content-type": "application/json" };
  const ask = await server.request("/api/blobs/uploads", { method: "POST", headers: json, body: JSON.stringify({ sha256: sha256(bytes), size: bytes.byteLength }) });
  expect(ask.status).toBe(200);
  const answer = (await ask.json()) as { exists: boolean; url?: string };
  if (!answer.exists) {
    const uploaded = await server.fetch(`http://querycast.test${answer.url}`, { method: "PUT", body: bytes as BodyInit });
    if (!uploaded.ok) throw new Error(`blob upload failed with status ${uploaded.status}`);
  }
  const put = await server.request(`/api/reports/${reportId}/files/${fileId}`, {
    method: "PUT",
    headers: json,
    body: JSON.stringify({ sha256: sha256(bytes), name: "data.csv", type: "text/csv" }),
  });
  expect(put.status).toBe(204);
  return { sha: sha256(bytes), existed: answer.exists };
}

const names = async (server: TestServer, headers: Record<string, string>) =>
  ((await (await server.request("/api/reports", { headers })).json()) as { name: string }[]).map((r) => r.name);

describe("workspace limits", () => {
  const MB = 1024 * 1024;
  const askUpload = (server: TestServer, headers: Record<string, string>, text: string) => {
    const bytes = new TextEncoder().encode(text);
    return server.request("/api/blobs/uploads", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ sha256: sha256(bytes), size: bytes.byteLength }),
    });
  };
  const me = async (server: TestServer, headers: Record<string, string>) => (await (await server.request("/api/me", { headers })).json()) as { limits?: Record<string, unknown> };

  const UNLIMITED: WorkspaceLimits = { maxReports: null, storageBytes: null, maxFileBytes: null };
  /** Stands in for the hosted layer: every workspace gets `limits.current`. */
  function limitedBy(initial: Partial<WorkspaceLimits>, badge = false) {
    const limits = { current: { ...UNLIMITED, ...initial } };
    const extensions: ServerExtensions = { limitsFor: async () => limits.current, showBadge: async () => badge };
    return { limits, extensions };
  }

  it("holds a workspace to the report limit, and deletes nothing when the limit drops below what it holds", async () => {
    const { limits, extensions } = limitedBy({ maxReports: 2, upgradeUrl: "/billing", manageUrl: "/billing" });
    const server = await startHosted({ extensions });
    const ada = await server.signIn("ada@example.com");
    const first = await createReport(server, ada, "One");
    await createReport(server, ada, "Two");
    for (const refused of [
      await server.request("/api/reports", { method: "POST", headers: ada, body: serializeReport(createEmptyReport("Three")) }),
      await server.request(`/api/reports/${first}/duplicate`, { method: "POST", headers: ada }),
    ]) {
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "This workspace holds up to 2 reports. Delete one to make room for another.", limit: true, upgradeUrl: "/billing" });
    }
    expect((await me(server, ada)).limits).toMatchObject({ reports: 2, maxReports: 2, upgradeUrl: "/billing", manageUrl: "/billing" });

    limits.current = { ...UNLIMITED, manageUrl: "/billing" };
    await createReport(server, ada, "Three");
    expect((await me(server, ada)).limits).toMatchObject({ reports: 3, maxReports: null, manageUrl: "/billing" });
    expect((await me(server, ada)).limits?.upgradeUrl).toBeUndefined();

    limits.current = { ...UNLIMITED, maxReports: 2 };
    expect(await names(server, ada)).toHaveLength(3);
    expect((await server.request(`/api/reports/${first}`, { headers: ada })).status).toBe(200);
    expect((await server.request("/api/reports", { method: "POST", headers: ada, body: serializeReport(createEmptyReport("Four")) })).status).toBe(403);
  });

  it("counts the files reports use against storage, and frees it when a report goes", async () => {
    const server = await startHosted({ extensions: limitedBy({ storageBytes: 20 }).extensions });
    const ada = await server.signIn("ada@example.com");
    const id = await createReport(server, ada, "Sales");
    await uploadFile(server, ada, id, "ds_1", "a,b\n1,2\n3,4\n");
    const full = await askUpload(server, ada, "x,y\n5,6\n7,8\n");
    expect(full.status).toBe(413);
    expect(await full.json()).toMatchObject({ error: expect.stringContaining("left. Delete reports or files"), limit: true });
    // Bytes the workspace already holds need no room.
    expect((await askUpload(server, ada, "a,b\n1,2\n3,4\n")).status).toBe(200);
    expect((await me(server, ada)).limits).toMatchObject({ storageUsedBytes: 12 });

    await server.request(`/api/reports/${id}`, { method: "DELETE", headers: ada });
    expect((await askUpload(server, ada, "x,y\n5,6\n7,8\n")).status).toBe(200);
  });

  it("holds to the limits when the early checks are raced or sidestepped", async () => {
    const server = await startHosted({ extensions: limitedBy({ storageBytes: 20, maxReports: 2 }).extensions });
    const ada = await server.signIn("ada@example.com");
    const json = { ...ada, "content-type": "application/json" };
    const id = await createReport(server, ada, "Sales");
    const texts = Array.from({ length: 8 }, (_, i) => `col${i}\n${"x".repeat(12)}\n`);
    const hashOf = (text: string) => sha256(new TextEncoder().encode(text));
    const { id: workspaceId } = await server.database.db.selectFrom("users").select("id").where("email", "=", "ada@example.com").executeTakeFirstOrThrow();
    for (const text of texts) await server.blobs.put({ workspaceId, sha256: hashOf(text) }, new TextEncoder().encode(text));
    const register = (text: string, fileId: string) =>
      server.request(`/api/reports/${id}/files/${fileId}`, { method: "PUT", headers: json, body: JSON.stringify({ sha256: hashOf(text), name: "data.csv", type: "text/csv" }) });

    // Registrations sent together, for bytes stored without reserving through /api/blobs/uploads.
    const statuses = (await Promise.all(texts.map((text, i) => register(text, `ds_${i}`)))).map((r) => r.status);
    expect(statuses.filter((s) => s === 204)).toHaveLength(1);
    expect(statuses.filter((s) => s === 413)).toHaveLength(texts.length - 1);
    const kept = texts[statuses.indexOf(204)]!;
    expect((await me(server, ada)).limits).toMatchObject({ storageUsedBytes: 18 });
    // Registering bytes it already counts needs no room.
    expect((await register(kept, "ds_again")).status).toBe(204);

    // Registered once and then let go (a `blobs` row gc hasn't collected yet), bytes can't be counted back in by naming
    // them in a save.
    const db = server.database.db;
    const report = createEmptyReport("Sales");
    const hashes = texts.filter((t) => t !== kept).map(hashOf);
    for (const [i, hash] of hashes.entries()) {
      report.dataSources.push({ id: `raw_${i}`, name: "Raw", kind: "csv", fileName: "raw.csv", rowCount: 1, fields: [], snapshot: { hash, rowCount: 1, createdAt: new Date().toISOString() } });
    }
    const rev = async () => ((await (await server.request(`/api/reports/${id}`, { headers: ada })).json()) as { rev: number }).rev;
    expect((await server.request(`/api/reports/${id}?baseRev=${await rev()}`, { method: "PUT", headers: json, body: serializeReport(report) })).status).toBe(200);
    for (const hash of hashes) {
      await db.insertInto("blobs").values({ workspace_id: workspaceId, sha256: hash, size: 18, kind: "file", created_at: new Date().toISOString() }).execute();
    }
    const resave = await server.request(`/api/reports/${id}?baseRev=${await rev()}`, { method: "PUT", headers: json, body: serializeReport(report) });
    expect(resave.status).toBe(200);
    expect(await db.selectFrom("blob_refs").select("sha256").where("sha256", "in", hashes).execute()).toEqual([]);

    // Nor for data the report was given before and no longer uses, as undoing a replaced file would.
    for (const sha256 of hashes) await db.insertInto("report_blobs").values({ workspace_id: workspaceId, report_id: id, sha256 }).execute();
    const over = await server.request(`/api/reports/${id}?baseRev=${await rev()}`, { method: "PUT", headers: json, body: serializeReport(report) });
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ ok: false, reason: "error", limit: true });
    expect((await me(server, ada)).limits).toMatchObject({ storageUsedBytes: 18 });

    // New reports sent together stop at the report limit.
    const creates = await Promise.all(["A", "B", "C", "D"].map((name) => server.request("/api/reports", { method: "POST", headers: ada, body: serializeReport(createEmptyReport(name)) })));
    expect(creates.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await names(server, ada)).toHaveLength(2);
  });

  it("gives bytes a report names but never registered no hold: they aren't served or kept", async () => {
    const server = await startHosted({ extensions: limitedBy({ storageBytes: 20 }).extensions });
    const ada = await server.signIn("ada@example.com");
    const bytes = new TextEncoder().encode("unregistered,bytes\n");
    const hash = sha256(bytes);
    const answer = (await (await askUpload(server, ada, "unregistered,bytes\n")).json()) as { url: string };
    await server.fetch(`http://querycast.test${answer.url}`, { method: "PUT", body: bytes as BodyInit });
    const report = createEmptyReport("Sneaky");
    report.dataSources.push({ id: "ds_x", name: "X", kind: "csv", fileName: "x.csv", rowCount: 1, fields: [], snapshot: { hash, rowCount: 1, createdAt: new Date().toISOString() } });
    const created = await server.request("/api/reports", { method: "POST", headers: ada, body: serializeReport(report) });
    const id = ((await created.json()) as { id: string }).id;
    const link = (await (await server.request(`/api/reports/${id}/links`, { method: "POST", headers: { ...ada, "content-type": "application/json" }, body: JSON.stringify({ label: "x", role: "view" }) })).json()) as { token: string };
    expect((await server.request(`/api/blobs/${hash}`, { headers: { [SHARE_TOKEN_HEADER]: link.token } })).status).toBe(404);
    expect(await collectGarbage(server.database.db, server.blobs, Date.now() + 2 * GC_GRACE_MS)).toBe(1);
  });

  it("counts pending uploads against every write, guarantees reserved uploads register, and frees them on gc", async () => {
    const server = await startHosted({ extensions: limitedBy({ storageBytes: 20 }).extensions });
    const ada = await server.signIn("ada@example.com");
    const json = { ...ada, "content-type": "application/json" };
    const first = "a".repeat(12);
    const second = "b".repeat(12);
    expect((await Promise.all([first, second].map((text) => askUpload(server, ada, text)))).map((r) => r.status).sort()).toEqual([200, 413]);
    expect((await me(server, ada)).limits).toMatchObject({ storageUsedBytes: 12 });

    const id = await createReport(server, ada, "Sales");
    const db = server.database.db;
    const { id: workspaceId } = await db.selectFrom("users").select("id").where("email", "=", "ada@example.com").executeTakeFirstOrThrow();
    const kept = (await db.selectFrom("pending_uploads").select("sha256").executeTakeFirstOrThrow()).sha256 === sha256(new TextEncoder().encode(first)) ? first : second;
    const other = kept === first ? second : first;
    const otherSha = sha256(new TextEncoder().encode(other));

    // A smaller claim for the same bytes never frees room.
    await server.request("/api/blobs/uploads", { method: "POST", headers: json, body: JSON.stringify({ sha256: sha256(new TextEncoder().encode(kept)), size: 1 }) });
    expect((await askUpload(server, ada, other)).status).toBe(413);

    // Another write cannot steal the room reserved by the pending upload, and registering the reserved upload succeeds.
    await server.blobs.put({ workspaceId, sha256: otherSha }, new TextEncoder().encode(other));
    const steal = await server.request(`/api/reports/${id}/files/ds_steal`, { method: "PUT", headers: json, body: JSON.stringify({ sha256: otherSha, name: "other.csv", type: "text/csv" }) });
    expect(steal.status).toBe(413);
    await uploadFile(server, ada, id, "ds_1", kept);
    expect(await db.selectFrom("pending_uploads").selectAll().execute()).toEqual([]);

    // Deleting the report frees room; re-asking for the deleted bytes counts them again until gc removes them after grace.
    await server.request(`/api/reports/${id}`, { method: "DELETE", headers: ada });
    expect(await (await askUpload(server, ada, kept)).json()).toEqual({ exists: true });
    expect((await me(server, ada)).limits).toMatchObject({ storageUsedBytes: 12 });
    expect((await askUpload(server, ada, other)).status).toBe(413);
    await collectGarbage(db, server.blobs, Date.now() + GC_GRACE_MS / 2);
    expect((await askUpload(server, ada, other)).status).toBe(413);
    await collectGarbage(db, server.blobs, Date.now() + 2 * GC_GRACE_MS);
    expect((await me(server, ada)).limits).toMatchObject({ storageUsedBytes: 0 });

    // An abandoned upload whose bytes never arrived is freed once its link has expired.
    expect((await askUpload(server, ada, "c".repeat(12))).status).toBe(200);
    expect((await me(server, ada)).limits).toMatchObject({ storageUsedBytes: 12 });
    await collectGarbage(db, server.blobs, Date.now() + PENDING_UPLOAD_EXPIRY_MS + 1000);
    expect((await me(server, ada)).limits).toMatchObject({ storageUsedBytes: 0 });
  });

  it("estimates and enforces cross-workspace copies against the target's counted storage, including bound sheets", async () => {
    const limitsFor = async (workspaceId: string) => ({ maxReports: null, storageBytes: workspaceId === graceWorkspace ? 20 : null, maxFileBytes: null });
    let graceWorkspace = "";
    const server = await startHosted({ extensions: { limitsFor } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    graceWorkspace = (await server.database.db.selectFrom("users").select("id").where("email", "=", "grace@example.com").executeTakeFirstOrThrow()).id;

    // Grace holds a deleted (unreferenced) blob with the same bytes, plus 10 counted bytes: copying 12 more must be refused.
    const sharedText = "s".repeat(12);
    const sharedSha = sha256(new TextEncoder().encode(sharedText));
    const graceOld = await createReport(server, grace, "Old");
    await uploadFile(server, grace, graceOld, "ds_1", sharedText);
    await server.request(`/api/reports/${graceOld}`, { method: "DELETE", headers: grace });
    const graceLive = await createReport(server, grace, "Live");
    await uploadFile(server, grace, graceLive, "ds_1", "g".repeat(10));

    // Ada's report holds those 12 bytes only via a sheet binding (not in reports.json or report_files).
    const adaDoc = createEmptyReport("Ada");
    adaDoc.dataSources.push({ id: "ds_1", name: "Sheet", kind: "sheets", fileName: "Sheet", fields: [], sheet: { id: "f", published: false } });
    const adaRes = await server.request("/api/reports", { method: "POST", headers: ada, body: serializeReport(adaDoc) });
    expect(adaRes.status).toBe(201);
    const adaReport = ((await adaRes.json()) as { id: string }).id;
    const adaWorkspace = (await server.database.db.selectFrom("users").select("id").where("email", "=", "ada@example.com").executeTakeFirstOrThrow()).id;
    const nowIso = new Date().toISOString();
    await server.blobs.put({ workspaceId: adaWorkspace, sha256: sharedSha }, new TextEncoder().encode(sharedText));
    await server.database.db.insertInto("blobs").values({ workspace_id: adaWorkspace, sha256: sharedSha, size: 12, kind: "snapshot", created_at: nowIso }).execute();
    await server.database.db.insertInto("report_blobs").values({ workspace_id: adaWorkspace, report_id: adaReport, sha256: sharedSha }).execute();
    await server.database.db
      .insertInto("sheet_bindings")
      .values({
        id: "b_copy",
        workspace_id: adaWorkspace,
        report_id: adaReport,
        data_source_id: "ds_1",
        credential_user_id: "public",
        file_id: "f",
        sheet_id: 0,
        start_row_index: null,
        end_row_index: null,
        start_column_index: null,
        end_column_index: null,
        revision: 1,
        freshness_seconds: 3600,
        snapshot_hash: sharedSha,
        row_count: 1,
        last_checked_at: nowIso,
        lock_token: null,
        lock_until: null,
        refresh_requested_at: null,
        backoff_until: null,
        status: "active",
        broken_reason: null,
        failure_count: 0,
        last_failure_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .execute();
    const link = (await (await server.request(`/api/reports/${adaReport}/links`, { method: "POST", headers: { ...ada, "content-type": "application/json" }, body: JSON.stringify({ label: "e", role: "edit" }) })).json()) as { token: string };
    expect((await server.request("/api/share/join", { method: "POST", headers: { ...grace, [SHARE_TOKEN_HEADER]: link.token } })).status).toBe(200);

    const refused = await server.request(`/api/reports/${adaReport}/copy`, { method: "POST", headers: grace });
    expect(refused.status).toBe(413);
    expect((await me(server, grace)).limits).toMatchObject({ storageUsedBytes: 10 });

    // Concurrent copies of the same blob cannot let each other's unadmitted stage inflate the guard baseline.
    const racingText = "r".repeat(12);
    const racingSha = sha256(new TextEncoder().encode(racingText));
    const adaRaceDoc = createEmptyReport("Ada Race");
    adaRaceDoc.dataSources.push({ id: "ds_1", name: "Race", kind: "csv", fileName: "race.csv", rowCount: 1, fields: [], snapshot: { hash: racingSha, rowCount: 1, createdAt: nowIso } });
    const adaRaceRes = await server.request("/api/reports", { method: "POST", headers: ada, body: serializeReport(adaRaceDoc) });
    expect(adaRaceRes.status).toBe(201);
    const adaRace = ((await adaRaceRes.json()) as { id: string }).id;
    await uploadFile(server, ada, adaRace, "ds_1", racingText);
    const raceLink = (await (await server.request(`/api/reports/${adaRace}/links`, { method: "POST", headers: { ...ada, "content-type": "application/json" }, body: JSON.stringify({ label: "r", role: "edit" }) })).json()) as { token: string };
    expect((await server.request("/api/share/join", { method: "POST", headers: { ...grace, [SHARE_TOKEN_HEADER]: raceLink.token } })).status).toBe(200);
    // Simulate a second concurrent copy having already staged the same hash before our copy's guard runs.
    await server.database.db
      .insertInto("pending_uploads")
      .values({ id: "stage:concurrent-copy", workspace_id: graceWorkspace, sha256: racingSha, size: 12, created_at: nowIso })
      .execute();
    expect((await server.request(`/api/reports/${adaRace}/copy`, { method: "POST", headers: grace })).status).toBe(413);
    const guard = await createLimits(server.database.db, { maxSnapshotMb: 500 }, { limitsFor }).guardFor(graceWorkspace, { newReport: true });
    await expect(createReportStore(server.database.db, { blobs: server.blobs, workspaceId: graceWorkspace, guard }).copyFrom(adaWorkspace, adaRace)).rejects.toBeInstanceOf(LimitExceeded);
    expect((await me(server, grace)).limits).toMatchObject({ storageUsedBytes: 10 });
  });

  it("caps one file at the workspace's size, and never above the server's", async () => {
    const { limits, extensions } = limitedBy({ maxFileBytes: 10 });
    const server = await startHosted({ extensions, settings: { maxSnapshotMb: 20 / MB } });
    const ada = await server.signIn("ada@example.com");
    const refused = await askUpload(server, ada, "0123456789ab");
    expect(refused.status).toBe(413);
    expect(((await refused.json()) as { error: string }).error).toContain("over this workspace's");
    limits.current = { ...UNLIMITED, maxFileBytes: 1000 };
    expect((await askUpload(server, ada, "0123456789ab")).status).toBe(200);
    expect(((await (await askUpload(server, ada, "x".repeat(30))).json()) as { error: string }).error).toContain("limit this server accepts");
  });

  it("badges view links when the extension asks, and a self-hosted server has no limits or badge", async () => {
    const viewLink = async (server: TestServer, headers: Record<string, string>) => {
      const id = await createReport(server, headers, "Shared");
      const link = await server.request(`/api/reports/${id}/links`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ label: "Clients", role: "view" }),
      });
      const { token } = (await link.json()) as { token: string };
      return async () => ((await (await server.request("/api/share", { headers: { [SHARE_TOKEN_HEADER]: token } })).json()) as { madeWithBadge?: boolean }).madeWithBadge;
    };
    const hosted = await startHosted({ extensions: limitedBy({}, true).extensions });
    const ada = await hosted.signIn("ada@example.com");
    expect(await (await viewLink(hosted, ada))()).toBe(true);

    const selfHosted = await startHosted();
    const grace = await selfHosted.signIn("grace@example.org");
    expect(await (await viewLink(selfHosted, grace))()).toBeUndefined();
    expect((await me(selfHosted, grace)).limits).toBeUndefined();
    for (let i = 0; i < 4; i++) await createReport(selfHosted, grace, `Report ${i}`);
  });
});

describe("abuse", () => {
  const json = (headers: Record<string, string>) => ({ ...headers, "content-type": "application/json" });
  async function shareReport(server: TestServer, owner: Record<string, string>, joiner: Record<string, string>) {
    const id = await createReport(server, owner, "Shared");
    const link = async (role: "view" | "edit") =>
      ((await (await server.request(`/api/reports/${id}/links`, { method: "POST", headers: json(owner), body: JSON.stringify({ label: role, role }) })).json()) as { token: string }).token;
    const view = await link("view");
    const joined = await server.request("/api/share/join", { method: "POST", headers: { ...joiner, [SHARE_TOKEN_HEADER]: await link("edit") } });
    expect(joined.status).toBe(200);
    return { id, view };
  }
  const shareStatus = async (server: TestServer, token: string) => {
    const res = await server.request("/api/share", { headers: { [SHARE_TOKEN_HEADER]: token } });
    return res.status === 410 ? ((await res.json()) as { status: string }).status : res.status;
  };
  const sharedNames = async (server: TestServer, headers: Record<string, string>) =>
    ((await (await server.request("/api/shared-reports", { headers })).json()) as { name: string }[]).map((r) => r.name);

  it("suspending signs the person out, stops sign-in and removes their reports for everyone else, until undone", async () => {
    const server = await startHosted();
    const db = server.database.db;
    const ada = await server.signIn("ada@example.com");
    const bea = await server.signIn("bea@example.com");
    const { id, view } = await shareReport(server, ada, bea);

    const msg = await suspendAccount(db, "ada@example.com", new Date(), async ({ email }) => `Active plan for ${email}: cancel externally.`);
    expect(msg).toContain("Active plan for ada@example.com: cancel externally.");
    expect((await server.request("/api/me", { headers: ada })).status).toBe(401);
    await expect(server.signIn("ada@example.com")).rejects.toThrow("This account is suspended.");
    expect(await shareStatus(server, view)).toBe("removed");
    expect((await server.request(`/api/reports/${id}`, { headers: bea })).status).toBe(404);
    expect(await sharedNames(server, bea)).toEqual([]);

    // A failing post-suspension hook still commits suspension and revokes sessions and collaborator credentials for an active account.
    const adaId = (await db.selectFrom("users").select("id").where("email", "=", "ada@example.com").executeTakeFirstOrThrow()).id;
    const beaId = (await db.selectFrom("users").select("id").where("email", "=", "bea@example.com").executeTakeFirstOrThrow()).id;
    const editDeps = { auth: "accounts" as const, now: () => new Date() };
    await unsuspendAccount(db, "ada@example.com");
    expect(await credentialStillEdits(db, editDeps, { credentialOwner: beaId, reportId: id, workspaceId: adaId })).toBe(true);
    const warned = await suspendAccount(db, "bea@example.com", new Date(), async () => {
      throw new Error("extension unavailable");
    });
    expect(warned).toContain("Suspended bea@example.com");
    expect(warned).toContain("extension unavailable");
    expect((await server.request("/api/me", { headers: bea })).status).toBe(401);
    expect(await credentialStillEdits(db, editDeps, { credentialOwner: beaId, reportId: id, workspaceId: adaId })).toBe(false);
    await unsuspendAccount(db, "bea@example.com");
    expect(await credentialStillEdits(db, editDeps, { credentialOwner: beaId, reportId: id, workspaceId: adaId })).toBe(true);
    const beaAgain = await server.signIn("bea@example.com");

    const again = await server.signIn("ada@example.com");
    expect(await names(server, again)).toEqual(["Shared"]);
    expect(await shareStatus(server, view)).toBe(200);
    expect((await server.request(`/api/reports/${id}`, { headers: beaAgain })).status).toBe(200);
    expect(await sharedNames(server, beaAgain)).toEqual(["Shared"]);
  });

  it("refuses a session that outlives its account's suspension", async () => {
    const server = await startHosted();
    const ada = await server.signIn("ada@example.com");
    const user = await server.database.db.selectFrom("users").select("id").where("email", "=", "ada@example.com").executeTakeFirstOrThrow();
    await server.database.db.insertInto("suspensions").values({ user_id: user.id, created_at: new Date().toISOString() }).execute();
    const res = await server.request("/api/reports", { headers: ada });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ suspended: true });
  });

  it("taking a report down removes it for everyone but its owner, until restored", async () => {
    const server = await startHosted();
    const db = server.database.db;
    const ada = await server.signIn("ada@example.com");
    const bea = await server.signIn("bea@example.com");
    const { id, view } = await shareReport(server, ada, bea);

    await takeDownReport(db, `https://studio.example.com/s/${view}`, new Date());
    expect(await shareStatus(server, view)).toBe("removed");
    expect((await server.request(`/api/reports/${id}`, { headers: bea })).status).toBe(404);
    expect(await sharedNames(server, bea)).toEqual([]);
    const owned = (await (await server.request("/api/reports", { headers: ada })).json()) as { id: string; takenDown?: boolean }[];
    expect(owned).toMatchObject([{ id, takenDown: true }]);
    const relink = await server.request(`/api/reports/${id}/links`, { method: "POST", headers: json(ada), body: JSON.stringify({ label: "Again", role: "view" }) });
    expect(relink.status).toBe(403);
    for (const route of ["duplicate", "copy"]) expect((await server.request(`/api/reports/${id}/${route}`, { method: "POST", headers: ada })).status).toBe(403);

    await restoreReport(db, id);
    expect(await shareStatus(server, view)).toBe(200);
    expect(await sharedNames(server, bea)).toEqual(["Shared"]);
  });
});

describe("personal workspaces", () => {
  it("gives two people signing in for the first time a library each", async () => {
    const server = await startHosted();
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.org");
    await createReport(server, ada, "Ada's report");
    await createReport(server, grace, "Grace's report");
    expect(await names(server, ada)).toEqual(["Ada's report"]);
    expect(await names(server, grace)).toEqual(["Grace's report"]);
  });
});

describe("isolation", () => {
  it("never lets one person list, open, change or download anything of another's: 404, not 403", async () => {
    const server = await startHosted();
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.org");
    const id = await createReport(server, ada, "Ada's report");
    const { sha } = await uploadFile(server, ada, id, "ds_1", "a,b\n1,2\n");

    expect(await names(server, grace)).toEqual([]);
    const json = { ...grace, "content-type": "application/json" };
    const attempts: [string, RequestInit][] = [
      [`/api/reports/${id}`, { headers: grace }],
      [`/api/reports/${id}?baseRev=1`, { method: "PUT", headers: json, body: serializeReport(createEmptyReport("Mine now")) }],
      [`/api/reports/${id}`, { method: "PATCH", headers: json, body: JSON.stringify({ name: "Mine now" }) }],
      [`/api/reports/${id}/duplicate`, { method: "POST", headers: grace }],
      [`/api/reports/${id}/files/ds_1`, { headers: grace }],
      [`/api/reports/${id}/files/ds_2`, { method: "PUT", headers: json, body: JSON.stringify({ sha256: sha, name: "x.csv", type: "text/csv" }) }],
      [`/api/blobs/${sha}`, { headers: grace }],
    ];
    for (const [path, init] of attempts) {
      const res = await server.request(path, init);
      expect(`${init.method ?? "GET"} ${path} ${res.status}`).toBe(`${init.method ?? "GET"} ${path} 404`);
    }
    expect(await (await server.request(`/api/reports/${id}/files`, { headers: grace })).json()).toEqual([]);
    // Deleting and closing answer as for a missing report, and change nothing.
    await server.request(`/api/reports/${id}`, { method: "DELETE", headers: grace });
    await server.request(`/api/reports/${id}/files/ds_1`, { method: "DELETE", headers: grace });
    expect(await names(server, ada)).toEqual(["Ada's report"]);
    expect((await server.request(`/api/reports/${id}/files/ds_1`, { headers: ada })).status).toBe(200);
    expect((await server.request(`/api/blobs/${sha}`, { headers: ada })).status).toBe(200);
  });

  it("stores identical files in two workspaces twice, each readable only from its own", async () => {
    const server = await startHosted();
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.org");
    const adaReport = await createReport(server, ada, "A");
    const graceReport = await createReport(server, grace, "G");
    const first = await uploadFile(server, ada, adaReport, "ds_1", "same,bytes\n1,2\n");
    const second = await uploadFile(server, grace, graceReport, "ds_1", "same,bytes\n1,2\n");
    expect(second.sha).toBe(first.sha);
    // Grace's workspace did not hold the bytes, even though Ada's did: she uploads her own copy.
    expect(second.existed).toBe(false);
    const stored = await server.blobs.list();
    expect(stored.map((b) => b.sha256)).toEqual([first.sha, first.sha]);
    expect(new Set(stored.map((b) => b.workspaceId)).size).toBe(2);
  });
});

describe("signing in again", () => {
  it("reuses the person's workspace", async () => {
    const server = await startHosted();
    await createReport(server, await server.signIn("ada@example.com"), "Kept");
    expect(await names(server, await server.signIn("ada@example.com"))).toEqual(["Kept"]);
    const workspaces = await server.database.db.selectFrom("workspaces").select("id").execute();
    expect(workspaces).toHaveLength(2); // the default one and Ada's
  });

  it("creates one workspace when a person's first requests arrive together", async () => {
    const server = await startHosted();
    const ada = await server.signIn("ada@example.com");
    const answers = await Promise.all(Array.from({ length: 5 }, () => server.request("/api/reports", { headers: ada })));
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await server.database.db.selectFrom("memberships").selectAll().execute()).toHaveLength(1);
  });
});

describe("who may sign in", () => {
  it("lets any verified email in with the domain list *, and never an unverified one", async () => {
    const server = await startHosted({ settings: { allowedDomains: ["*"] } });
    expect((await server.request("/api/me", { headers: await server.signIn("anyone@anywhere.example") })).status).toBe(200);
    expect((await server.request("/api/me", { headers: await server.signIn("ada@example.com", { verified: false }) })).status).toBe(403);
  });

  it("still applies an allow-list when one is set", async () => {
    const server = await startHosted({ settings: { allowedDomains: ["example.com"] } });
    expect((await server.request("/api/me", { headers: await server.signIn("ada@example.com") })).status).toBe(200);
    expect((await server.request("/api/me", { headers: await server.signIn("mallory@elsewhere.example") })).status).toBe(403);
  });
});

describe("self-host with the domain list *", () => {
  it("lets any verified email in as an editor of the shared workspace", async () => {
    const server = await startTestServer({ settings: { auth: "accounts", allowedDomains: ["*"] } });
    open.push(server);
    await createReport(server, await server.signIn("ada@example.com"), "Team report");
    expect(await names(server, await server.signIn("anyone@anywhere.example"))).toEqual(["Team report"]);
  });
});

describe("deleting an account", () => {
  /** Row counts per table for one workspace, to show what deleting an account leaves behind. */
  async function rowsIn(server: TestServer, workspaceId: string) {
    const { db } = server.database;
    const count = async (table: "reports" | "report_files" | "report_versions" | "blob_refs" | "blobs" | "memberships" | "share_links") =>
      (await db.selectFrom(table).select("workspace_id").where("workspace_id", "=", workspaceId).execute()).length;
    return {
      workspace: (await db.selectFrom("workspaces").select("id").where("id", "=", workspaceId).execute()).length,
      reports: await count("reports"),
      files: await count("report_files"),
      versions: await count("report_versions"),
      refs: await count("blob_refs"),
      blobs: await count("blobs"),
      memberships: await count("memberships"),
      links: await count("share_links"),
    };
  }

  async function workspaceOfEmail(server: TestServer, email: string): Promise<string> {
    const row = await server.database.db
      .selectFrom("users")
      .innerJoin("memberships", "memberships.user_id", "users.id")
      .select("memberships.workspace_id")
      .where("users.email", "=", email)
      .executeTakeFirstOrThrow();
    return row.workspace_id;
  }

  it("removes the person's workspace, reports, versions, files and share links; their bytes become eligible for gc", async () => {
    const server = await startHosted();
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.org");
    const adaReport = await createReport(server, ada, "Ada's report");
    const saved = await server.request(`/api/reports/${adaReport}?baseRev=1`, { method: "PUT", headers: ada, body: serializeReport(createEmptyReport("Ada's report")) });
    expect(saved.status).toBe(200);
    await server.request(`/api/reports/${adaReport}/close`, { method: "POST", headers: ada });
    await uploadFile(server, ada, adaReport, "ds_1", "ada,only\n1,2\n");
    const graceReport = await createReport(server, grace, "Grace's report");
    await uploadFile(server, grace, graceReport, "ds_1", "grace,only\n1,2\n");
    const link = await server.request(`/api/reports/${adaReport}/links`, {
      method: "POST",
      headers: { ...ada, "content-type": "application/json" },
      body: JSON.stringify({ label: "Clients", role: "view" }),
    });
    expect(link.status).toBe(201);
    const { token } = (await link.json()) as { token: string };
    expect((await server.request("/api/share", { headers: { [SHARE_TOKEN_HEADER]: token } })).status).toBe(200);
    const adaWorkspace = await workspaceOfEmail(server, "ada@example.com");
    const graceWorkspace = await workspaceOfEmail(server, "grace@example.org");
    const graceBefore = await rowsIn(server, graceWorkspace);
    expect((await rowsIn(server, adaWorkspace)).versions).toBeGreaterThan(0);

    const res = await server.request("/api/me", { method: "DELETE", headers: ada });
    expect(res.status).toBe(204);

    expect(await rowsIn(server, adaWorkspace)).toEqual({ workspace: 0, reports: 0, files: 0, versions: 0, refs: 0, blobs: 0, memberships: 0, links: 0 });
    expect((await server.request("/api/share", { headers: { [SHARE_TOKEN_HEADER]: token } })).status).toBe(404);
    expect(await server.database.db.selectFrom("users").select("email").execute()).toEqual([{ email: "grace@example.org" }]);
    expect(await rowsIn(server, graceWorkspace)).toEqual(graceBefore);

    // Nothing refers to Ada's bytes any more: gc takes them once they are old enough, and leaves Grace's.
    const later = Date.now() + GC_GRACE_MS + 60_000;
    expect(await collectGarbage(server.database.db, server.blobs, later)).toBe(1);
    expect((await server.blobs.list()).map((b) => b.workspaceId)).toEqual([graceWorkspace]);
    expect(await names(server, grace)).toEqual(["Grace's report"]);
  });

  it("starts afresh with an empty workspace when the person signs in again", async () => {
    const server = await startHosted();
    const ada = await server.signIn("ada@example.com");
    await createReport(server, ada, "Gone");
    expect((await server.request("/api/me", { method: "DELETE", headers: ada })).status).toBe(204);
    expect(await names(server, await server.signIn("ada@example.com"))).toEqual([]);
  });

  it("lets an extension observe or refuse account deletion before anything is revoked or removed", async () => {
    let block = true;
    const seen: { userId: string; email: string }[] = [];
    const server = await startHosted({
      extensions: {
        beforeDeleteAccount: async (account) => {
          seen.push(account);
          return block ? { error: "Finish pending account actions before deleting." } : null;
        },
      },
    });
    const ada = await server.signIn("ada@example.com");
    await createReport(server, ada, "Kept");

    const refused = await server.request("/api/me", { method: "DELETE", headers: ada });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "Finish pending account actions before deleting." });
    expect(await names(server, ada)).toEqual(["Kept"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.email).toBe("ada@example.com");

    // CLI `user remove` honours the same hook.
    await expect(
      removeAccount(server.database.db, { workspaces: "personal" }, "ada@example.com", async () => ({ error: "Blocked from CLI." })),
    ).rejects.toThrow(AccountError);
    expect(await names(server, ada)).toEqual(["Kept"]);

    block = false;
    expect((await server.request("/api/me", { method: "DELETE", headers: ada })).status).toBe(204);
    expect(await server.database.db.selectFrom("users").select("email").execute()).toEqual([]);
  });
});

describe("self-host is unchanged", () => {
  it("keeps one shared workspace, where only whoever runs the server removes accounts", async () => {
    const server = await startTestServer({ settings: { auth: "accounts", allowedDomains: ["example.com"] } });
    open.push(server);
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    await createReport(server, ada, "Team report");
    expect(await names(server, grace)).toEqual(["Team report"]);
    const refused = await server.request("/api/me", { method: "DELETE", headers: ada });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toMatch(/administrator/i);
    expect(await names(server, grace)).toEqual(["Team report"]);
    const emails = await server.database.db.selectFrom("users").select("email").orderBy("email").execute();
    expect(emails.map((u) => u.email)).toEqual(["ada@example.com", "grace@example.com"]);
  });

  it("has no account to delete with no sign-in", async () => {
    const server = await startTestServer();
    open.push(server);
    await server.reports.create(createEmptyReport("Kept"));
    expect((await server.request("/api/me", { method: "DELETE" })).status).toBe(403);
    expect((await server.reports.list()).map((r) => r.name)).toEqual(["Kept"]);
  });
});
