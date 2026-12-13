import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createFakeIssuer, type FakeIssuer } from "../../server/test/fakeIssuer";
import { createEmptyReport } from "../../src/document/factory";
import { serializeReport } from "../../src/document/serialize";
import { expectInDataPanel, openDataPanel } from "../sampleCsv";
import { oidcSession, signInWithIssuer, startAccountsServer, type AccountsServer } from "./accounts";
import { freePort } from "./spawnServer";

test.describe.configure({ mode: "serial" });

const csv = { name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from("region,revenue\nAPAC,100\nEMEA,250\n") };

let issuer: FakeIssuer;
let server: AccountsServer;
let appUrl: string;
const sessions = new Map<string, APIRequestContext>();

test.beforeAll(async () => {
  const issuerPort = await freePort();
  issuer = await createFakeIssuer({ url: `http://127.0.0.1:${issuerPort}`, clientId: "querycast-hosted-e2e" });
  await issuer.listen(issuerPort);
  server = await startAccountsServer("hosted", [
    ...["--oidc-issuer", issuer.url, "--oidc-client-id", issuer.clientId, "--password-sign-in", "false"],
    ...["--workspaces", "personal", "--allowed-domains", "*"],
  ]);
  appUrl = server.url;
});

test.afterAll(async () => {
  for (const api of sessions.values()) await api.dispose();
  await server?.stop();
  await issuer?.close();
});

async function signIn(page: Page, email: string, heading = "Sign in") {
  await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
  await signInWithIssuer(page, email);
}

async function apiAs(email: string) {
  let api = sessions.get(email);
  if (!api) sessions.set(email, (api = await oidcSession(appUrl, email)));
  return api;
}

async function createReportAs(email: string, name: string) {
  const res = await (await apiAs(email)).post("/api/reports", { headers: { "content-type": "application/json" }, data: serializeReport(createEmptyReport(name)) });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function newPage(browser: Browser) {
  const ctx = await browser.newContext({ baseURL: appUrl });
  return { ctx, page: await ctx.newPage() };
}

const reportIdOf = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.slice(3));

async function readReport(email: string, id: string) {
  const res = await (await apiAs(email)).get(`/api/reports/${encodeURIComponent(id)}`);
  return (await res.json()) as { name: string; report: { dataSources: { name: string; snapshot?: unknown }[] } };
}

test("each person who signs in has a library of their own", async ({ page }) => {
  await createReportAs("ada@example.com", "Ada's report");
  const graceReport = await createReportAs("grace@example.org", "Grace's report");

  await page.goto(`${appUrl}/`);
  await signIn(page, "ada@example.com");
  await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible();
  await expect(page.getByText("Ada's report")).toBeVisible();
  await expect(page.getByText("Grace's report")).toHaveCount(0);

  await page.goto(`${appUrl}/r/${encodeURIComponent(graceReport)}`);
  await expect(page.getByText(/not found|doesn't exist|isn't available/i).first()).toBeVisible();
});

test("the account menu signs out and keeps Delete account in the library header only", async ({ page }) => {
  const reportId = await createReportAs("ada@example.com", "Account check");
  await page.goto(`${appUrl}/r/${encodeURIComponent(reportId)}`);
  await signIn(page, "ada@example.com");
  await expect(page.getByLabel("Report name")).toHaveValue("Account check");
  await page.getByRole("button", { name: "Account: ada@example.com" }).click();
  const editorMenu = page.getByRole("menu", { name: "Account" });
  await expect(editorMenu.getByText("ada@example.com")).toBeVisible();
  await expect(editorMenu.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  await expect(editorMenu.getByRole("menuitem", { name: "Delete account…" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.goto(`${appUrl}/`);
  await page.getByRole("button", { name: "Account: ada@example.com" }).click();
  const libraryMenu = page.getByRole("menu", { name: "Account" });
  await expect(libraryMenu.getByText("ada@example.com")).toBeVisible();
  await expect(libraryMenu.getByRole("menuitem", { name: "Delete account…" })).toBeVisible();
  await libraryMenu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});

test("deleting an account asks first, removes its reports, and says so", async ({ page }) => {
  await createReportAs("linus@example.com", "Linus's report");
  await page.goto(`${appUrl}/`);
  await signIn(page, "linus@example.com");
  await expect(page.getByText("Linus's report")).toBeVisible();

  await page.getByRole("button", { name: "Account: linus@example.com" }).click();
  await page.getByRole("menuitem", { name: "Delete account…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete account" });
  await expect(dialog).toContainText("This cannot be undone");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Linus's report")).toBeVisible();

  await page.getByRole("button", { name: "Account: linus@example.com" }).click();
  await page.getByRole("menuitem", { name: "Delete account…" }).click();
  await page.getByRole("dialog", { name: "Delete account" }).getByRole("button", { name: "Delete account" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByText("Your account was deleted")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByText("Your account was deleted")).toHaveCount(0);

  await signIn(page, "linus@example.com");
  await expect(page.getByRole("heading", { name: "Create your first report" })).toBeVisible();
  await expect(page.getByText("Linus's report")).toHaveCount(0);
});

test("user B joins through an edit link, later opens the report from Shared with me, and saves a copy", async ({ browser }) => {
  const ada = await newPage(browser);
  const bea = await newPage(browser);
  try {
    await ada.page.goto("/");
    await signIn(ada.page, "owner@example.com");
    await ada.page.getByRole("button", { name: "New report" }).click();
    await expect(ada.page).toHaveURL(/\/r\//);
    const reportId = reportIdOf(ada.page);
    await ada.page.getByLabel("Report name").fill("Client plan");
    await ada.page.getByLabel("Report name").blur();
    await ada.page.getByLabel("Choose CSV files").setInputFiles(csv);
    await expect(ada.page.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    await ada.page.getByRole("button", { name: "Close", exact: true }).click();
    await expect
      .poll(async () => {
        const stored = await readReport("owner@example.com", reportId);
        return `${stored.name}:${Boolean(stored.report.dataSources[0]?.snapshot)}`;
      })
      .toBe("Client plan:true");

    await ada.page.getByRole("button", { name: "Share" }).click();
    const dialog = ada.page.getByRole("dialog", { name: /Share Client plan/ });
    await dialog.getByRole("radio", { name: "Edit" }).click();
    await dialog.getByLabel("Label").fill("Client edits");
    await dialog.getByRole("button", { name: "Create edit link" }).click();
    const editUrl = await dialog.getByLabel("Share URL for Client edits").inputValue();

    await bea.page.goto(editUrl);
    await signIn(bea.page, "bea@client.example", "Sign in to edit");
    await expect(bea.page).toHaveURL(`${appUrl}/r/${encodeURIComponent(reportId)}`);
    await expect(bea.page.getByTestId("report-name")).toHaveText("Client plan");

    await bea.page.goto("/");
    const shared = bea.page.getByRole("list", { name: "Shared with me" });
    await expect(bea.page.getByRole("heading", { name: "Shared with me" })).toBeVisible();
    await expect(shared.getByRole("link", { name: /Client plan/ })).toBeVisible();
    await expect(shared.getByText("Shared by owner@example.com")).toBeVisible();
    await expect(bea.page.getByRole("heading", { name: "Create your first report" })).toBeVisible();
    await shared.getByRole("button", { name: "Actions for Client plan" }).click();
    const menu = bea.page.getByRole("menu", { name: "Actions for Client plan" });
    await expect(menu.getByRole("menuitem")).toHaveText(["Save a copy"]);
    await bea.page.keyboard.press("Escape");

    await shared.getByRole("link", { name: /Client plan/ }).click();
    await expect(bea.page).toHaveURL(`${appUrl}/r/${encodeURIComponent(reportId)}`);
    await expectInDataPanel(bea.page, "2 rows");
    await bea.page.getByRole("button", { name: "Save a copy" }).click();
    const saved = bea.page.getByRole("status").filter({ hasText: "Saved a copy to your library as “Copy of Client plan”" });
    await expect(saved).toBeVisible();
    await saved.getByRole("link", { name: "Open copy" }).click();
    await expect(bea.page).toHaveURL(/\/r\//);
    const copyId = reportIdOf(bea.page);
    expect(copyId).not.toBe(reportId);
    await expect(bea.page.getByLabel("Report name")).toHaveValue("Copy of Client plan");
    await expectInDataPanel(bea.page, "2 rows");

    const fresh = await newPage(browser);
    try {
      await fresh.page.goto(`/r/${encodeURIComponent(copyId)}`);
      await signIn(fresh.page, "bea@client.example");
      await expect((await openDataPanel(fresh.page)).getByRole("button", { name: "sales", exact: true })).toBeVisible();
      await expectInDataPanel(fresh.page, "2 rows");
      await expect(fresh.page.getByRole("button", { name: /Re-attach/ })).toHaveCount(0);
      await expect(fresh.page.getByText("needs its data file")).toHaveCount(0);
    } finally {
      await fresh.ctx.close();
    }

    await bea.page.goto("/");
    await expect(bea.page.getByRole("heading", { name: "Reports", exact: true })).toBeVisible();
    await expect(bea.page.getByRole("link", { name: /Copy of Client plan/ })).toHaveCount(1);
    await shared.getByRole("button", { name: "Actions for Client plan" }).click();
    await bea.page.getByRole("menuitem", { name: "Save a copy" }).click();
    await expect(bea.page.getByRole("status")).toContainText("Saved a copy as “Copy of Client plan”");
    await expect(bea.page.getByRole("link", { name: /Copy of Client plan/ })).toHaveCount(2);

    await dialog.getByRole("button", { name: "Done" }).click();
    await ada.page.getByRole("button", { name: "Share" }).click();
    await ada.page.getByRole("dialog", { name: /Share/ }).getByRole("button", { name: "Remove bea@client.example" }).click();
    await expect(ada.page.getByRole("dialog", { name: /Share/ }).getByRole("status")).toContainText("Removed bea@client.example");
    await bea.page.reload();
    await expect(bea.page.getByRole("link", { name: /Copy of Client plan/ })).toHaveCount(2);
    await expect(bea.page.getByRole("heading", { name: "Shared with me" })).toHaveCount(0);
  } finally {
    await ada.ctx.close();
    await bea.ctx.close();
  }
});
