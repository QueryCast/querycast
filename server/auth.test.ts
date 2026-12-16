import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMigrations } from "better-auth/db/migration";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../src/document/factory";
import { serializeReport } from "../src/document/serialize";
import { addPasswordAccount, parseUserCommand, removeAccount, resetPasswordLink } from "./accounts";
import { NOT_ALLOWED } from "./auth";
import { SHARE_TOKEN_HEADER } from "./links/store";
import { folderAssets } from "./routes/assets";
import { createFakeIssuer, type FakeIssuer } from "./test/fakeIssuer";
import { ORIGIN, openTestDatabase, startTestServer, type TestServer, type TestServerOptions } from "./test/harness";

const open: TestServer[] = [];
const issuers: FakeIssuer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
  await Promise.all(issuers.splice(0).map((i) => i.close()));
});

async function start(options: TestServerOptions = {}) {
  const server = await startTestServer({ ...options, settings: { auth: "accounts", ...options.settings } });
  open.push(server);
  return server;
}

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
  body: JSON.stringify(body),
});

const tokenOf = (link: string) => new URL(link).hash.slice(1);
const sessionCookie = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");

/** As the app does: set the password through the link, then sign in with it. */
async function setPasswordAndSignIn(server: TestServer, email: string, link: string, password = "correct horse battery") {
  const set = await server.request("/api/auth/reset-password", json({ token: tokenOf(link), newPassword: password }));
  expect(set.status).toBe(200);
  const signedIn = await server.request("/api/auth/sign-in/email", json({ email, password }));
  expect(signedIn.status).toBe(200);
  return { cookie: sessionCookie(signedIn) };
}

describe("the schema", () => {
  it("has everything Better Auth expects, so nothing depends on it migrating at runtime", async () => {
    const server = await start();
    const { toBeCreated, toBeAdded } = await getMigrations(server.auth!.options);
    expect({ toBeCreated, toBeAdded }).toEqual({ toBeCreated: [], toBeAdded: [] });
  });
});

describe("password accounts", () => {
  it("are added from the command line with a one-use link; the password set there signs in, and signing out ends the session", async () => {
    const server = await start();
    const link = await addPasswordAccount(server.auth!, { baseUrl: ORIGIN, auth: "accounts", allowedEmails: [], allowedDomains: [] }, { email: "Ada@Example.com" });
    expect(link).toMatch(/^http:\/\/querycast\.test\/set-password#[\w-]{40,}$/);
    expect((await server.request("/api/me")).status).toBe(401);

    const ada = await setPasswordAndSignIn(server, "ada@example.com", link);
    const me = await server.request("/api/me", { headers: ada });
    expect(await me.json()).toEqual({ email: "ada@example.com", library: true });
    const reused = await server.request("/api/auth/reset-password", json({ token: tokenOf(link), newPassword: "another password" }));
    expect(reused.status).toBe(400);

    expect((await server.request("/api/auth/sign-out", json({}, ada))).status).toBe(200);
    expect((await server.request("/api/me", { headers: ada })).status).toBe(401);
  });

  it("cannot be signed up for: only whoever runs the server adds them", async () => {
    const server = await start();
    const res = await server.request("/api/auth/sign-up/email", json({ email: "eve@example.com", password: "letmein123", name: "Eve" }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await server.database.db.selectFrom("users").select("email").execute()).toEqual([]);
  });

  it("ends every session when the password is reset", async () => {
    const server = await start();
    const settings = { baseUrl: ORIGIN, auth: "accounts" as const, allowedEmails: [], allowedDomains: [] };
    const ada = await setPasswordAndSignIn(server, "ada@example.com", await addPasswordAccount(server.auth!, settings, { email: "ada@example.com" }));
    await setPasswordAndSignIn(server, "ada@example.com", await resetPasswordLink(server.auth!, settings, "ada@example.com"), "a brand new password");
    expect((await server.request("/api/me", { headers: ada })).status).toBe(401);
  });

  it("are removed from the command line, ending their sessions at once", async () => {
    const server = await start();
    const ada = await server.signIn("ada@example.com");
    expect((await server.request("/api/me", { headers: ada })).status).toBe(200);
    const settings = { workspaces: "shared" as const, googleSignIn: true, allowedDomains: ["example.com"] };
    expect(await removeAccount(server.database.db, settings, "Ada@Example.com")).toMatch(/Removed ada@example\.com[^]*still lets them sign in again/);
    expect((await server.request("/api/me", { headers: ada })).status).toBe(401);
    await expect(removeAccount(server.database.db, { workspaces: "shared" }, "ada@example.com")).rejects.toThrow(/no account/);
  });

  it("get a `__Host-` session cookie over HTTPS, which no sibling subdomain can set", async () => {
    const origin = "https://querycast.test";
    const settings = { baseUrl: origin, auth: "accounts" as const, allowedEmails: [], allowedDomains: [] };
    const server = await start({ settings: { baseUrl: origin } });
    const link = await addPasswordAccount(server.auth!, settings, { email: "ada@example.com" });
    const post = (path: string, body: unknown) =>
      server.request(path, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });
    expect((await post("/api/auth/reset-password", { token: tokenOf(link), newPassword: "correct horse battery" })).status).toBe(200);
    const signedIn = await post("/api/auth/sign-in/email", { email: "ada@example.com", password: "correct horse battery" });
    const cookie = signedIn.headers.getSetCookie().find((c) => c.includes("session_token="))!;
    expect(cookie).toMatch(/^__Host-querycast\.session_token=/);
    expect(cookie).toMatch(/; Secure/i);
    expect(cookie).toMatch(/; Path=\/(;|$)/);
    expect(cookie).not.toMatch(/Domain=/i);
    expect((await server.request("/api/me", { headers: { cookie: cookie.split(";")[0]! } })).status).toBe(200);
  });

  it("refuses an email the allow-list would keep out", async () => {
    const server = await start({ settings: { allowedDomains: ["example.com"] } });
    await expect(
      addPasswordAccount(server.auth!, { baseUrl: ORIGIN, auth: "accounts", allowedEmails: [], allowedDomains: ["example.com"] }, { email: "eve@elsewhere.example" }),
    ).rejects.toThrow(/allow-list/);
  });

  it("parses `querycast user` arguments, leaving the settings for the server", () => {
    expect(parseUserCommand(["add", "ada@example.com", "--name", "Ada", "--data-dir", "/x"])).toEqual({
      command: { action: "add", email: "ada@example.com", name: "Ada" },
      rest: ["--data-dir", "/x"],
    });
    expect(parseUserCommand(["reset-password", "ada@example.com"])).toEqual({ command: { action: "reset-password", email: "ada@example.com" }, rest: [] });
    expect(parseUserCommand(["remove", "ada@example.com"])).toEqual({ command: { action: "remove", email: "ada@example.com" }, rest: [] });
    expect(parseUserCommand(["delete", "ada@example.com"])).toHaveProperty("error");
  });
});

describe("rate limits", () => {
  const failedSignIn = (server: TestServer, address: string) =>
    server.requestFrom(address, "/api/auth/sign-in/email", json({ email: "ada@example.com", password: "wrong password" }));

  it("allow five failed sign-ins a minute per client, across servers sharing a database, without locking out anyone else", async () => {
    const database = await openTestDatabase();
    const first = await start({ database });
    const second = await startTestServer({ database, settings: { auth: "accounts" } });
    const statuses = [];
    for (const server of [first, second, first, second, first, second]) statuses.push((await failedSignIn(server, "203.0.113.7")).status);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    expect((await failedSignIn(second, "203.0.113.8")).status).toBe(401);
  });

  it("key on the proxy-appended X-Forwarded-For entry, never on one the client sent", async () => {
    const server = await start();
    for (let i = 0; i < 5; i++) {
      await server.requestFrom("10.0.0.1", "/api/auth/sign-in/email", {
        ...json({ email: "ada@example.com", password: "wrong" }, { "x-forwarded-for": `198.51.100.${i}, 203.0.113.7`, "x-querycast-client-ip": `192.0.2.${i}` }),
      });
    }
    const blocked = await server.requestFrom("10.0.0.1", "/api/auth/sign-in/email", json({ email: "ada@example.com", password: "wrong" }, { "x-forwarded-for": "203.0.113.7" }));
    expect(blocked.status).toBe(429);
  });

  it("key on the configured header alone, when the proxy names the client in another one", async () => {
    const server = await start({ settings: { clientIpHeader: "X-Real-IP" } });
    const attempt = (client: string, proxy: string) =>
      server.requestFrom("10.0.0.1", "/api/auth/sign-in/email", json({ email: "ada@example.com", password: "wrong" }, { "x-real-ip": client, "x-forwarded-for": proxy }));
    for (let i = 0; i < 5; i++) await attempt("203.0.113.7", `198.51.100.${i}`);
    expect((await attempt("203.0.113.7", "198.51.100.9")).status).toBe(429);
    expect((await attempt("203.0.113.8", "198.51.100.9")).status).toBe(401);
  });

  it("refuse a body larger than any real request before it is read, signed in or not", async () => {
    const server = await start();
    expect((await server.request("/api/auth/sign-in/email", json({ email: "ada@example.com", password: "x".repeat(100_000) }))).status).toBe(413);
    const ada = await server.signIn("ada@example.com");
    const huge = await server.request("/api/reports", { method: "POST", headers: { ...ada, origin: ORIGIN }, body: "x".repeat(11 * 1024 * 1024) });
    expect(huge.status).toBe(413);
  });
});

describe("who gets in", () => {
  it("everyone with an account, when there is no allow-list", async () => {
    const server = await start();
    expect((await server.request("/api/me", { headers: await server.signIn("anyone@anywhere.example") })).status).toBe(200);
  });

  it("only allowed emails, on every API route, when there is an allow-list", async () => {
    const server = await start({ settings: { allowedEmails: ["ada@example.com"], allowedDomains: ["example.org"] } });
    expect((await server.request("/api/me", { headers: await server.signIn("ada@example.com") })).status).toBe(200);
    expect((await server.request("/api/me", { headers: await server.signIn("grace@example.org") })).status).toBe(200);
    const eve = await server.signIn("eve@sub.example.org");
    for (const path of ["/api/me", "/api/reports"]) {
      const res = await server.request(path, { headers: eve });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: NOT_ALLOWED, email: "eve@sub.example.org" });
    }
  });

  it("never an unverified email, even a listed one", async () => {
    const server = await start({ settings: { allowedEmails: ["ada@example.com"] } });
    expect((await server.request("/api/me", { headers: await server.signIn("ada@example.com", { verified: false }) })).status).toBe(403);
  });

  it("loses the shared library when taken off the allow-list", async () => {
    const database = await openTestDatabase();
    const before = await startTestServer({ database, settings: { auth: "accounts", allowedEmails: ["ada@example.com", "grace@example.com"] } });
    const grace = await before.signIn("grace@example.com");
    expect((await before.request("/api/reports", { headers: grace })).status).toBe(200);
    const after = await start({ database, settings: { allowedEmails: ["ada@example.com"] } });
    expect((await after.request("/api/reports", { headers: grace })).status).toBe(403);
    expect(await database.db.selectFrom("memberships").select("user_id").execute()).toEqual([]);
  });

  it("prefers a share-link token over the session, so a view link never acts with the owner's access", async () => {
    const server = await start();
    const ada = await server.signIn("ada@example.com");
    const created = await server.request("/api/reports", { method: "POST", headers: ada, body: serializeReport(createEmptyReport("Ada's")) });
    const reportId = ((await created.json()) as { id: string }).id;
    const link = await server.request(`/api/reports/${reportId}/links`, json({ label: "Clients" }, ada));
    const { token } = (await link.json()) as { token: string };
    const viewing = { ...ada, [SHARE_TOKEN_HEADER]: token };
    expect((await server.request("/api/reports", { headers: viewing })).status).toBe(403);
    expect((await server.request("/api/reports", { headers: { ...ada, [SHARE_TOKEN_HEADER]: "not-a-token" } })).status).toBe(401);
  });
});

describe("cross-site requests", () => {
  it("are refused when they would change something with the session cookie", async () => {
    const server = await start();
    const ada = await server.signIn("ada@example.com");
    const post = (origin: string) =>
      server.request("/api/reports", { method: "POST", headers: { ...ada, origin, "content-type": "text/plain" }, body: serializeReport(createEmptyReport("Forged")) });
    expect((await post("https://sibling.example.com")).status).toBe(403);
    expect((await post(ORIGIN)).status).toBe(201);
    expect((await server.request("/api/reports", { headers: { ...ada, origin: "https://sibling.example.com" } })).status).toBe(200);
  });

  it("are refused without sign-in too, as is any page whose own domain now points at this machine", async () => {
    const server = await start({ settings: { auth: "none", baseUrl: "http://studio.lan:8080" } });
    const post = (headers: Record<string, string>) =>
      server.request("/api/reports", { method: "POST", headers: { "content-type": "text/plain", ...headers }, body: serializeReport(createEmptyReport("Forged")) });
    expect((await post({ host: "127.0.0.1:8080", origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ host: "127.0.0.1:8080", origin: "http://127.0.0.1:8080" })).status).toBe(201);
    for (const host of ["attacker.example:8080", "127.0.0.1.nip.io:8080"]) {
      expect((await server.request("/api/reports", { headers: { host } })).status).toBe(403);
    }
    for (const host of ["localhost:8080", "127.0.0.1:8080", "[::1]:8080", "192.168.1.20:8080", "studio.lan:8080"]) {
      expect((await server.request("/api/reports", { headers: { host } })).status).toBe(200);
    }
  });
});

describe("startup", () => {
  it("refuses a sign-in provider with no allow-list", async () => {
    await expect(start({ settings: { oidcIssuer: "https://id.example.com", oidcClientId: "querycast" } })).rejects.toThrow(/allow-list/);
  });
});

describe("/api/config", () => {
  it("lists the sign-in methods and nothing secret", async () => {
    const server = await start({
      settings: { googleSignIn: true, googleClientId: "google-id", googleClientSecret: "google-secret", allowedDomains: ["*"], workspaces: "personal" },
    });
    const body = (await (await server.request("/api/config")).json()) as Record<string, unknown>;
    expect(body.signIn).toEqual({ password: true, google: true, microsoft: false, oidc: false, workspaces: "personal" });
    expect(JSON.stringify(body)).not.toContain("google-secret");
  });
});

describe("pages", () => {
  it("serve the app without a session: the app shows sign-in itself", async () => {
    const dir = mkdtempSync(join(tmpdir(), "querycast-auth-assets-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>QueryCast</title>");
    const server = await start({ assets: folderAssets(dir) });
    expect((await server.request("/r/some-report")).status).toBe(200);
    expect((await server.request("/api/reports")).status).toBe(401);
  });
});

describe("OpenID Connect sign-in", () => {
  async function withIssuer(settings: TestServerOptions["settings"] = {}) {
    const port = 40_000 + Math.floor(Math.random() * 20_000);
    const issuer = await createFakeIssuer({ url: `http://127.0.0.1:${port}` });
    await issuer.listen(port);
    issuers.push(issuer);
    const server = await start({ settings: { oidcIssuer: issuer.url, oidcClientId: issuer.clientId, allowedDomains: ["*"], ...settings } });
    return { issuer, server };
  }

  /** Follows the browser's round trip: QueryCast → provider (signs in as `email`) → QueryCast's callback. */
  async function signInThroughIssuer(server: TestServer, email: string, verified = true, callbackURL = "/") {
    const started = await server.request("/api/auth/sign-in/social", json({ provider: "oidc", callbackURL }));
    expect(started.status).toBe(200);
    const { url } = (await started.json()) as { url: string };
    const state = sessionCookie(started);
    const authorize = new URL(url);
    const consent = await fetch(`${authorize.origin}/authorize`, {
      method: "POST",
      body: new URLSearchParams({ ...Object.fromEntries(authorize.searchParams), email, ...(verified ? { email_verified: "true" } : {}) }),
      redirect: "manual",
    });
    const back = new URL(consent.headers.get("location")!);
    const callback = await server.request(`${back.pathname}${back.search}`, { headers: { cookie: state } });
    return { status: callback.status, location: callback.headers.get("location"), cookie: sessionCookie(callback) };
  }

  it("signs in on the server with the code flow and PKCE, back to the page that asked, keeping no provider tokens", async () => {
    const { server } = await withIssuer();
    const done = await signInThroughIssuer(server, "ada@example.com", true, "/s/edit-token-123");
    expect(done).toMatchObject({ status: 302, location: "/s/edit-token-123" });
    expect(await (await server.request("/api/me", { headers: { cookie: done.cookie } })).json()).toEqual({ email: "ada@example.com", library: true });
    const accounts = await server.database.db
      .selectFrom("auth_accounts" as never)
      .select(["provider_id", "access_token", "refresh_token", "id_token"] as never[])
      .execute();
    expect(accounts).toEqual([{ provider_id: "oidc", access_token: null, refresh_token: null, id_token: null }]);
  });

  it("makes no account for an email the provider hasn't verified", async () => {
    const { server } = await withIssuer();
    const done = await signInThroughIssuer(server, "ada@example.com", false);
    expect(done.location).toMatch(/^\/\?error=/);
    expect(await server.database.db.selectFrom("users").select("email").execute()).toEqual([]);
  });

  it("never joins a sign-in to a password account with the same email", async () => {
    const { server } = await withIssuer();
    await addPasswordAccount(server.auth!, { baseUrl: ORIGIN, auth: "accounts", allowedEmails: [], allowedDomains: [] }, { email: "ada@example.com" });
    const done = await signInThroughIssuer(server, "ada@example.com");
    expect(done.location).toBe("/?error=account_not_linked");
    expect(done.cookie).not.toContain("session_token=");
  });
});
