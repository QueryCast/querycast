import { afterEach, describe, expect, it } from "vitest";
import { serializeReport } from "../../src/document/serialize";
import type { Report } from "../../src/document/types";
import { collectGarbage, GC_GRACE_MS } from "../jobs/gc";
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

/** What the app sends: same origin, `X-Requested-With`, JSON. */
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

type Ctx = { server: TestServer; google: FakeGoogle; reportId: string; headers: Record<string, string> };

/** A server with Google connected (`none`: the shared connection), a report, and a sheet in the fake Google. */
async function connected(options: TestServerOptions = {}): Promise<Ctx> {
  const google = options.google ?? createFakeGoogle();
  const server = await serve({ ...options, google });
  const headers: Record<string, string> = {};
  const res = await server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub: "g-1", email: "team@example.com" }), flow: "popup" }));
  expect(res.status).toBe(200);
  const created = await server.reports.create(sheetReport("Sales"));
  google.setSheet(FILE, 7, SALES);
  return { server, google, reportId: created.id, headers };
}

const bind = (ctx: Ctx, body: unknown = { fileId: FILE, sheetId: 7 }, dataSourceId = "ds1", headers = ctx.headers) =>
  ctx.server.request(`/api/reports/${ctx.reportId}/bindings/${dataSourceId}`, send("PUT", body, headers));

const refreshNow = (ctx: Ctx, dataSourceId = "ds1", headers = ctx.headers) =>
  ctx.server.request(`/api/reports/${ctx.reportId}/bindings/${dataSourceId}/refresh`, send("POST", {}, headers));

async function view(ctx: Ctx, headers = ctx.headers) {
  const res = await ctx.server.request(`/api/reports/${ctx.reportId}`, { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as { bindings: Record<string, { snapshot: { hash: string; rowCount: number; asOf: string; download: { url: string } } | null; refreshing: boolean }> };
}

/** The rows of the Parquet bytes the view response's signed URL serves, as the browser's engine would read them. */
async function downloaded(ctx: Ctx, url: string): Promise<Uint8Array> {
  const res = await ctx.server.fetch(`${ORIGIN}${url}`);
  expect(res.status).toBe(200);
  return new Uint8Array(await res.arrayBuffer());
}

describe("binding a sheet", () => {
  it("connect creates a binding whose first refresh publishes the server's own snapshot, which viewers get with its time", async () => {
    const ctx = await connected();
    const res = await bind(ctx, { fileId: FILE, sheetId: 7, range: "A1:B3" });
    expect(res.status).toBe(200);
    const body = await res.json();
    const hash: string = body.snapshot.hash; // read first: Bun's toMatchObject writes its matchers into the object it checks
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(body).toMatchObject({ refresh: { ok: true, outcome: "updated" }, snapshot: { rowCount: 2 } });
    expect(ctx.google.fetches).toEqual([{ fileId: FILE, range: { sheetId: 7, startRowIndex: 0, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: 2 } }]);

    const rows = await ctx.server.database.db.selectFrom("sheet_bindings").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ report_id: ctx.reportId, data_source_id: "ds1", credential_user_id: "server", file_id: FILE, sheet_id: 7, status: "active" });

    const { bindings } = await view(ctx);
    expect(bindings.ds1).toEqual({
      snapshot: { hash, rowCount: 2, asOf: expect.any(String), download: expect.objectContaining({ url: expect.any(String) }) },
      refreshing: false,
      freshnessSeconds: 3600,
    });
    const bytes = await downloaded(ctx, bindings.ds1!.snapshot!.download.url);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("PAR1");
    // The blob is readable through the report by hash too (the browser's read path), though the report JSON doesn't name it.
    expect((await ctx.server.request(`/api/blobs/${hash}?report=${ctx.reportId}`)).status).toBe(200);
  });

  it("validates what it is asked to bind", async () => {
    const ctx = await connected();
    for (const body of [{ fileId: "../x", sheetId: 7 }, { fileId: FILE, sheetId: 1.5 }, { fileId: FILE, sheetId: "7" }, { fileId: FILE, sheetId: 7, range: "Tab!A1:B2" }]) {
      expect((await bind(ctx, body)).status).toBe(400);
    }
    expect((await bind(ctx, { fileId: FILE, sheetId: 7 }, "bad%20id")).status).toBe(400);
    expect(ctx.google.fetches).toEqual([]);
  });

  it("needs a Google connection, and edit access to a report that exists", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    const created = await server.reports.create(sheetReport("Sales"));
    const res = await server.request(`/api/reports/${created.id}/bindings/ds1`, send("PUT", { fileId: FILE, sheetId: 7 }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "not_connected" });
    expect((await server.request(`/api/reports/nope/bindings/ds1`, send("PUT", { fileId: FILE, sheetId: 7 }))).status).toBe(404);
  });

  it("keeps the binding when its first refresh fails, and says why (a tab that is gone: pick it again)", async () => {
    const ctx = await connected();
    const res = await bind(ctx, { fileId: FILE, sheetId: 99 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      snapshot: null,
      freshnessSeconds: 3600,
      refresh: { ok: false, error: "Can't read this tab any more. Pick it again.", code: "not_found", reason: "not_found" },
    });
    // A missing tab is a lasting failure: no retries on view until the tab is picked again.
    expect((await view(ctx)).bindings.ds1).toEqual({
      snapshot: null,
      refreshing: false,
      freshnessSeconds: 3600,
      failure: { kind: "broken", reason: "not_found", failedAt: expect.any(String) },
    });
  });

  it("refuses requests from another site", async () => {
    const ctx = await connected();
    const res = await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/ds1`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ fileId: FILE, sheetId: 7 }),
    });
    expect(res.status).toBe(403);
    expect(ctx.google.fetches).toEqual([]);
  });
});

describe("Refresh now", () => {
  it("publishes a new snapshot when the sheet changed, after the 60 s cooldown", async () => {
    const ctx = await connected();
    const first = (await (await bind(ctx)).json()).snapshot;

    const tooSoon = await refreshNow(ctx);
    expect(tooSoon.status).toBe(429);
    expect(tooSoon.headers.get("retry-after")).toBeTruthy();
    expect(await tooSoon.json()).toMatchObject({ code: "cooldown" });

    ctx.google.setSheet(FILE, 7, [...SALES, ["LATAM", "30"]]);
    ctx.server.advanceSeconds(61);
    const res = await refreshNow(ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ outcome: "updated", snapshot: { rowCount: 3 } });
    expect(body.snapshot.hash).not.toBe(first.hash);
    expect((await view(ctx)).bindings.ds1!.snapshot!.hash).toBe(body.snapshot.hash);

    // The cooldown is per binding: another source's Refresh now is not held up.
    ctx.google.setSheet(FILE, 8, SALES);
    await bind(ctx, { fileId: FILE, sheetId: 8 }, "ds2");
    ctx.server.advanceSeconds(61);
    expect((await refreshNow(ctx, "ds2")).status).toBe(200);
  });

  it("does not swap an unchanged sheet's snapshot, but moves its time on", async () => {
    const ctx = await connected();
    const first = (await (await bind(ctx)).json()).snapshot;
    ctx.server.advanceSeconds(120);
    const res = await refreshNow(ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.outcome).toBe("unchanged");
    expect(body.snapshot.hash).toBe(first.hash);
    expect(Date.parse(body.snapshot.asOf)).toBeGreaterThan(Date.parse(first.asOf));
    // Nothing new was stored: one blob row for the one snapshot.
    expect(await ctx.server.database.db.selectFrom("blobs").select("sha256").execute()).toEqual([{ sha256: first.hash }]);
  });

  it("two concurrent refreshes run once", async () => {
    const ctx = await connected();
    await bind(ctx);
    ctx.server.advanceSeconds(61);
    ctx.google.setSheet(FILE, 7, [...SALES, ["LATAM", "30"]]);
    const fetchesBefore = ctx.google.fetches.length;
    const held = ctx.google.holdFetches();
    const a = refreshNow(ctx);
    await held.started;
    // A view while it runs says so, and still has the old snapshot at once.
    expect((await view(ctx)).bindings.ds1).toMatchObject({ refreshing: true, snapshot: { rowCount: 2 } });
    const b = refreshNow(ctx);
    held.release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ctx.google.fetches.length - fetchesBefore).toBe(1);
    expect(ra.status).toBe(200);
    // The second joined the first (or met its cooldown): either way it fetched nothing of its own.
    expect([200, 429]).toContain(rb.status);
    expect((await view(ctx)).bindings.ds1).toMatchObject({ refreshing: false, snapshot: { rowCount: 3 } });
  });

  it("refuses a sheet over the refresh cap before parsing it, keeps the last snapshot, and stops until re-picked", async () => {
    const ctx = await connected({ settings: { maxRefreshMb: 0.001 } }); // ~1 KB
    const first = (await (await bind(ctx)).json()).snapshot;
    ctx.google.setSheet(FILE, 7, [SALES[0]!, ...Array.from({ length: 200 }, (_, i) => [`region-${i}`, String(i)])]);
    ctx.server.advanceSeconds(61);
    const res = await refreshNow(ctx);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "too_large", error: expect.stringMatching(/over 0.001 MB/) });
    expect((await view(ctx)).bindings.ds1!.snapshot!.hash).toBe(first.hash);
    // Over the cap is lasting: Refresh now is refused until the sheet or a smaller range is picked again.
    ctx.google.setSheet(FILE, 7, SALES);
    ctx.server.advanceSeconds(61);
    expect(await (await refreshNow(ctx)).json()).toMatchObject({ code: "broken", reason: "too_large" });
    expect((await bind(ctx)).status).toBe(200);
    ctx.server.advanceSeconds(61);
    expect((await refreshNow(ctx)).status).toBe(200);
  });

  it("honours Google's 429: no refresh before its Retry-After", async () => {
    const ctx = await connected();
    await bind(ctx);
    ctx.server.advanceSeconds(61);
    ctx.google.holdFetches().release(); // no hold, just a fresh state
    // The token refresh is the first Google call of a refresh; fail it as Google would with a busy quota.
    ctx.google.failNext("rate_limited", 300);
    const res = await refreshNow(ctx);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("300");
    ctx.server.advanceSeconds(120);
    const waiting = await refreshNow(ctx);
    expect(waiting.status).toBe(429);
    expect(await waiting.json()).toMatchObject({ code: "rate_limited" });
    const fetches = ctx.google.fetches.length;
    ctx.server.advanceSeconds(200);
    expect((await refreshNow(ctx)).status).toBe(200);
    expect(ctx.google.fetches.length).toBe(fetches + 1);
  });

  it("is for signed-in editors only: never a share link", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts" } });
    const { cookie } = await server.signIn("ada@example.com");
    const ctx: Ctx = { server, google, reportId: "", headers: { cookie } };
    await server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub: "g-1", email: "team@example.com" }), flow: "popup" }, { cookie }));
    const created = await server.request("/api/reports", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(sheetReport("Sales")) });
    ctx.reportId = ((await created.json()) as { id: string }).id;
    google.setSheet(FILE, 7, SALES);
    expect((await bind(ctx)).status).toBe(200);

    const link = await server.request(`/api/reports/${ctx.reportId}/links`, send("POST", { label: "Board", role: "view" }, { cookie }));
    const { token } = (await link.json()) as { token: string };
    const viaLink = { "x-querycast-share-token": token };
    server.advanceSeconds(61);
    const fetches = google.fetches.length;
    expect((await refreshNow(ctx, "ds1", viaLink)).status).toBeGreaterThanOrEqual(400);
    expect((await bind(ctx, { fileId: FILE, sheetId: 7 }, "ds1", viaLink)).status).toBeGreaterThanOrEqual(400);
    expect(google.fetches.length).toBe(fetches);

    // The view link sees the bound snapshot's time, never its bytes.
    const shared = await (await server.request("/api/share", { headers: viaLink })).json();
    const snapshot = shared.bindings.ds1.snapshot;
    expect(snapshot).toEqual({ hash: expect.any(String), rowCount: 2, asOf: expect.any(String) });
    expect((await server.request(`/api/blobs/${snapshot.hash}?report=${ctx.reportId}`, { headers: viaLink })).status).toBe(404);
  });
});

describe("publish checks", () => {
  /** Starts a Refresh now that is held at Google, runs `meanwhile`, lets it finish, and returns its answer. */
  async function interrupted(
    ctx: Ctx,
    meanwhile: (held: ReturnType<Ctx["google"]["holdFetches"]>) => Promise<void>,
    headers = ctx.headers,
  ) {
    ctx.server.advanceSeconds(61);
    ctx.google.setSheet(FILE, 7, [...SALES, ["LATAM", "30"]]);
    const held = ctx.google.holdFetches();
    const pending = refreshNow(ctx, "ds1", headers);
    await held.started;
    await meanwhile(held);
    held.release();
    return pending;
  }

  it("rejects when the binding changed meanwhile (re-picked), and the new binding's refresh wins", async () => {
    const ctx = await connected();
    const first = (await (await bind(ctx)).json()).snapshot;
    ctx.google.setSheet(FILE, 9, [["region", "amount"], ["NA", "5"]]);
    let repick: Promise<Response> | undefined;
    const res = await interrupted(ctx, async (held) => {
      repick = bind(ctx, { fileId: FILE, sheetId: 9 });
      // Let go of the first refresh only once the re-pick is stored (its own first refresh then waits at Google too).
      await held.waitFor(2);
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "binding_changed" });
    expect(await (await repick!).json()).toMatchObject({ refresh: { ok: true }, snapshot: { rowCount: 1 } });
    const now = (await view(ctx)).bindings.ds1!.snapshot!;
    expect(now.rowCount).toBe(1);
    expect(now.hash).not.toBe(first.hash);
  });

  it("rejects when the binding was deleted meanwhile", async () => {
    const ctx = await connected();
    await bind(ctx);
    const res = await interrupted(ctx, async () => {
      expect((await ctx.server.request(`/api/reports/${ctx.reportId}/bindings/ds1`, send("DELETE"))).status).toBe(204);
    });
    expect(res.status).toBe(409);
    expect((await view(ctx)).bindings).toEqual({});
  });

  it("rejects when the credential was replaced meanwhile (another Google account connected)", async () => {
    const ctx = await connected();
    const first = (await (await bind(ctx)).json()).snapshot;
    const res = await interrupted(ctx, async () => {
      const code = ctx.google.issueCode({ sub: "g-2", email: "other@example.com" });
      expect((await ctx.server.request("/api/google/connect", send("POST", { code, flow: "popup" }))).status).toBe(409);
      expect((await ctx.server.request("/api/google/connect/replace", send("POST", {}))).status).toBe(200);
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "credential_changed" });
    expect((await view(ctx)).bindings.ds1!.snapshot!.hash).toBe(first.hash);
  });

  it("rejects when the credential's user is no longer an editor of the report", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", allowedDomains: ["example.com"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    await server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub: "g-ada", email: "ada@gmail.com" }), flow: "popup" }, ada));
    const created = await server.request("/api/reports", { method: "POST", headers: { "content-type": "application/json", ...ada }, body: JSON.stringify(sheetReport("Sales")) });
    const ctx: Ctx = { server, google, reportId: ((await created.json()) as { id: string }).id, headers: ada };
    google.setSheet(FILE, 7, SALES);
    const first = (await (await bind(ctx)).json()).snapshot;
    expect((await server.request("/api/me", { headers: grace })).status).toBe(200);

    // Grace (a co-editor) asks for Refresh now; it runs on Ada's credential, and Ada loses access meanwhile.
    const res = await interrupted(
      ctx,
      async () => {
        const adaUser = await server.database.db.selectFrom("users").select("id").where("email", "=", "ada@example.com").executeTakeFirstOrThrow();
        await server.database.db.deleteFrom("memberships").where("user_id", "=", adaUser.id).execute();
      },
      grace,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "not_editor" });
    expect((await view(ctx, grace)).bindings.ds1!.snapshot!.hash).toBe(first.hash);
    const row = await server.database.db.selectFrom("sheet_bindings").select(["credential_user_id", "lock_token"]).executeTakeFirstOrThrow();
    expect(row.lock_token).toBeNull();
  });
});

describe("audit and storage", () => {
  it("writes one structured log line per refresh, with no tokens or titles", async () => {
    const logLines: string[] = [];
    const ctx = await connected({ logLines });
    await bind(ctx);
    ctx.server.advanceSeconds(61);
    await refreshNow(ctx);
    const lines = logLines.filter((line) => line.includes("sheet refresh "));
    expect(lines).toHaveLength(2);
    const parsed = lines.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
    const bindingId = (await ctx.server.database.db.selectFrom("sheet_bindings").select("id").executeTakeFirstOrThrow()).id;
    expect(parsed).toEqual([
      { binding: bindingId, file: FILE, trigger: "implicit", outcome: "updated", rows: 2 },
      { binding: bindingId, file: FILE, trigger: "implicit", outcome: "unchanged", rows: 2 },
    ]);
    const all = logLines.join("\n");
    for (const secret of [...ctx.google.allRefreshTokens(), "ya29.", "Sales"]) expect(all).not.toContain(secret);
  });

  it("gc keeps a binding's snapshot, which no report JSON names, and collects it once the source is removed", async () => {
    const ctx = await connected();
    const { hash } = (await (await bind(ctx)).json()).snapshot;
    const later = Date.now() + GC_GRACE_MS + 86_400_000;
    expect(await collectGarbage(ctx.server.database.db, ctx.server.blobs, later)).toBe(0);
    expect(await ctx.server.blobs.head({ workspaceId: "00000000-0000-7000-8000-000000000000", sha256: hash })).not.toBeNull();
    const current = (await (await ctx.server.request(`/api/reports/${ctx.reportId}`)).json()) as { rev: number; report: Report };
    await ctx.server.request(`/api/reports/${ctx.reportId}?baseRev=${current.rev}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: serializeReport({ ...current.report, dataSources: [] }),
    });
    await ctx.server.blobs.touch({ workspaceId: "00000000-0000-7000-8000-000000000000", sha256: hash }, new Date(0));
    expect(await collectGarbage(ctx.server.database.db, ctx.server.blobs, later)).toBe(1);
  });

  it("with the feature off, binding routes answer 404 and the view carries no bindings", async () => {
    const server = await serve({ google: createFakeGoogle(), credentialsKey: null });
    const created = await server.reports.create(sheetReport("Sales"));
    expect((await server.request(`/api/reports/${created.id}/bindings/ds1`, send("PUT", { fileId: FILE, sheetId: 7 }))).status).toBe(404);
    expect(((await (await server.request(`/api/reports/${created.id}`)).json()) as { bindings: unknown }).bindings).toEqual({});
  });

  it("drops the initial uploaded copy when a private sheet binds, so it counts once and fits at the limit", async () => {
    let storageBytes: number | null = null;
    const ctx = await connected({ extensions: { limitsFor: async () => ({ maxReports: null, storageBytes, maxFileBytes: null }) } });
    const used = async () =>
      ((await (await ctx.server.request("/api/me")).json()) as { limits: { storageUsedBytes: number } }).limits.storageUsedBytes;
    // Mirror addPrivateSheet: upload a file copy into report_files and save its hash, then bind to the server.
    const uploaded = new File(["region,amount\nEMEA,10\nAPAC,20\n".repeat(40)], "sheet.parquet", { type: "application/vnd.apache.parquet" });
    await ctx.server.files.put(ctx.reportId, "ds1", uploaded);
    const meta = (await (await ctx.server.request(`/api/reports/${ctx.reportId}/files/ds1`)).json()) as { sha256: string };
    const current = (await (await ctx.server.request(`/api/reports/${ctx.reportId}`)).json()) as { rev: number; report: Report };
    current.report.dataSources[0]!.snapshot = { hash: meta.sha256, rowCount: 2, createdAt: new Date().toISOString() };
    expect(
      (await ctx.server.request(`/api/reports/${ctx.reportId}?baseRev=${current.rev}`, { method: "PUT", headers: { "content-type": "application/json" }, body: serializeReport(current.report) })).status,
    ).toBe(200);
    const initial = await used();
    expect(initial).toBe(uploaded.size);

    // At the exact limit of the uploaded copy, binding replaces it with the server's snapshot instead of counting both.
    storageBytes = initial;
    const bound = await bind(ctx);
    expect(bound.status).toBe(200);
    expect(await bound.json()).toMatchObject({ refresh: { ok: true, outcome: "updated" } });
    expect(await ctx.server.files.list(ctx.reportId)).toEqual([]);
    const after = await used();
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThanOrEqual(initial);
  });
});
