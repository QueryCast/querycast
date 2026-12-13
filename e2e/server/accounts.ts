// Servers with `--auth accounts` for the e2e specs, and ways to sign in to them.
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, request, type APIRequestContext, type Page } from "@playwright/test";
import { freePort, waitForHealth } from "./spawnServer";

export type AccountsServer = {
  url: string;
  /** Runs `querycast user add` and returns the set-password link it prints. */
  addUser(email: string): Promise<string>;
  stop(): Promise<void>;
};

export async function startAccountsServer(name: string, args: string[] = []): Promise<AccountsServer> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), `querycast-e2e-${name}-`));
  const settings = ["--host", "127.0.0.1", "--port", String(port), "--data-dir", dataDir, "--auth", "accounts", "--base-url", url, ...args];
  let output = "";
  const proc = spawn("bun", ["server/main.ts", ...settings], { stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout?.on("data", (chunk) => (output += chunk));
  proc.stderr?.on("data", (chunk) => (output += chunk));
  await waitForHealth(`${url}/healthz`, proc, () => output);
  return {
    url,
    async addUser(email) {
      const { stdout } = await promisify(execFile)("bun", ["server/main.ts", "user", "add", email, ...settings]);
      const link = /\S+\/set-password#\S+/.exec(stdout)?.[0];
      if (!link) throw new Error(`user add printed no link:\n${stdout}`);
      return link;
    },
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise((resolve) => proc.once("exit", resolve));
      }
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/**
 * Each browser or API context signs in as its own client address, as separate people would, so one spec's sign-ins
 * never use up another's rate limit. The server reads it from `X-Forwarded-For` because it has a base URL.
 */
const clientAddress = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 256)).join(".")}`;

const apiContext = (url: string) =>
  request.newContext({ baseURL: url, extraHTTPHeaders: { origin: url, "x-requested-with": "QueryCast", "x-forwarded-for": clientAddress() } });

/** Signs `email` in through the provider's round trip, as the browser would, and keeps the session cookie. */
export async function oidcSession(url: string, email: string): Promise<APIRequestContext> {
  const api = await apiContext(url);
  const started = await api.post("/api/auth/sign-in/social", { data: { provider: "oidc", callbackURL: "/" } });
  expect(started.status(), await started.text()).toBe(200);
  const authorize = new URL(((await started.json()) as { url: string }).url);
  const back = await api.post(`${authorize.origin}/authorize`, {
    form: { ...Object.fromEntries(authorize.searchParams), email, email_verified: "true" },
  });
  expect(new URL(back.url()).searchParams.get("error")).toBeNull();
  expect((await api.get("/api/me")).status()).toBe(200);
  return api;
}

export async function passwordSession(url: string, email: string, password: string): Promise<APIRequestContext> {
  const api = await apiContext(url);
  const res = await api.post("/api/auth/sign-in/email", { data: { email, password } });
  expect(res.status(), await res.text()).toBe(200);
  return api;
}

/** Sets the password through the link from `user add`, without the page. */
export async function setPasswordFromLink(url: string, link: string, password: string) {
  const api = await apiContext(url);
  const res = await api.post("/api/auth/reset-password", { data: { token: new URL(link).hash.slice(1), newPassword: password } });
  expect(res.status(), await res.text()).toBe(200);
  await api.dispose();
}

/** On the sign-in page: through single sign-on at the fake issuer. */
export async function signInWithIssuer(page: Page, email: string, { verified = true } = {}) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": clientAddress() });
  await page.getByRole("button", { name: "Continue with single sign-on" }).click();
  await expect(page.getByRole("heading", { name: "Fake issuer sign-in" })).toBeVisible();
  await page.getByLabel("Email", { exact: true }).fill(email);
  if (!verified) await page.getByLabel("Email is verified").uncheck();
  await page.getByRole("button", { name: "Continue" }).click();
}

export async function signInWithPassword(page: Page, email: string, password: string) {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": clientAddress() });
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}
