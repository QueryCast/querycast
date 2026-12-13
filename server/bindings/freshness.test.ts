import { afterEach, describe, expect, it } from "vitest";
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
type SourceView = { snapshot: { hash: string; rowCount: number; asOf: string } | null; refreshing: boolean; freshnessSeconds: number | null };

/** A server with Google connected (`none`: the shared connection), a report, and a sheet bound to `ds1`. */
async function boundSheet(options: TestServerOptions = {}): Promise<Ctx> {
  const google = createFakeGoogle();
  const server = await serve({ ...options, google });
  const res = await server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub: "g-1", email: "team@example.com" }), flow: "popup" }));
  expect(res.status).toBe(200);
  const created = await server.reports.create(sheetReport("Sales"));
  google.setSheet(FILE, 7, SALES);
  const ctx = { server, google, reportId: created.id, headers: {} };
  expect((await bind(ctx)).status).toBe(200);
  return ctx;
}

const bind = (ctx: Ctx, body: unknown = { fileId: FILE, sheetId: 7 }, headers = ctx.headers) =>
  ctx.server.request(`/api/reports/${ctx.reportId}/bindings/ds1`, send("PUT", body, headers));

const setFreshness = (ctx: Ctx, freshnessSeconds: unknown, headers = ctx.headers) =>
  ctx.server.request(`/api/reports/${ctx.reportId}/bindings/ds1`, send("PATCH", { freshnessSeconds }, headers));

async function view(ctx: Ctx, headers = ctx.headers): Promise<Record<string, SourceView>> {
  const res = await ctx.server.request(`/api/reports/${ctx.reportId}`, { headers });
  expect(res.status).toBe(200);
  return ((await res.json()) as { bindings: Record<string, SourceView> }).bindings;
}

/** Waits until no refresh holds a binding's lock (background refreshes have published or given up). */
const settled = (ctx: Ctx): Promise<void> => ctx.server.waitForRefreshes();

describe("refresh on view", () => {
  it("a stale view returns the old snapshot at once, marks the source refreshing, and publishes a new one", async () => {
    const ctx = await boundSheet();
    const first = (await view(ctx)).ds1!;
    expect(first).toMatchObject({ refreshing: false, freshnessSeconds: HOUR, snapshot: { rowCount: 2 } });
    ctx.google.setSheet(FILE, 7, MORE_SALES);
    ctx.server.advanceSeconds(HOUR + 1);
    const fetches = ctx.google.fetches.length;

    const held = ctx.google.holdFetches();
    const stale = (await view(ctx)).ds1!; // answered while the refresh waits at Google
    expect(stale.refreshing).toBe(true);
    expect(stale.snapshot!.hash).toBe(first.snapshot!.hash);
    expect(stale.snapshot!.rowCount).toBe(2);
    await held.started;
    held.release();
    await settled(ctx);

    expect(ctx.google.fetches.length).toBe(fetches + 1);
    const after = (await view(ctx)).ds1!;
    expect(after.refreshing).toBe(false);
    expect(after.snapshot!.rowCount).toBe(3);
    expect(after.snapshot!.hash).not.toBe(first.snapshot!.hash);
    expect(Date.parse(after.snapshot!.asOf)).toBeGreaterThan(Date.parse(first.snapshot!.asOf));
    // Fresh again: the next view refreshes nothing.
    await view(ctx);
    expect(ctx.google.fetches.length).toBe(fetches + 1);
  });

  it("a fresh view does not refresh", async () => {
    const ctx = await boundSheet();
    const fetches = ctx.google.fetches.length;
    ctx.server.advanceSeconds(HOUR - 1);
    expect((await view(ctx)).ds1).toMatchObject({ refreshing: false });
    await settled(ctx);
    expect(ctx.google.fetches.length).toBe(fetches);
  });

  it("two concurrent stale views refresh once", async () => {
    const ctx = await boundSheet();
    ctx.google.setSheet(FILE, 7, MORE_SALES);
    ctx.server.advanceSeconds(HOUR + 1);
    const fetches = ctx.google.fetches.length;
    const held = ctx.google.holdFetches();
    const [a, b] = await Promise.all([view(ctx), view(ctx)]);
    expect(a.ds1!.refreshing).toBe(true);
    expect(b.ds1!.refreshing).toBe(true);
    await held.started;
    held.release();
    await settled(ctx);
    expect(ctx.google.fetches.length).toBe(fetches + 1);
    expect((await view(ctx)).ds1!.snapshot!.rowCount).toBe(3);
  });

  it("manual only never refreshes on view", async () => {
    const ctx = await boundSheet();
    expect((await setFreshness(ctx, null)).status).toBe(200);
    const fetches = ctx.google.fetches.length;
    ctx.server.advanceSeconds(30 * 86_400);
    expect((await view(ctx)).ds1).toMatchObject({ refreshing: false, freshnessSeconds: null, snapshot: { rowCount: 2 } });
    await settled(ctx);
    expect(ctx.google.fetches.length).toBe(fetches);
  });

  it("follows the binding's freshness: 15 minutes refreshes after 15 minutes", async () => {
    const ctx = await boundSheet();
    expect((await setFreshness(ctx, 900)).status).toBe(200);
    const fetches = ctx.google.fetches.length;
    ctx.server.advanceSeconds(899);
    await view(ctx);
    expect(ctx.google.fetches.length).toBe(fetches);
    ctx.server.advanceSeconds(2);
    expect((await view(ctx)).ds1!.refreshing).toBe(true);
    await settled(ctx);
    expect(ctx.google.fetches.length).toBe(fetches + 1);
  });

  it("a binding with no snapshot yet (its first refresh failed) refreshes on view, once the failure's backoff is over", async () => {
    const ctx = await boundSheet();
    const ds2 = (body: unknown) => ctx.server.request(`/api/reports/${ctx.reportId}/bindings/ds2`, send("PUT", body));
    ctx.google.setSheet(FILE, 8, MORE_SALES);
    ctx.google.failNext("unavailable");
    expect(await (await ds2({ fileId: FILE, sheetId: 8 })).json()).toMatchObject({ snapshot: null, refresh: { ok: false, code: "unavailable" } });
    expect((await view(ctx)).ds2).toMatchObject({ snapshot: null, refreshing: false });
    ctx.server.advanceSeconds(15 * 60 + 1);
    const fetches = ctx.google.fetches.length;
    expect((await view(ctx)).ds2).toMatchObject({ snapshot: null, refreshing: true });
    await settled(ctx);
    expect(ctx.google.fetches.length).toBe(fetches + 1);
    expect((await view(ctx)).ds2!.snapshot!.rowCount).toBe(3);
  });

  it("a view never waits for Google, even when the refresh fails, and keeps the last snapshot", async () => {
    const ctx = await boundSheet();
    const first = (await view(ctx)).ds1!.snapshot!;
    ctx.server.advanceSeconds(HOUR + 1);
    ctx.google.failNext("unavailable");
    expect((await view(ctx)).ds1!.snapshot!.hash).toBe(first.hash);
    await settled(ctx);
    expect((await view(ctx)).ds1!.snapshot!.hash).toBe(first.hash);
  });

  it("a share-link view refreshes a stale source (logged as the link), but the link can never Refresh now or change freshness", async () => {
    const logLines: string[] = [];
    const google = createFakeGoogle();
    const server = await serve({ google, logLines, settings: { auth: "accounts" } });
    const { cookie } = await server.signIn("ada@example.com");
    await server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub: "g-1", email: "team@example.com" }), flow: "popup" }, { cookie }));
    const created = await server.request("/api/reports", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(sheetReport("Sales")) });
    const ctx: Ctx = { server, google, reportId: ((await created.json()) as { id: string }).id, headers: { cookie } };
    google.setSheet(FILE, 7, SALES);
    expect((await bind(ctx)).status).toBe(200);
    const link = await server.request(`/api/reports/${ctx.reportId}/links`, send("POST", { label: "Board", role: "view" }, { cookie }));
    const { token } = (await link.json()) as { token: string };
    const viaLink = { "x-querycast-share-token": token };

    google.setSheet(FILE, 7, MORE_SALES);
    server.advanceSeconds(HOUR + 1);
    const fetches = google.fetches.length;
    const shared = (await (await server.request("/api/share", { headers: viaLink })).json()) as { bindings: Record<string, SourceView> };
    expect(shared.bindings.ds1).toMatchObject({ refreshing: true, snapshot: { rowCount: 2 } });
    await settled(ctx);
    expect(google.fetches.length).toBe(fetches + 1);
    const again = (await (await server.request("/api/share", { headers: viaLink })).json()) as { bindings: Record<string, SourceView> };
    expect(again.bindings.ds1).toMatchObject({ refreshing: false, snapshot: { rowCount: 3 } });
    const triggers = logLines.filter((l) => l.includes("sheet refresh ")).map((l) => JSON.parse(l.slice(l.indexOf("{"))).trigger);
    expect(triggers.at(-1)).toMatch(/^share-link:/);

    server.advanceSeconds(HOUR + 1);
    const before = google.fetches.length;
    expect((await server.request(`/api/reports/${ctx.reportId}/bindings/ds1/refresh`, send("POST", {}, viaLink))).status).toBeGreaterThanOrEqual(400);
    expect((await setFreshness(ctx, 900, viaLink)).status).toBeGreaterThanOrEqual(400);
    expect(google.fetches.length).toBe(before);
    expect((await view(ctx)).ds1!.freshnessSeconds).toBe(HOUR);
  });
});

describe("data freshness", () => {
  it("is one hour on connect, kept on re-pick, and saved on the binding only (not the report)", async () => {
    const ctx = await boundSheet();
    expect((await view(ctx)).ds1!.freshnessSeconds).toBe(HOUR);
    const res = await setFreshness(ctx, 4 * HOUR);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ freshnessSeconds: 4 * HOUR });
    ctx.google.setSheet(FILE, 8, SALES);
    expect((await bind(ctx, { fileId: FILE, sheetId: 8 })).status).toBe(200);
    expect((await view(ctx)).ds1!.freshnessSeconds).toBe(4 * HOUR);
    const stored = await ctx.server.reports.get(ctx.reportId);
    expect(JSON.stringify(stored!.report)).not.toContain("freshness");
    const row = await ctx.server.database.db.selectFrom("reports").select("json").executeTakeFirstOrThrow();
    expect(row.json).not.toContain("freshness");
  });

  it("takes only the offered intervals, or null for manual only", async () => {
    const ctx = await boundSheet();
    for (const seconds of [900, 3600, 14_400, 43_200, 86_400, null]) {
      expect((await setFreshness(ctx, seconds)).status).toBe(200);
      expect((await view(ctx)).ds1!.freshnessSeconds).toBe(seconds);
    }
    for (const bad of [0, 60, 1800, -900, 900.5, "3600", undefined, true]) {
      expect((await setFreshness(ctx, bad)).status).toBe(400);
    }
    expect((await view(ctx)).ds1!.freshnessSeconds).toBeNull();
  });

  it("answers 404 for a source that is not bound or a report that doesn't exist", async () => {
    const ctx = await boundSheet();
    expect((await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/ds2`, send("PATCH", { freshnessSeconds: 900 }))).status).toBe(404);
    expect((await ctx.server.request(`/api/reports/nope/bindings/ds1`, send("PATCH", { freshnessSeconds: 900 }))).status).toBe(404);
  });

  it("changing it does not stop a refresh that is running from publishing", async () => {
    const ctx = await boundSheet();
    ctx.google.setSheet(FILE, 7, MORE_SALES);
    ctx.server.advanceSeconds(HOUR + 1);
    const held = ctx.google.holdFetches();
    expect((await view(ctx)).ds1!.refreshing).toBe(true);
    await held.started;
    expect((await setFreshness(ctx, 12 * HOUR)).status).toBe(200);
    held.release();
    await settled(ctx);
    expect((await view(ctx)).ds1).toMatchObject({ freshnessSeconds: 12 * HOUR, snapshot: { rowCount: 3 } });
  });

  it("refuses requests from another site", async () => {
    const ctx = await boundSheet();
    const res = await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/ds1`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ freshnessSeconds: null }),
    });
    expect(res.status).toBe(403);
    expect((await view(ctx)).ds1!.freshnessSeconds).toBe(HOUR);
  });

  it("any editor can change it, not only the credential's user; someone without access can't", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", allowedDomains: ["example.com"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    const eve = await server.signIn("eve@elsewhere.test");
    await server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub: "g-ada", email: "ada@gmail.com" }), flow: "popup" }, ada));
    const created = await server.request("/api/reports", { method: "POST", headers: { "content-type": "application/json", ...ada }, body: JSON.stringify(sheetReport("Sales")) });
    const ctx: Ctx = { server, google, reportId: ((await created.json()) as { id: string }).id, headers: ada };
    google.setSheet(FILE, 7, SALES);
    expect((await bind(ctx)).status).toBe(200);
    expect((await server.request("/api/me", { headers: grace })).status).toBe(200);

    // Grace has no Google connection of her own, and still sets the freshness of Ada's binding.
    const res = await setFreshness(ctx, 900, grace);
    expect(res.status).toBe(200);
    expect((await view(ctx, grace)).ds1!.freshnessSeconds).toBe(900);
    const row = await server.database.db.selectFrom("sheet_bindings").select(["credential_user_id", "revision"]).executeTakeFirstOrThrow();
    expect(Number(row.revision)).toBe(1); // freshness is not a re-bind

    expect((await setFreshness(ctx, null, eve)).status).toBe(403);
    expect((await setFreshness(ctx, null, {})).status).toBe(401);
    expect((await view(ctx)).ds1!.freshnessSeconds).toBe(900);

    // A signed-in co-editor's view of a stale binding refreshes it on Ada's credential.
    google.setSheet(FILE, 7, MORE_SALES);
    server.advanceSeconds(901);
    expect((await view(ctx, grace)).ds1!.refreshing).toBe(true);
    await settled(ctx);
    expect((await view(ctx, grace)).ds1!.snapshot!.rowCount).toBe(3);
  });
});
