import { afterEach, describe, expect, it } from "vitest";
import { BIGQUERY_CONNECT_SCOPES, BIGQUERY_READONLY_SCOPE, DRIVE_FILE_SCOPE } from "../google/google";
import { createFakeGoogle } from "../test/fakeGoogle";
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

/** What the app sends: same origin, `X-Requested-With`, JSON. */
const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", origin: ORIGIN, "x-requested-with": "QueryCast", ...headers },
  body: JSON.stringify(body),
});

const connect = (server: TestServer, code: string, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
  server.request("/api/google/connect", post({ code, flow: "popup", ...extra }, headers));

describe("connecting Google on the server", () => {
  it("stores an active credential the server can use, and returns only a short-lived access token", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    expect(await (await server.request("/api/google/connection")).json()).toEqual({ connected: false, shared: true });

    const code = google.issueCode({ sub: "g-1", email: "ada@example.com" });
    const res = await connect(server, code);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      accessToken: expect.stringMatching(/^ya29\./),
      expiresIn: expect.any(Number),
      email: "ada@example.com",
      scopes: [DRIVE_FILE_SCOPE, "openid"],
    });
    expect(google.exchanges).toEqual([{ code, redirectUri: "postmessage" }]);

    const connection = await (await server.request("/api/google/connection")).json();
    expect(connection).toEqual({
      connected: true,
      shared: true,
      email: "ada@example.com",
      status: "active",
      connectedAt: expect.any(String),
      scopes: [DRIVE_FILE_SCOPE, "openid"],
      brokenSources: [],
    });

    // Usable: a later pick gets a fresh access token minted from the stored refresh token.
    const picker = await server.request("/api/google/picker-token", post({}));
    expect(picker.status).toBe(200);
    const token = await picker.json();
    expect(token).toEqual({ accessToken: expect.stringMatching(/^ya29\./), expiresIn: expect.any(Number) });
    expect(token.accessToken).not.toBe(body.accessToken);
    expect(google.refreshedWith).toEqual([google.refreshTokenFor("g-1")]);
  });

  it("asks Google with the redirect URI of the flow that produced the code", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { baseUrl: "https://studio.example.com" } });
    const code = google.issueCode({ sub: "g-1", email: "ada@example.com" });
    const res = await server.request("/api/google/connect", post({ code, flow: "redirect" }, { origin: "https://studio.example.com" }));
    expect(res.status).toBe(200);
    expect(google.exchanges).toEqual([{ code, redirectUri: "https://studio.example.com/google/callback" }]);
  });

  it("keeps the token sealed: the database holds no plaintext token", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    const rows = await server.database.db.selectFrom("google_credentials").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(google.refreshTokenFor("g-1"));
  });

  it("refuses a sign-in whose ID token was issued to another client", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    const res = await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com", audience: "someone-else.apps.googleusercontent.com" }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/not issued to this server/i);
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({ connected: false });
  });

  it("refuses a sign-in that did not grant access to picked files, and revokes what it was given", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    const res = await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com", scope: "openid" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/allow access/i), code: "missing_scope", scope: DRIVE_FILE_SCOPE });
    expect(google.revoked).toEqual([google.refreshTokenFor("g-1")]);
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({ connected: false });
  });

  it("refuses a code Google does not accept", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    const res = await connect(server, "not-a-code");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/try connecting again/i);
  });

  it("without offline access and no stored credential, stores nothing and says how to fix it", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    const res = await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com", refreshToken: false }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "no_offline_access" });
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({ connected: false });
  });

  it("reconnecting the same account without a new refresh token keeps the stored one usable", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    const again = await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com", refreshToken: false }));
    expect(again.status).toBe(200);
    expect((await server.request("/api/google/picker-token", post({}))).status).toBe(200);
  });

  it("connecting a different Google account replaces the old credential and revokes its token once confirmed", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    const res = await connect(server, google.issueCode({ sub: "g-2", email: "grace@example.com" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "replace_account", breaks: 0 });
    expect(google.revoked).toEqual([]);
    expect((await server.request("/api/google/connect/replace", post({}))).status).toBe(200);
    expect(google.revoked).toEqual([google.refreshTokenFor("g-1")]);
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({ email: "grace@example.com", status: "active" });
    await server.request("/api/google/picker-token", post({}));
    expect(google.refreshedWith).toEqual([google.refreshTokenFor("g-2")]);
  });

  it("refuses cross-site requests: a foreign or missing Origin, or no X-Requested-With", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    const code = google.issueCode({ sub: "g-1", email: "ada@example.com" });
    expect((await connect(server, code, { origin: "https://evil.example" })).status).toBe(403);
    const noOrigin = post({ code, flow: "popup" });
    delete (noOrigin.headers as Record<string, string>).origin;
    expect((await server.request("/api/google/connect", noOrigin)).status).toBe(403);
    const noXrw = post({ code, flow: "popup" });
    delete (noXrw.headers as Record<string, string>)["x-requested-with"];
    expect((await server.request("/api/google/connect", noXrw)).status).toBe(403);
    expect((await server.request("/api/google/picker-token", post({}, { origin: "https://evil.example" }))).status).toBe(403);
    expect(google.exchanges).toEqual([]);
  });

  it("rejects a malformed body without asking Google", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    for (const body of [{}, { code: "" }, { code: 5, flow: "popup" }, { code: "c", flow: "elsewhere" }]) {
      expect((await server.request("/api/google/connect", post(body))).status).toBe(400);
    }
    expect(google.exchanges).toEqual([]);
  });
});

describe("the picker token", () => {
  it("says there is no connection yet", async () => {
    const server = await serve({ google: createFakeGoogle() });
    const res = await server.request("/api/google/picker-token", post({}));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "not_connected" });
  });

  it("marks the credential broken when Google refuses the refresh token, and asks to reconnect", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    google.expire(google.refreshTokenFor("g-1"));
    const res = await server.request("/api/google/picker-token", post({}));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "reconnect" });
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({ connected: true, status: "broken" });

    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({ status: "active" });
    expect((await server.request("/api/google/picker-token", post({}))).status).toBe(200);
  });

  it("asks to reconnect when the stored token no longer decrypts (the key changed)", async () => {
    const google = createFakeGoogle();
    const first = await serve({ google });
    await connect(first, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    const restarted = await startTestServer({ google, database: first.database, credentialsKey: crypto.getRandomValues(new Uint8Array(32)) });
    const res = await restarted.request("/api/google/picker-token", post({}));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "reconnect" });
    expect(google.refreshedWith).toEqual([]);
  });

  it("answers a temporary Google failure with 503 and keeps the credential", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    google.failNext("unavailable");
    expect((await server.request("/api/google/picker-token", post({}))).status).toBe(503);
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({ status: "active" });
  });
});

const fetchTab = (server: TestServer, body: unknown, headers: Record<string, string> = {}) =>
  server.request("/api/google/fetch", post(body, headers));

describe("one server fetch of a picked tab", () => {
  it("reads the tab's grid range with the stored credential and returns its rows as the browser would build them", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    google.setSheet("1Sales_x-Y", 42, [
      ["skipped", "skipped", "skipped", "skipped"],
      ["region", "", "region", "outside"],
      ["EMEA", "10", "TRUE", "outside"],
      ["APAC"],
      ["not asked for"],
    ]);

    const range = { startRowIndex: 1, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: 3 };
    const res = await fetchTab(server, { fileId: "1Sales_x-Y", sheetId: 42, range });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    // The shared conversion (src/data/sheetValues.ts): DuckDB's header names, ragged rows padded with nulls, all text.
    expect(await res.json()).toEqual({
      columns: ["region", "column1", "region_1"],
      rows: [
        ["EMEA", "10", "TRUE"],
        ["APAC", null, null],
      ],
    });
    expect(google.fetches).toEqual([{ fileId: "1Sales_x-Y", range: { sheetId: 42, ...range } }]);
    expect(google.refreshedWith).toEqual([google.refreshTokenFor("g-1")]);

    google.setSheet("1Sales_x-Y", 0, [["a"], ["1"]]);
    expect(await (await fetchTab(server, { fileId: "1Sales_x-Y", sheetId: 0 })).json()).toEqual({ columns: ["a"], rows: [["1"]] });
    expect(google.fetches[1]).toEqual({ fileId: "1Sales_x-Y", range: { sheetId: 0 } });
  });

  it("refuses a malformed file id, sheet id or grid range without asking Google", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    const bad: unknown[] = [
      null,
      { sheetId: 0 },
      { fileId: "", sheetId: 0 },
      { fileId: "../../drive/v3/files", sheetId: 0 },
      { fileId: "1Sales?fields=*", sheetId: 0 },
      { fileId: "a".repeat(201), sheetId: 0 },
      { fileId: 12, sheetId: 0 },
      { fileId: "1Sales" },
      { fileId: "1Sales", sheetId: "42" },
      { fileId: "1Sales", sheetId: -1 },
      { fileId: "1Sales", sheetId: 1.5 },
      { fileId: "1Sales", sheetId: 2 ** 31 },
      { fileId: "1Sales", sheetId: 0, range: "A1:C10" },
      { fileId: "1Sales", sheetId: 0, range: { startRowIndex: -1 } },
      { fileId: "1Sales", sheetId: 0, range: { endColumnIndex: 0.5 } },
      { fileId: "1Sales", sheetId: 0, range: { startRowIndex: 5, endRowIndex: 5 } },
      { fileId: "1Sales", sheetId: 0, range: { startColumnIndex: 3, endColumnIndex: 1 } },
      { fileId: "1Sales", sheetId: 0, range: { sheetId: 7 } },
    ];
    for (const body of bad) {
      const res = await fetchTab(server, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error).toMatch(/file id, sheet id/i);
    }
    expect(google.fetches).toEqual([]);
    expect(google.refreshedWith).toEqual([]);
  });

  it("reads only with the signed-in user's own credential", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", allowedDomains: ["example.com"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    await connect(server, google.issueCode({ sub: "g-ada", email: "ada@gmail.com" }), ada);
    google.setSheet("1Sales", 0, [["a"], ["1"]]);

    const forGrace = await fetchTab(server, { fileId: "1Sales", sheetId: 0 }, grace);
    expect(forGrace.status).toBe(409);
    expect(await forGrace.json()).toMatchObject({ code: "not_connected" });
    expect(google.fetches).toEqual([]);
    expect((await server.request("/api/google/fetch", post({ fileId: "1Sales", sheetId: 0 }, { "x-querycast-share-token": "x" }))).status).toBe(401);
    expect((await server.request("/api/google/fetch", post({ fileId: "1Sales", sheetId: 0 }, { ...ada, origin: "https://evil.example" }))).status).toBe(403);
    expect(google.fetches).toEqual([]);

    expect((await fetchTab(server, { fileId: "1Sales", sheetId: 0 }, ada)).status).toBe(200);
  });

  it("says the tab is gone (404 not_found) when it was deleted, and asks to reconnect when the credential is dead", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    google.setSheet("1Sales", 42, [["a"], ["1"]]);
    google.deleteSheet("1Sales", 42);
    const gone = await fetchTab(server, { fileId: "1Sales", sheetId: 42 });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ code: "not_found" });

    google.setSheet("1Sales", 42, [["a"], ["1"]]);
    // The cached access token is still unexpired: Google's 401 alone leads to re-minting, which fails with invalid_grant.
    google.expire(google.refreshTokenFor("g-1"));
    const dead = await fetchTab(server, { fileId: "1Sales", sheetId: 42 });
    expect(dead.status).toBe(409);
    expect(await dead.json()).toMatchObject({ code: "reconnect", reason: "invalid_grant" });
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({ status: "broken" });
  });
});

describe("incremental consent for BigQuery and scope persistence", () => {
  it("connects BigQuery without drive.file using ID token email (never calling Drive about.get), omits accessToken, and gates Sheets endpoints", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { googleApiKey: null } });

    expect(await (await server.request("/api/config")).json()).toEqual({
      server: true,
      auth: "none",
      maxSnapshotMb: 500,
      google: { clientId: google.clientId },
      googleConnect: true,
    });

    const bqCode = google.issueCode({ sub: "g-1", email: "ada@example.com", scope: BIGQUERY_CONNECT_SCOPES.join(" ") });
    const res = await connect(server, bqCode, {}, { purpose: "bigquery" });
    expect(res.status).toBe(200);
    const bqBody = await res.json();
    expect(bqBody).toEqual({
      email: "ada@example.com",
      scopes: ["email", BIGQUERY_READONLY_SCOPE, "openid"],
    });
    expect(bqBody.accessToken).toBeUndefined();
    expect(bqBody.expiresIn).toBeUndefined();
    expect(google.accountEmailCalls).toBe(0);

    const conn = await (await server.request("/api/google/connection")).json();
    expect(conn).toMatchObject({
      connected: true,
      email: "ada@example.com",
      status: "active",
      scopes: ["email", BIGQUERY_READONLY_SCOPE, "openid"],
    });

    const pickerRes = await server.request("/api/google/picker-token", post({}));
    expect(pickerRes.status).toBe(403);
    expect(await pickerRes.json()).toMatchObject({ code: "missing_scope", scope: DRIVE_FILE_SCOPE });
    const fetchRes = await fetchTab(server, { fileId: "1Sales", sheetId: 0 });
    expect(fetchRes.status).toBe(403);
    expect(await fetchRes.json()).toMatchObject({ code: "missing_scope", scope: DRIVE_FILE_SCOPE });
    expect(google.refreshedWith).toEqual([]);

    // The browser only ever gets a drive.file-only access token, never bigquery.readonly.
    const sheetsCode = google.issueCode({
      sub: "g-1",
      email: "ada@example.com",
      scope: `openid email ${DRIVE_FILE_SCOPE} ${BIGQUERY_READONLY_SCOPE}`,
      refreshToken: false,
    });
    const upgraded = await connect(server, sheetsCode);
    expect(upgraded.status).toBe(200);
    const upgradedBody = (await upgraded.json()) as { accessToken: string; email: string; scopes: string[] };
    expect(upgradedBody).toMatchObject({
      email: "ada@example.com",
      scopes: ["email", BIGQUERY_READONLY_SCOPE, DRIVE_FILE_SCOPE, "openid"],
    });
    expect(google.scopesOfAccessToken(upgradedBody.accessToken)).toEqual([DRIVE_FILE_SCOPE]);

    const pickerToken = (await (await server.request("/api/google/picker-token", post({}))).json()) as { accessToken: string };
    expect(google.scopesOfAccessToken(pickerToken.accessToken)).toEqual([DRIVE_FILE_SCOPE]);
    expect(google.refreshRequests.at(-1)).toEqual({
      refreshToken: google.refreshTokenFor("g-1"),
      scope: DRIVE_FILE_SCOPE,
    });
  });

  it("upgrades a Sheets credential to BigQuery for the same account without a new refresh token, bumping revision and invalidating cached tokens", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));

    const t1 = (await (await server.request("/api/google/picker-token", post({}))).json()) as { accessToken: string };
    expect(google.refreshedWith).toHaveLength(1);

    const bqCode = google.issueCode({
      sub: "g-1",
      email: "ada@example.com",
      scope: BIGQUERY_CONNECT_SCOPES.join(" "),
      refreshToken: false,
    });
    const res = await connect(server, bqCode, {}, { purpose: "bigquery" });
    expect(res.status).toBe(200);
    const bqBody = await res.json();
    expect(bqBody).toEqual({
      email: "ada@example.com",
      scopes: ["email", BIGQUERY_READONLY_SCOPE, DRIVE_FILE_SCOPE, "openid"],
    });
    expect(bqBody.accessToken).toBeUndefined();

    const row = await server.database.db.selectFrom("google_credentials").select(["revision", "scopes"]).where("user_id", "=", "server").executeTakeFirstOrThrow();
    expect(Number(row.revision)).toBe(2);
    expect(row.scopes).toBe(`email ${BIGQUERY_READONLY_SCOPE} ${DRIVE_FILE_SCOPE} openid`);

    // The scope expansion bumped the revision, so this mints fresh rather than reusing the cached token.
    const t2 = (await (await server.request("/api/google/picker-token", post({}))).json()) as { accessToken: string };
    expect(t2.accessToken).not.toBe(t1.accessToken);
    expect(google.refreshedWith).toHaveLength(2);
    expect(google.refreshRequests.at(-1)).toEqual({
      refreshToken: google.refreshTokenFor("g-1"),
      scope: DRIVE_FILE_SCOPE,
    });
    expect(google.scopesOfAccessToken(t2.accessToken)).toEqual([DRIVE_FILE_SCOPE]);
  });

  it("records granted scopes verbatim when a new refresh token arrives (never claiming scopes the new token cannot mint)", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(
      server,
      google.issueCode({
        sub: "g-1",
        email: "ada@example.com",
        scope: `openid email ${DRIVE_FILE_SCOPE} ${BIGQUERY_READONLY_SCOPE}`,
      }),
    );
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({
      scopes: ["email", BIGQUERY_READONLY_SCOPE, DRIVE_FILE_SCOPE, "openid"],
    });

    // A new refresh token replaces the scopes rather than adding to them.
    const downgradedCode = google.issueCode({
      sub: "g-1",
      email: "ada@example.com",
      scope: `openid ${DRIVE_FILE_SCOPE}`,
      refreshToken: true,
    });
    const res = await connect(server, downgradedCode);
    expect(res.status).toBe(200);
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({
      scopes: [DRIVE_FILE_SCOPE, "openid"],
    });
  });

  it("rejects missing bigquery.readonly with 400 and does NOT revoke an existing active same-account credential", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));

    // Same user unchecks BigQuery during incremental consent (include_granted_scopes still carries drive.file).
    const unchecked = google.issueCode({ sub: "g-1", email: "ada@example.com", scope: `openid email ${DRIVE_FILE_SCOPE}` });
    const res = await connect(server, unchecked, {}, { purpose: "bigquery" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "missing_scope", scope: BIGQUERY_READONLY_SCOPE });
    expect(google.revoked).toEqual([]);
    expect((await server.request("/api/google/picker-token", post({}))).status).toBe(200);

    const exchangesBefore = google.exchanges.length;
    expect((await server.request("/api/google/connect", post({ code: "c", flow: "popup", purpose: "gmail" }))).status).toBe(400);
    expect(google.exchanges.length).toBe(exchangesBefore);
  });

  it("still requires a refresh token when upgrading a broken or undecryptable credential", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    google.expire(google.refreshTokenFor("g-1"));
    expect((await server.request("/api/google/picker-token", post({}))).status).toBe(409);

    const noRefresh = google.issueCode({
      sub: "g-1",
      email: "ada@example.com",
      scope: BIGQUERY_CONNECT_SCOPES.join(" "),
      refreshToken: false,
    });
    const res = await connect(server, noRefresh, {}, { purpose: "bigquery" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "no_offline_access" });

    // A rotated key leaves the active credential undecryptable.
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    const restarted = await startTestServer({ google, database: server.database, credentialsKey: crypto.getRandomValues(new Uint8Array(32)) });
    const undecryptableCode = google.issueCode({
      sub: "g-1",
      email: "ada@example.com",
      scope: BIGQUERY_CONNECT_SCOPES.join(" "),
      refreshToken: false,
    });
    const res2 = await connect(restarted, undecryptableCode, {}, { purpose: "bigquery" });
    expect(res2.status).toBe(409);
    expect(await res2.json()).toMatchObject({ code: "no_offline_access" });
    expect(await (await restarted.request("/api/google/connection")).json()).toMatchObject({ status: "broken" });
  });

  it("preserves scopes on pending different-account replacement and applies them on replace", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));

    const otherCode = google.issueCode({ sub: "g-2", email: "grace@example.com", scope: BIGQUERY_CONNECT_SCOPES.join(" ") });
    const pendingRes = await connect(server, otherCode, {}, { purpose: "bigquery" });
    expect(pendingRes.status).toBe(409);
    expect(await pendingRes.json()).toMatchObject({ code: "replace_account", email: "grace@example.com", previousEmail: "ada@example.com" });

    const replaceRes = await server.request("/api/google/connect/replace", post({}));
    expect(replaceRes.status).toBe(200);
    const replaceBody = await replaceRes.json();
    expect(replaceBody).toEqual({
      email: "grace@example.com",
      scopes: ["email", BIGQUERY_READONLY_SCOPE, "openid"],
      broke: 0,
    });
    expect(replaceBody.accessToken).toBeUndefined();
    expect(await (await server.request("/api/google/connection")).json()).toMatchObject({
      email: "grace@example.com",
      scopes: ["email", BIGQUERY_READONLY_SCOPE, "openid"],
    });
  });
});

describe("server access-token caching through routes", () => {
  it("reuses cached tokens across picker-token and fetch, coalesces concurrent calls, and invalidates on disconnect/replace", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" }));
    google.setSheet("1Sales", 0, [["a"], ["1"]]);

    const held = google.holdTokenRefreshes();
    const pending = Promise.all([
      server.request("/api/google/picker-token", post({})),
      server.request("/api/google/picker-token", post({})),
      fetchTab(server, { fileId: "1Sales", sheetId: 0 }),
      fetchTab(server, { fileId: "1Sales", sheetId: 0 }),
    ]);
    await held.started;
    held.release();
    const results = await pending;
    for (const r of results) expect(r.status).toBe(200);
    expect(google.refreshedWith).toHaveLength(1);

    const cached = await (await server.request("/api/google/picker-token", post({}))).json();
    expect(google.refreshedWith).toHaveLength(1);

    server.advanceSeconds(3540);
    const refreshed = await (await server.request("/api/google/picker-token", post({}))).json();
    expect(refreshed.accessToken).not.toBe(cached.accessToken);
    expect(google.refreshedWith).toHaveLength(2);

    expect((await server.request("/api/google/connection", { method: "DELETE", headers: { origin: ORIGIN, "x-requested-with": "QueryCast" } })).status).toBe(204);
    expect((await server.request("/api/google/picker-token", post({}))).status).toBe(409);
  });
});

describe("who shares a credential", () => {
  it("with no sign-in, everyone uses the one server connection", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connect(server, google.issueCode({ sub: "g-1", email: "team@example.com" }));
    const rows = await server.database.db.selectFrom("google_credentials").select("user_id").execute();
    expect(rows).toEqual([{ user_id: "server" }]);
    const status = await (await server.request("/api/google/connection")).json();
    expect(status).toMatchObject({ connected: true, shared: true, email: "team@example.com" });
    expect((await server.request("/api/google/picker-token", post({}))).status).toBe(200);
  });

  it("with accounts, each user has their own, and only its user gets picker tokens from it", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", allowedDomains: ["example.com"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");

    expect((await connect(server, google.issueCode({ sub: "g-ada", email: "ada@gmail.com" }), ada)).status).toBe(200);
    expect(await (await server.request("/api/google/connection", { headers: ada })).json()).toMatchObject({ connected: true, shared: false });
    expect(await (await server.request("/api/google/connection", { headers: grace })).json()).toEqual({ connected: false, shared: false });

    const forGrace = await server.request("/api/google/picker-token", post({}, grace));
    expect(forGrace.status).toBe(409);
    expect(await forGrace.json()).toMatchObject({ code: "not_connected" });
    expect(google.refreshedWith).toEqual([]);
    expect((await server.request("/api/google/picker-token", post({}, ada))).status).toBe(200);
  });

  it("deleting an account deletes its Google credential", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", allowedDomains: ["example.com"], workspaces: "personal" } });
    const ada = await server.signIn("ada@example.com");
    await connect(server, google.issueCode({ sub: "g-ada", email: "ada@gmail.com" }), ada);
    expect((await server.request("/api/me", { method: "DELETE", headers: ada })).status).toBe(204);
    expect(await server.database.db.selectFrom("google_credentials").selectAll().execute()).toEqual([]);
  });

  it("a share link cannot connect or get tokens", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts" } });
    const headers = { "x-querycast-share-token": "not-a-real-token" };
    expect((await connect(server, google.issueCode({ sub: "g-1", email: "a@example.com" }), headers)).status).toBe(401);
    expect(google.exchanges).toEqual([]);
  });
});

describe("with the feature off", () => {
  const configs: [string, TestServerOptions][] = [
    ["no credentials key or client secret", {}],
    ["no credentials key", { google: createFakeGoogle(), credentialsKey: null }],
  ];
  for (const [name, options] of configs) {
    it(`(${name}) /api/config does not offer it and the endpoints refuse`, async () => {
      const server = await serve({ ...options, settings: { googleClientId: "id.apps.googleusercontent.com", googleApiKey: "key" } });
      const config = await (await server.request("/api/config")).json();
      expect(config.googleConnect).toBeUndefined();
      expect((await server.request("/api/google/connection")).status).toBe(404);
      expect((await server.request("/api/google/connect", post({ code: "c", flow: "popup" }))).status).toBe(404);
      expect((await server.request("/api/google/picker-token", post({}))).status).toBe(404);
      expect((await server.request("/api/google/fetch", post({ fileId: "1Sales", sheetId: 0 }))).status).toBe(404);
    });
  }

  it("with it on, /api/config says so and lists only allowed fields", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    const config = await (await server.request("/api/config")).json();
    expect(config).toEqual({
      server: true,
      auth: "none",
      maxSnapshotMb: 500,
      google: { clientId: google.clientId, apiKey: expect.any(String) },
      googleConnect: true,
    });
  });
});

describe("tokens stay secret", () => {
  it("no refresh token in any response or log line, and access tokens only where the design returns them", async () => {
    const google = createFakeGoogle();
    const lines: string[] = [];
    const server = await serve({ google, logLines: lines });
    const responses: string[] = [];
    const record = async (res: Response) => {
      responses.push(`${res.status} ${JSON.stringify(Object.fromEntries(res.headers))} ${await res.text()}`);
    };
    await record(await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com" })));
    await record(await server.request("/api/google/connection"));
    await record(await server.request("/api/config"));
    await record(await server.request("/api/google/picker-token", post({})));
    google.setSheet("1Sales", 0, [["a"], ["1"]]);
    await record(await fetchTab(server, { fileId: "1Sales", sheetId: 0 }));
    google.expire(google.refreshTokenFor("g-1"));
    server.advanceSeconds(3600);
    await record(await server.request("/api/google/picker-token", post({})));
    await record(await connect(server, google.issueCode({ sub: "g-1", email: "ada@example.com", scope: "openid" })));

    const everything = [...responses, ...lines].join("\n");
    for (const secret of google.allRefreshTokens()) expect(everything).not.toContain(secret);
    for (const secret of google.allIdTokens()) expect(everything).not.toContain(secret);
    expect(lines.join("\n")).not.toMatch(/ya29\./);
    expect(responses[1]).not.toMatch(/ya29\./);
    expect(responses[2]).not.toMatch(/ya29\.|GOCSPX/);
    expect(responses[4]).toMatch(/^200 /);
    expect(responses[4]).not.toMatch(/ya29\./);
    expect(lines.length).toBeGreaterThan(0);
  });
});
