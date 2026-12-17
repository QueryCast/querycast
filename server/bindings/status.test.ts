import { afterEach, describe, expect, it } from "vitest";
import type { Access, Resource } from "../access";
import { createReportStore } from "../reports/store";
import { createFakeGoogle, type FakeGoogle } from "../test/fakeGoogle";
import { ORIGIN, startTestServer, type TestServer, type TestServerOptions, sheetReport } from "../test/harness";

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
  ["APAC", "20"],
];
const MORE_SALES = [...SALES, ["LATAM", "30"]];
const HOUR = 3600;

type Ctx = { server: TestServer; google: FakeGoogle; reportId: string; headers: Record<string, string> };
type StatusEntry = { hash: string | null; rowCount: number | null; status: "idle" | "refreshing"; asOf: string | null };

async function boundSheet(options: TestServerOptions = {}): Promise<Ctx> {
  const google = createFakeGoogle();
  const server = await serve({ ...options, google });
  const res = await server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub: "g-1", email: "team@example.com" }), flow: "popup" }));
  expect(res.status).toBe(200);
  const created = await server.reports.create(sheetReport("Sales"));
  google.setSheet(FILE, 7, SALES);
  const ctx = { server, google, reportId: created.id, headers: {} };
  expect((await server.request(`/api/reports/${ctx.reportId}/bindings/ds1`, send("PUT", { fileId: FILE, sheetId: 7 }))).status).toBe(200);
  return ctx;
}

const settled = (ctx: Pick<Ctx, "server">): Promise<void> => ctx.server.waitForRefreshes();

describe("GET /api/reports/:id/bindings/status — response shape & privacy", () => {
  it("reveals nothing beyond hash, status and as-of time, even when a binding is broken or failed", async () => {
    const ctx = await boundSheet();
    const res = await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { bindings: Record<string, Record<string, unknown>> };
    expect(Object.keys(body)).toEqual(["bindings"]);
    const entry = body.bindings.ds1!;
    expect(Object.keys(entry).sort()).toEqual(["asOf", "hash", "rowCount", "status"]);
    expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.status).toBe("idle");
    expect(typeof entry.asOf).toBe("string");

    // Even if the binding is marked broken with Google error details, viewers never see them.
    await ctx.server.database.db
      .updateTable("sheet_bindings")
      .set({
        status: "broken",
        broken_reason: "invalid_grant",
        failure_count: 4,
        last_failure_at: new Date().toISOString(),
        backoff_until: new Date(Date.now() + 60_000).toISOString(),
      })
      .where("report_id", "=", ctx.reportId)
      .execute();

    const brokenRes = await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`);
    expect(brokenRes.status).toBe(200);
    const brokenText = await brokenRes.text();
    expect(brokenText).not.toContain("broken");
    expect(brokenText).not.toContain("invalid_grant");
    expect(brokenText).not.toContain(FILE);
    const brokenBody = JSON.parse(brokenText) as { bindings: Record<string, StatusEntry> };
    expect(Object.keys(brokenBody.bindings.ds1!).sort()).toEqual(["asOf", "hash", "rowCount", "status"]);
    expect(brokenBody.bindings.ds1).toEqual(entry);
  });

  it("reports refreshing while a refresh holds the lock, then idle with the new hash and asOf once published", async () => {
    const ctx = await boundSheet();
    const first = ((await (await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`)).json()) as { bindings: Record<string, StatusEntry> }).bindings.ds1!;

    ctx.google.setSheet(FILE, 7, MORE_SALES);
    ctx.server.advanceSeconds(HOUR + 1);
    const held = ctx.google.holdFetches();
    expect((await ctx.server.request(`/api/reports/${ctx.reportId}`)).status).toBe(200);
    await held.started;

    const mid = ((await (await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`)).json()) as { bindings: Record<string, StatusEntry> }).bindings.ds1!;
    expect(mid).toEqual({ hash: first.hash, rowCount: first.rowCount, status: "refreshing", asOf: first.asOf });

    held.release();
    await settled(ctx);

    const after = ((await (await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`)).json()) as { bindings: Record<string, StatusEntry> }).bindings.ds1!;
    expect(after.status).toBe("idle");
    expect(after.hash).not.toBe(first.hash);
    expect(Date.parse(after.asOf!)).toBeGreaterThan(Date.parse(first.asOf!));
  });

  it("does not trigger a refresh on passive poll, but ?view=1 counts as a view and triggers refresh on view", async () => {
    const ctx = await boundSheet();
    const first = ((await (await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`)).json()) as { bindings: Record<string, StatusEntry> }).bindings.ds1!;
    ctx.google.setSheet(FILE, 7, MORE_SALES);
    ctx.server.advanceSeconds(HOUR + 1);
    const fetches = ctx.google.fetches.length;

    // Passive poll: does NOT start a refresh even though the binding is past its freshness.
    const passive = ((await (await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`)).json()) as { bindings: Record<string, StatusEntry> }).bindings.ds1!;
    expect(passive).toEqual({ hash: first.hash, rowCount: first.rowCount, status: "idle", asOf: first.asOf });
    expect(ctx.google.fetches.length).toBe(fetches);

    // Per-interval check (?view=1): counts as a view and triggers refresh on view.
    const held = ctx.google.holdFetches();
    const viewed = ((await (await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status?view=1`)).json()) as { bindings: Record<string, StatusEntry> }).bindings.ds1!;
    expect(viewed).toEqual({ hash: first.hash, rowCount: first.rowCount, status: "refreshing", asOf: first.asOf });
    await held.started;
    held.release();
    await settled(ctx);

    expect(ctx.google.fetches.length).toBe(fetches + 1);
    const after = ((await (await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`)).json()) as { bindings: Record<string, StatusEntry> }).bindings.ds1!;
    expect(after.status).toBe("idle");
    expect(after.hash).not.toBe(first.hash);
  });

  it("keeps the existing hash and hides Google errors when a refresh fails", async () => {
    const ctx = await boundSheet();
    const first = ((await (await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`)).json()) as { bindings: Record<string, StatusEntry> }).bindings.ds1!;
    ctx.server.advanceSeconds(HOUR + 1);
    ctx.google.failNext("unavailable");

    const started = ((await (await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status?view=1`)).json()) as { bindings: Record<string, StatusEntry> }).bindings.ds1!;
    expect(started.hash).toBe(first.hash);
    await settled(ctx);

    const res = await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { bindings: Record<string, StatusEntry> };
    expect(body.bindings.ds1).toEqual(first);
  });
});

describe("GET /api/reports/:id/bindings/status — authorisation (same as the view, share links included)", () => {
  it("asks the authorisation function: NONE -> 404 (same as missing), VIEW -> 200, EDIT -> 200", async () => {
    const policy = { access: { role: "edit", manage: true } as Access, asked: [] as Resource[] };
    const ctx = await boundSheet({
      authorise: async (_principal, resource) => {
        policy.asked.push(resource);
        return policy.access;
      },
    });

    policy.access = { role: "none", manage: false };
    policy.asked.length = 0;
    const denied = await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`);
    const missing = await ctx.server.request("/api/reports/does-not-exist/bindings/status");
    expect([denied.status, await denied.json()]).toEqual([404, await missing.json()]);
    expect(policy.asked.some((r) => r.kind === "report" && r.reportId === ctx.reportId)).toBe(true);

    policy.access = { role: "view", manage: false };
    expect((await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`)).status).toBe(200);

    policy.access = { role: "edit", manage: false };
    expect((await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/status`)).status).toBe(200);
  });

  it("accounts in a shared workspace + view share link: signed-in and active view link pass (and ?view=1 refreshes with share-link trigger); other reports, anon, expired and revoked links are refused", async () => {
    const logLines: string[] = [];
    const google = createFakeGoogle();
    const server = await serve({ google, logLines, settings: { auth: "accounts" } });
    const { cookie } = await server.signIn("ada@example.com");
    await server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub: "g-1", email: "team@example.com" }), flow: "popup" }, { cookie }));

    const r1 = (await (
      await server.request("/api/reports", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(sheetReport("One")) })
    ).json()) as { id: string };
    const r2 = (await (
      await server.request("/api/reports", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(sheetReport("Two")) })
    ).json()) as { id: string };
    google.setSheet(FILE, 7, SALES);
    expect((await server.request(`/api/reports/${r1.id}/bindings/ds1`, send("PUT", { fileId: FILE, sheetId: 7 }, { cookie }))).status).toBe(200);

    const link = (await (
      await server.request(`/api/reports/${r1.id}/links`, send("POST", { label: "Board", role: "view" }, { cookie }))
    ).json()) as { link: { id: string }; token: string };
    const viaLink = { "x-querycast-share-token": link.token };

    expect((await server.request(`/api/reports/${r1.id}/bindings/status`)).status).toBe(401);
    expect((await server.request(`/api/reports/${r1.id}/bindings/status`, { headers: { cookie } })).status).toBe(200);
    const linkedRes = await server.request(`/api/reports/${r1.id}/bindings/status`, { headers: viaLink });
    expect(linkedRes.status).toBe(200);
    const linked = ((await linkedRes.json()) as { bindings: Record<string, StatusEntry> }).bindings.ds1!;
    expect(Object.keys(linked).sort()).toEqual(["asOf", "hash", "rowCount", "status"]);
    // A view link is never told the real hash, only one that changes with it, the same wherever it looks.
    const stored = (await server.database.db.selectFrom("sheet_bindings").select("snapshot_hash").where("report_id", "=", r1.id).executeTakeFirstOrThrow()).snapshot_hash!;
    const opened = await (await server.request(`/api/reports/${r1.id}`, { headers: viaLink })).text();
    expect(opened).toContain(linked.hash!);
    expect(opened).not.toContain(stored);
    expect(linked.hash).not.toBe(stored);
    expect((await server.request(`/api/reports/${r2.id}/bindings/status`, { headers: viaLink })).status).toBe(404);

    // Per-interval ?view=1 through a share link triggers refresh on view and logs the share-link trigger.
    google.setSheet(FILE, 7, MORE_SALES);
    server.advanceSeconds(HOUR + 1);
    const fetches = google.fetches.length;
    const viewed = (await (await server.request(`/api/reports/${r1.id}/bindings/status?view=1`, { headers: viaLink })).json()) as {
      bindings: Record<string, StatusEntry>;
    };
    expect(viewed.bindings.ds1!.status).toBe("refreshing");
    await settled({ server });
    expect(google.fetches.length).toBe(fetches + 1);
    const triggers = logLines.filter((l) => l.includes("sheet refresh ")).map((l) => JSON.parse(l.slice(l.indexOf("{"))).trigger);
    expect(triggers.at(-1)).toBe(`share-link:${link.link.id}`);

    // Expired share link -> 401 (clock already advanced HOUR + 1 s above).
    const expLink = (await (
      await server.request(`/api/reports/${r1.id}/links`, send("POST", { label: "Short", role: "view", expiresAt: new Date(Date.now() + (HOUR + 61) * 1000).toISOString() }, { cookie }))
    ).json()) as { token: string };
    expect((await server.request(`/api/reports/${r1.id}/bindings/status`, { headers: { "x-querycast-share-token": expLink.token } })).status).toBe(200);
    server.advanceSeconds(120);
    expect((await server.request(`/api/reports/${r1.id}/bindings/status`, { headers: { "x-querycast-share-token": expLink.token } })).status).toBe(401);

    expect((await server.request(`/api/reports/${r1.id}/links/${link.link.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(204);
    expect((await server.request(`/api/reports/${r1.id}/bindings/status`, { headers: viaLink })).status).toBe(401);
  });

  it("accounts with personal workspaces: owner, grantee and view link pass; other user, outsider, anon and unjoined edit link are refused", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["example.com"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    const bob = await server.signIn("bob@example.com");
    const eve = await server.signIn("eve@elsewhere.test");

    await server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub: "g-ada", email: "ada@gmail.com" }), flow: "popup" }, ada));
    const report = (await (
      await server.request("/api/reports", { method: "POST", headers: { "content-type": "application/json", ...ada }, body: JSON.stringify(sheetReport("Ada")) })
    ).json()) as { id: string };
    google.setSheet(FILE, 7, SALES);
    expect((await server.request(`/api/reports/${report.id}/bindings/ds1`, send("PUT", { fileId: FILE, sheetId: 7 }, ada))).status).toBe(200);

    const viewLink = (await (await server.request(`/api/reports/${report.id}/links`, send("POST", { label: "View", role: "view" }, ada))).json()) as { token: string };
    const editLink = (await (await server.request(`/api/reports/${report.id}/links`, send("POST", { label: "Edit", role: "edit" }, ada))).json()) as { token: string };
    // Grace joins through the edit link (grantee); Bob does not (another workspace).
    expect((await server.request("/api/share/join", { method: "POST", headers: { ...grace, "x-querycast-share-token": editLink.token } })).status).toBe(200);

    expect((await server.request(`/api/reports/${report.id}/bindings/status`, { headers: ada })).status).toBe(200);
    expect((await server.request(`/api/reports/${report.id}/bindings/status`, { headers: grace })).status).toBe(200);
    expect((await server.request(`/api/reports/${report.id}/bindings/status`, { headers: { "x-querycast-share-token": viewLink.token } })).status).toBe(200);

    // Edit link token alone opens nothing (same as GET /api/reports/:id).
    expect((await server.request(`/api/reports/${report.id}/bindings/status`, { headers: { "x-querycast-share-token": editLink.token } })).status).toBe(404);
    expect((await server.request(`/api/reports/${report.id}/bindings/status`, { headers: bob })).status).toBe(404);
    expect((await server.request(`/api/reports/${report.id}/bindings/status`, { headers: eve })).status).toBe(403);
    expect((await server.request(`/api/reports/${report.id}/bindings/status`)).status).toBe(401);
  });

  it("none mode: another workspace's report is 404", async () => {
    const ctx = await boundSheet();
    const otherWs = "00000000-0000-7000-8000-0000000000ee";
    await ctx.server.database.db.insertInto("workspaces").values({ id: otherWs, name: "Other", created_at: new Date().toISOString() }).execute();
    const other = await createReportStore(ctx.server.database.db, { blobs: ctx.server.blobs, workspaceId: otherWs }).create(sheetReport("Theirs"));
    expect((await ctx.server.request(`/api/reports/${other.id}/bindings/status`)).status).toBe(404);
  });
});
