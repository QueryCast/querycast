import { expect, test, type APIRequestContext } from "@playwright/test";
import { createFakeIssuer, type FakeIssuer } from "../../server/test/fakeIssuer";
import { createEmptyReport } from "../../src/document/factory";
import { serializeReport } from "../../src/document/serialize";
import { oidcSession, signInWithIssuer, signInWithPassword, startAccountsServer, type AccountsServer } from "./accounts";
import { freePort } from "./spawnServer";

test.describe.configure({ mode: "serial" });

let issuer: FakeIssuer;
let server: AccountsServer;
let appUrl: string;
let ada: APIRequestContext;

test.beforeAll(async () => {
  const issuerPort = await freePort();
  issuer = await createFakeIssuer({ url: `http://127.0.0.1:${issuerPort}`, clientId: "querycast-e2e" });
  await issuer.listen(issuerPort);
  server = await startAccountsServer("sign-in", [
    ...["--oidc-issuer", issuer.url, "--oidc-client-id", issuer.clientId],
    ...["--allowed-emails", "ada@example.com", "--allowed-domains", "team.example"],
  ]);
  appUrl = server.url;
  ada = await oidcSession(appUrl, "ada@example.com");
});

test.afterAll(async () => {
  await ada?.dispose();
  await server?.stop();
  await issuer?.close();
});

async function createReport(name: string) {
  const created = await ada.post("/api/reports", { headers: { "content-type": "application/json" }, data: serializeReport(createEmptyReport(name)) });
  expect(created.status()).toBe(201);
  return ((await created.json()) as { id: string }).id;
}

test("an added account sets its password from the link, signs in with it, and is refused a wrong one", async ({ page }) => {
  const link = await server.addUser("lin@team.example");
  await page.goto(link);
  await expect(page.getByRole("heading", { name: "Set your password" })).toBeVisible();
  await expect(page).toHaveURL(`${appUrl}/set-password`);
  await page.getByLabel("New password").fill("correct horse battery");
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page.getByRole("heading", { name: "Password set" })).toBeVisible();
  await page.getByRole("button", { name: "Continue to sign in" }).click();

  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await signInWithPassword(page, "lin@team.example", "wrong password");
  await expect(page.getByRole("alert").filter({ hasText: "That email and password don't match an account here." })).toBeVisible();
  await signInWithPassword(page, "lin@team.example", "correct horse battery");
  await expect(page.getByRole("heading", { name: "Create your first report" })).toBeVisible();

  await page.goto(link);
  await page.getByLabel("New password").fill("another password");
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "This link has been used or has expired." })).toBeVisible();
});

test("an allowed email signs in, comes back to the page that asked, uses the library and signs out", async ({ page }) => {
  const id = await createReport("Quarterly");
  await page.goto(`${appUrl}/r/${encodeURIComponent(id)}?region=North`);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await signInWithIssuer(page, "ada@example.com");
  await expect(page).toHaveURL(`${appUrl}/r/${encodeURIComponent(id)}?region=North`);
  await expect(page.getByLabel("Report name")).toHaveValue("Quarterly");

  await page.goto(`${appUrl}/`);
  await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible();
  await expect(page.getByText("Quarterly")).toBeVisible();

  await page.getByRole("button", { name: "Account: ada@example.com" }).click();
  const menu = page.getByRole("menu", { name: "Account" });
  await expect(menu.getByText("ada@example.com")).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Delete account…" })).toHaveCount(0);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page).toHaveURL(`${appUrl}/`);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});

test("an unlisted email is told its account isn't allowed, and can switch accounts", async ({ page }) => {
  await page.goto(`${appUrl}/`);
  await signInWithIssuer(page, "mallory@elsewhere.example");
  await expect(page.getByText("Your account isn't allowed on this server")).toBeVisible();
  await expect(page.getByText("mallory@elsewhere.example")).toBeVisible();
  await page.getByRole("button", { name: "Use a different account" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});
