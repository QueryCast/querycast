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

test("the server's config lists its sign-in methods, and the API needs a session", async ({ request }) => {
  expect(await (await request.get(`${appUrl}/api/config`)).json()).toEqual({
    server: true,
    auth: "accounts",
    maxSnapshotMb: 500,
    signIn: { password: true, google: false, microsoft: false, oidc: true, workspaces: "shared" },
  });
  expect((await request.get(`${appUrl}/api/reports`)).status()).toBe(401);
});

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
  await expect(page.getByRole("alert")).toContainText("That email and password don't match an account here.");
  await signInWithPassword(page, "lin@team.example", "correct horse battery");
  await expect(page.getByRole("heading", { name: "Create your first report" })).toBeVisible();

  await page.goto(link);
  await page.getByLabel("New password").fill("another password");
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page.getByRole("alert")).toContainText("This link has been used or has expired.");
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

test("a signed-in user sees their email and can sign out from the report editor and view mode, not on anonymous view links", async ({ page, browser }) => {
  const id = await createReport("Board Deck");
  const linkRes = await ada.post(`/api/reports/${encodeURIComponent(id)}/links`, { data: { label: "Public view", role: "view" } });
  expect(linkRes.status()).toBe(201);
  const { token: shareToken } = (await linkRes.json()) as { token: string };

  await page.goto(`${appUrl}/r/${encodeURIComponent(id)}`);
  await signInWithIssuer(page, "ada@example.com");
  await expect(page.getByLabel("Report name")).toHaveValue("Board Deck");
  await page.getByRole("button", { name: "Account: ada@example.com" }).click();
  const editMenu = page.getByRole("menu", { name: "Account" });
  await expect(editMenu.getByText("ada@example.com")).toBeVisible();
  await expect(editMenu.getByRole("menuitem", { name: "Delete account…" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("button", { name: "Account: ada@example.com" }).click();
  const viewMenu = page.getByRole("menu", { name: "Account" });
  await expect(viewMenu.getByText("ada@example.com")).toBeVisible();
  await viewMenu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page).toHaveURL(`${appUrl}/`);

  const anonCtx = await browser.newContext();
  const anonPage = await anonCtx.newPage();
  try {
    await anonPage.goto(`${appUrl}/s/${encodeURIComponent(shareToken)}`);
    await expect(anonPage.getByRole("heading", { name: "Board Deck" })).toBeVisible();
    await expect(anonPage.getByRole("button", { name: /^Account/ })).toHaveCount(0);
  } finally {
    await anonCtx.close();
  }
});

test("any verified address at an allowed domain gets in", async ({ page }) => {
  await page.goto(`${appUrl}/`);
  await signInWithIssuer(page, "grace@team.example");
  await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible();
});

test("an unlisted email is told its account isn't allowed, and can switch accounts", async ({ page }) => {
  await page.goto(`${appUrl}/`);
  await signInWithIssuer(page, "mallory@elsewhere.example");
  await expect(page.getByText("Your account isn't allowed on this server")).toBeVisible();
  await expect(page.getByText("mallory@elsewhere.example")).toBeVisible();
  await page.getByRole("button", { name: "Use a different account" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});

test("an unverified email gets no account, even at an allowed domain", async ({ page }) => {
  await page.goto(`${appUrl}/`);
  await signInWithIssuer(page, "newcomer@team.example", { verified: false });
  await expect(page.getByRole("alert")).toContainText("Your provider may not have verified your email address.");
  await expect(page).toHaveURL(`${appUrl}/`);
});

test("a failed sign-in from an edit link says why, on the edit link", async ({ page }) => {
  const reportId = await createReport("Client plan");
  const link = await ada.post(`/api/reports/${reportId}/links`, { data: { label: "Clients", role: "edit" } });
  const { token } = (await link.json()) as { token: string };
  await page.goto(`${appUrl}/s/${token}`);
  await signInWithIssuer(page, "newcomer@team.example", { verified: false });
  await expect(page.getByRole("alert")).toContainText("Your provider may not have verified your email address.");
  await expect(page).toHaveURL(`${appUrl}/s/${token}`);
});
