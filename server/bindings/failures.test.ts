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
const HOUR = 3600;
const MIN15 = 900;

type Failure =
  | { kind: "temporary"; failedAt: string; retryAfter: string | null }
  | { kind: "broken"; reason: string; failedAt: string | null; limitMb?: number };
type SourceView = {
  snapshot: { hash: string; rowCount: number; asOf: string } | null;
  refreshing: boolean;
  freshnessSeconds: number | null;
  canRebind?: boolean;
  owner?: string;
  failure?: Failure;
};
type Ctx = { server: TestServer; google: FakeGoogle; reportId: string; headers: Record<string, string> };

/** A server with Google connected (`none`: the shared connection), a report, and a sheet bound to `ds1` (tab 7). */
async function boundSheet(options: TestServerOptions = {}): Promise<Ctx> {
  const google = createFakeGoogle();
  const server = await serve({ ...options, google });
  expect((await connect(server, google)).status).toBe(200);
  const created = await server.reports.create(sheetReport("Sales"));
  google.setSheet(FILE, 7, SALES);
  google.setSheet(FILE, 8, SALES);
  const ctx = { server, google, reportId: created.id, headers: {} };
  expect((await bind(ctx)).status).toBe(200);
  return ctx;
}

const connect = (server: TestServer, google: FakeGoogle, headers: Record<string, string> = {}, sub = "g-1") =>
  server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub, email: "team@example.com", issuedAt: server.now() }), flow: "popup" }, headers));

const bind = (ctx: Ctx, sheetId = 7, dataSourceId = "ds1", headers = ctx.headers) =>
  ctx.server.request(`/api/reports/${ctx.reportId}/bindings/${dataSourceId}`, send("PUT", { fileId: FILE, sheetId }, headers));

const refreshNow = (ctx: Ctx, dataSourceId = "ds1", headers = ctx.headers) =>
  ctx.server.request(`/api/reports/${ctx.reportId}/bindings/${dataSourceId}/refresh`, send("POST", {}, headers));

const setFreshness = (ctx: Ctx, freshnessSeconds: number | null, dataSourceId = "ds1") =>
  ctx.server.request(`/api/reports/${ctx.reportId}/bindings/${dataSourceId}`, send("PATCH", { freshnessSeconds }, ctx.headers));

async function view(ctx: Ctx, headers = ctx.headers): Promise<Record<string, SourceView>> {
  const res = await ctx.server.request(`/api/reports/${ctx.reportId}`, { headers });
  expect(res.status).toBe(200);
  return ((await res.json()) as { bindings: Record<string, SourceView> }).bindings;
}

/** Waits until no refresh holds a binding's lock (background refreshes have published or given up). */
const settled = (ctx: Ctx): Promise<void> => ctx.server.waitForRefreshes();

/** A view that starts a refresh, waited out: what the editor then sees. */
async function viewAndSettle(ctx: Ctx, headers = ctx.headers): Promise<Record<string, SourceView>> {
  await view(ctx, headers);
  await settled(ctx);
  return view(ctx, headers);
}

const plus = (iso: string, seconds: number) => new Date(Date.parse(iso) + seconds * 1000).toISOString();
const bindingRow = (ctx: Ctx, dataSourceId = "ds1") =>
  ctx.server.database.db.selectFrom("sheet_bindings").selectAll().where("data_source_id", "=", dataSourceId).executeTakeFirstOrThrow();
const credentialRow = (ctx: Ctx) => ctx.server.database.db.selectFrom("google_credentials").select(["status", "revision"]).executeTakeFirstOrThrow();

describe("temporary failures", () => {
  it("back off at min(freshness, 15 min), doubling up to the freshness interval, and retry on a later view", async () => {
    const ctx = await boundSheet();
    const asOf = (await view(ctx)).ds1!.snapshot!.asOf;
    ctx.server.advanceSeconds(HOUR + 1);

    // 1st failure (Google 5xx on the token refresh, the first call of a refresh): 15 minutes.
    ctx.google.failNext("unavailable");
    let source = (await viewAndSettle(ctx)).ds1!;
    const first = source.failure as Extract<Failure, { kind: "temporary" }>;
    expect(first).toEqual({ kind: "temporary", failedAt: expect.any(String), retryAfter: plus(first.failedAt, MIN15) });
    expect(source.snapshot!.asOf).toBe(asOf);

    const calls = ctx.google.refreshedWith.length;
    ctx.server.advanceSeconds(MIN15 - 1);
    expect((await view(ctx)).ds1).toMatchObject({ refreshing: false, failure: first });
    expect(ctx.google.refreshedWith.length).toBe(calls);

    // 2nd: 30 minutes. 3rd (a 429 with no Retry-After): 60, the freshness. 4th: still 60.
    let tries = calls;
    for (const [kind, wait] of [
      ["unavailable", 2 * MIN15],
      ["rate_limited", HOUR],
      ["unavailable", HOUR],
    ] as const) {
      ctx.server.advanceSeconds(2);
      ctx.google.failNext(kind);
      expect((await view(ctx)).ds1!.refreshing).toBe(true);
      await settled(ctx);
      const failure = (await view(ctx)).ds1!.failure as Extract<Failure, { kind: "temporary" }>;
      expect(failure.kind).toBe("temporary");
      expect(failure.retryAfter).toBe(plus(failure.failedAt, wait));
      ctx.server.advanceSeconds(wait - 2);
      await view(ctx);
      expect(ctx.google.refreshedWith.length).toBe(++tries);
    }

    // It recovers by itself: the next view after the wait refreshes, and the failure is gone.
    ctx.server.advanceSeconds(2);
    source = (await viewAndSettle(ctx)).ds1!;
    expect(source.failure).toBeUndefined();
    expect(Date.parse(source.snapshot!.asOf)).toBeGreaterThan(Date.parse(asOf));
    expect((await bindingRow(ctx)).failure_count).toBe(0);
  });

  it("doubles past an hour for a daily source, and stays at 15 minutes for a 15-minute one", async () => {
    const ctx = await boundSheet();
    expect((await setFreshness(ctx, 86_400)).status).toBe(200);
    ctx.server.advanceSeconds(86_401);
    let wait = 0;
    for (const expected of [MIN15, 2 * MIN15, HOUR, 2 * HOUR, 4 * HOUR]) {
      ctx.server.advanceSeconds(wait);
      ctx.google.failNext("unavailable");
      const failure = (await viewAndSettle(ctx)).ds1!.failure as Extract<Failure, { kind: "temporary" }>;
      expect(failure.retryAfter).toBe(plus(failure.failedAt, expected));
      wait = expected + 1;
    }

    expect((await setFreshness(ctx, MIN15)).status).toBe(200);
    ctx.server.advanceSeconds(4 * HOUR + 1);
    for (let i = 0; i < 2; i++) {
      ctx.google.failNext("unavailable");
      const failure = (await viewAndSettle(ctx)).ds1!.failure as Extract<Failure, { kind: "temporary" }>;
      expect(failure.retryAfter).toBe(plus(failure.failedAt, MIN15));
      ctx.server.advanceSeconds(MIN15 + 1);
    }
  });

  it("a 429's Retry-After wins when it is later than the backoff", async () => {
    const ctx = await boundSheet();
    ctx.server.advanceSeconds(HOUR + 1);
    ctx.google.failNext("rate_limited", 3000);
    const failure = (await viewAndSettle(ctx)).ds1!.failure as Extract<Failure, { kind: "temporary" }>;
    expect(failure.retryAfter).toBe(plus(failure.failedAt, 3000));
  });

  it("no refresh capacity on the instance is a temporary failure", async () => {
    const logLines: string[] = [];
    const ctx = await boundSheet({ refreshLimits: { concurrency: 1, maxQueued: 0 }, logLines });
    expect((await bind(ctx, 8, "ds2")).status).toBe(200);
    ctx.server.advanceSeconds(HOUR + 1);
    const held = ctx.google.holdFetches();
    const sources = await view(ctx); // ds1 takes the one slot (held at Google); ds2 finds none
    expect(sources.ds1!.refreshing).toBe(true);
    await held.started;
    held.release();
    await settled(ctx);
    const after = await view(ctx);
    expect(after.ds1!.failure).toBeUndefined();
    expect(after.ds2!.failure).toMatchObject({ kind: "temporary" });
    expect(logLines.some((line) => line.includes('"outcome":"failed:no_capacity"'))).toBe(true);
  });

  it("does not hold Refresh now back (only its cooldown and Google's Retry-After do)", async () => {
    const ctx = await boundSheet();
    ctx.server.advanceSeconds(HOUR + 1);
    ctx.google.failNext("unavailable");
    expect((await viewAndSettle(ctx)).ds1!.failure).toMatchObject({ kind: "temporary" });
    const res = await refreshNow(ctx);
    expect(res.status).toBe(200);
    expect((await view(ctx)).ds1!.failure).toBeUndefined();
  });

  it("manual only: a failed Refresh now says when it failed, and no view retries it", async () => {
    const ctx = await boundSheet();
    expect((await setFreshness(ctx, null)).status).toBe(200);
    ctx.server.advanceSeconds(61);
    ctx.google.failNext("unavailable");
    expect((await refreshNow(ctx)).status).toBe(503);
    const failure = (await view(ctx)).ds1!.failure;
    expect(failure).toEqual({ kind: "temporary", failedAt: expect.any(String), retryAfter: null });
    const calls = ctx.google.refreshedWith.length;
    ctx.server.advanceSeconds(2 * HOUR);
    expect((await view(ctx)).ds1!.refreshing).toBe(false);
    expect(ctx.google.refreshedWith.length).toBe(calls);
  });
});

describe("lasting failures", () => {
  it("invalid_grant marks the credential and every source on it broken, with no retries", async () => {
    const ctx = await boundSheet();
    expect((await bind(ctx, 8, "ds2")).status).toBe(200);
    expect((await setFreshness(ctx, 86_400, "ds2")).status).toBe(200); // only ds1 refreshes on the next view
    ctx.google.expire(ctx.google.refreshTokenFor("g-1"));
    ctx.server.advanceSeconds(HOUR + 1);
    const calls = ctx.google.refreshedWith.length;
    const sources = await viewAndSettle(ctx);
    expect(ctx.google.refreshedWith.length).toBe(calls + 1);
    expect(sources.ds1!.failure).toEqual({ kind: "broken", reason: "invalid_grant", failedAt: expect.any(String) });
    expect(sources.ds2!.failure).toMatchObject({ kind: "broken", reason: "invalid_grant" });
    expect(sources.ds1!.snapshot).not.toBeNull();
    expect(await credentialRow(ctx)).toMatchObject({ status: "broken" });
    expect(await (await ctx.server.request("/api/google/connection")).json()).toMatchObject({ status: "broken" });

    ctx.server.advanceSeconds(2 * 86_400);
    expect((await view(ctx)).ds1!.refreshing).toBe(false);
    const res = await refreshNow(ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "broken", reason: "invalid_grant", error: expect.stringMatching(/Reconnect/) });
    expect(ctx.google.refreshedWith.length).toBe(calls + 1);
  });

  it("revocation while an access token is still cached invalidates, re-mints, hits invalid_grant, and marks credential broken", async () => {
    const ctx = await boundSheet();
    // Only 61s elapsed (cooldown passed, but the cached access token from bind still has ~59 min left).
    ctx.server.advanceSeconds(61);
    ctx.google.expire(ctx.google.refreshTokenFor("g-1"));
    const res = await refreshNow(ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "invalid_grant", reason: "invalid_grant" });
    expect(await credentialRow(ctx)).toMatchObject({ status: "broken" });
    expect(await bindingRow(ctx)).toMatchObject({ status: "broken", broken_reason: "invalid_grant" });
  });

  it("a missing tab marks only that source broken (not_found); the credential's other sources go on", async () => {
    const ctx = await boundSheet();
    expect((await bind(ctx, 8, "ds2")).status).toBe(200);
    ctx.google.deleteSheet(FILE, 7);
    ctx.server.advanceSeconds(HOUR + 1);
    const sources = await viewAndSettle(ctx);
    expect(sources.ds1!.failure).toEqual({ kind: "broken", reason: "not_found", failedAt: expect.any(String) });
    expect(sources.ds2!.failure).toBeUndefined();
    expect(await bindingRow(ctx)).toMatchObject({ status: "broken", broken_reason: "not_found" });
    expect(await credentialRow(ctx)).toMatchObject({ status: "active" });

    const tab7 = () => ctx.google.fetches.filter((f) => f.range.sheetId === 7).length;
    const before = tab7();
    ctx.server.advanceSeconds(2 * HOUR);
    await viewAndSettle(ctx);
    expect(tab7()).toBe(before);
    const res = await refreshNow(ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "broken", reason: "not_found", error: "Can't read this tab any more. Pick it again." });
  });

  it("over the refresh cap marks the source broken (too_large), with the configured cap", async () => {
    const ctx = await boundSheet({ settings: { maxRefreshMb: 0.001 } }); // ~1 KB
    ctx.google.setSheet(FILE, 7, [SALES[0]!, ...Array.from({ length: 200 }, (_, i) => [`region-${i}`, String(i)])]);
    ctx.server.advanceSeconds(HOUR + 1);
    expect((await viewAndSettle(ctx)).ds1!.failure).toEqual({ kind: "broken", reason: "too_large", failedAt: expect.any(String), limitMb: 0.001 });
    ctx.server.advanceSeconds(61);
    const res = await refreshNow(ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "broken", reason: "too_large", limitMb: 0.001 });
  });

  it("lost access to the sheet marks the source broken (no_access)", async () => {
    const ctx = await boundSheet();
    ctx.server.advanceSeconds(HOUR + 1);
    ctx.google.failNext("no_access");
    expect((await viewAndSettle(ctx)).ds1!.failure).toMatchObject({ kind: "broken", reason: "no_access" });
  });

  it("a credential that no longer decrypts marks it and its sources broken (undecryptable)", async () => {
    const ctx = await boundSheet();
    await ctx.server.database.db.updateTable("google_credentials").set({ ciphertext: "v1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAA" }).execute();
    ctx.server.advanceSeconds(HOUR + 1);
    const calls = ctx.google.refreshedWith.length;
    expect((await viewAndSettle(ctx)).ds1!.failure).toMatchObject({ kind: "broken", reason: "undecryptable" });
    expect(ctx.google.refreshedWith.length).toBe(calls);
    expect(await credentialRow(ctx)).toMatchObject({ status: "broken" });
  });
});

describe("failure updates are guarded on the credential's revision", () => {
  it("a late invalid_grant from the old token doesn't break the reconnected credential or its source", async () => {
    const ctx = await boundSheet();
    ctx.server.advanceSeconds(HOUR + 1);
    const held = ctx.google.holdTokenRefreshes();
    expect((await view(ctx)).ds1!.refreshing).toBe(true);
    await held.started;
    expect((await connect(ctx.server, ctx.google)).status).toBe(200); // reconnected meanwhile: revision 2
    ctx.google.failNext("invalid_grant");
    held.release();
    await settled(ctx);
    expect(await credentialRow(ctx)).toEqual({ status: "active", revision: 2 });
    expect(await bindingRow(ctx)).toMatchObject({ status: "active", failure_count: 0, lock_token: null });
    expect((await view(ctx)).ds1!.failure).toBeUndefined();
  });

  it("a late sheet failure doesn't break a source whose credential was reconnected meanwhile", async () => {
    const ctx = await boundSheet();
    ctx.server.advanceSeconds(HOUR + 1);
    const held = ctx.google.holdFetches();
    expect((await view(ctx)).ds1!.refreshing).toBe(true);
    await held.started;
    expect((await connect(ctx.server, ctx.google)).status).toBe(200);
    ctx.google.failNext("not_found");
    held.release();
    await settled(ctx);
    expect(await bindingRow(ctx)).toMatchObject({ status: "active", failure_count: 0, broken_reason: null, lock_token: null });
  });
});

describe("clearing broken", () => {
  it("reconnecting clears credential breaks on every source; a sheet break stays until it is picked again", async () => {
    const ctx = await boundSheet();
    expect((await bind(ctx, 8, "ds2")).status).toBe(200);
    ctx.google.deleteSheet(FILE, 8);
    ctx.server.advanceSeconds(HOUR + 1);
    expect((await viewAndSettle(ctx)).ds2!.failure).toMatchObject({ kind: "broken", reason: "not_found" });

    ctx.google.expire(ctx.google.refreshTokenFor("g-1"));
    ctx.server.advanceSeconds(HOUR + 1);
    expect((await viewAndSettle(ctx)).ds1!.failure).toMatchObject({ kind: "broken", reason: "invalid_grant" });

    // Reconnect: ds1 refreshes again on the next view; ds2 still needs its tab picked again.
    expect((await connect(ctx.server, ctx.google)).status).toBe(200);
    let sources = await viewAndSettle(ctx);
    expect(sources.ds1!.failure).toBeUndefined();
    expect(await bindingRow(ctx)).toMatchObject({ status: "active", broken_reason: null });
    expect(sources.ds2!.failure).toMatchObject({ kind: "broken", reason: "not_found" });

    // Re-pick: the tab is back (or another one picked), and the source is active with fresh data.
    ctx.google.setSheet(FILE, 8, [...SALES, ["LATAM", "30"]]);
    const repick = await bind(ctx, 8, "ds2");
    expect(await repick.json()).toMatchObject({ refresh: { ok: true }, snapshot: { rowCount: 3 } });
    sources = await view(ctx);
    expect(sources.ds2!.failure).toBeUndefined();
    expect(await bindingRow(ctx, "ds2")).toMatchObject({ status: "active", broken_reason: null, failure_count: 0 });
  });

  it("re-picking clears an over-cap break", async () => {
    const ctx = await boundSheet({ settings: { maxRefreshMb: 0.001 } });
    ctx.google.setSheet(FILE, 7, [SALES[0]!, ...Array.from({ length: 200 }, (_, i) => [`region-${i}`, String(i)])]);
    ctx.server.advanceSeconds(HOUR + 1);
    expect((await viewAndSettle(ctx)).ds1!.failure).toMatchObject({ reason: "too_large" });
    ctx.server.advanceSeconds(61);
    expect((await bind(ctx, 8)).status).toBe(200);
    expect((await view(ctx)).ds1!.failure).toBeUndefined();
  });
});

describe("who is told", () => {
  it("the owner and co-editors see why, with the owner named; a view link only ever sees the snapshot and its time", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", allowedDomains: ["example.com"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    expect((await connect(server, google, ada, "g-ada")).status).toBe(200);
    const created = await server.request("/api/reports", { method: "POST", headers: { "content-type": "application/json", ...ada }, body: JSON.stringify(sheetReport("Sales")) });
    const ctx: Ctx = { server, google, reportId: ((await created.json()) as { id: string }).id, headers: ada };
    google.setSheet(FILE, 7, SALES);
    expect((await bind(ctx)).status).toBe(200);
    expect((await server.request("/api/me", { headers: grace })).status).toBe(200);
    const link = await server.request(`/api/reports/${ctx.reportId}/links`, send("POST", { label: "Board", role: "view" }, ada));
    const viaLink = { "x-querycast-share-token": ((await link.json()) as { token: string }).token };
    const shared = async () => ((await (await server.request("/api/share", { headers: viaLink })).json()) as { bindings: Record<string, SourceView> }).bindings;

    server.advanceSeconds(HOUR + 1);
    google.failNext("unavailable");
    await viewAndSettle(ctx);
    expect((await view(ctx, grace)).ds1!.failure).toMatchObject({ kind: "temporary" });
    expect(Object.keys((await shared()).ds1!).sort()).toEqual(["freshnessSeconds", "refreshing", "snapshot"]);

    google.expire(google.refreshTokenFor("g-ada"));
    server.advanceSeconds(HOUR + 1);
    const owner = (await viewAndSettle(ctx)).ds1!;
    expect(owner.failure).toMatchObject({ kind: "broken", reason: "invalid_grant" });
    expect(owner.canRebind).toBeUndefined();
    const coEditor = (await view(ctx, grace)).ds1!;
    expect(coEditor).toMatchObject({ canRebind: false, owner: "ada@example.com", failure: { kind: "broken", reason: "invalid_grant" } });
    // The status endpoint never says anything about failures, to anyone.
    const status = async (headers: Record<string, string>) =>
      ((await (await server.request(`/api/reports/${ctx.reportId}/bindings/status`, { headers })).json()) as { bindings: Record<string, Record<string, unknown>> }).bindings.ds1!;
    for (const who of [ada, grace, viaLink]) expect(Object.keys(await status(who)).sort()).toEqual(["asOf", "hash", "status"]);
    const linkView = (await shared()).ds1!;
    expect(linkView).toEqual({ snapshot: { hash: expect.any(String), rowCount: 2, asOf: expect.any(String), download: expect.anything() }, refreshing: false, freshnessSeconds: HOUR });
  });
});
