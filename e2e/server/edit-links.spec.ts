import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createFakeIssuer, type FakeIssuer } from "../../server/test/fakeIssuer";
import { oidcSession, signInWithIssuer, startAccountsServer, type AccountsServer } from "./accounts";
import { freePort } from "./spawnServer";

test.describe.configure({ mode: "serial" });

const csv = { name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from("region,revenue\nAPAC,100\nEMEA,250\n") };

let issuer: FakeIssuer;
let server: AccountsServer;
let appUrl: string;
let ada: APIRequestContext;

test.beforeAll(async () => {
  const issuerPort = await freePort();
  issuer = await createFakeIssuer({ url: `http://127.0.0.1:${issuerPort}`, clientId: "querycast-e2e" });
  await issuer.listen(issuerPort);
  server = await startAccountsServer("edit-links", [
    ...["--oidc-issuer", issuer.url, "--oidc-client-id", issuer.clientId],
    ...["--allowed-emails", "ada@example.com"],
  ]);
  appUrl = server.url;
  ada = await oidcSession(appUrl, "ada@example.com");
});

test.afterAll(async () => {
  await ada?.dispose();
  await server?.stop();
  await issuer?.close();
});

async function signIn(page: Page, email: string, heading = "Sign in") {
  await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
  await signInWithIssuer(page, email);
}

async function newPage(browser: Browser) {
  const ctx = await browser.newContext({ baseURL: appUrl });
  return { ctx, page: await ctx.newPage() };
}

async function readReport(id: string) {
  const res = await ada.get(`/api/reports/${encodeURIComponent(id)}`);
  return (await res.json()) as { name: string; report: { dataSources: { name: string; snapshot?: unknown }[] } };
}

test("user B joins through an edit link, edits, and is locked out when the link is revoked", async ({ browser }) => {
  const ada = await newPage(browser);
  const bea = await newPage(browser);
  try {
    await ada.page.goto("/");
    await signIn(ada.page, "ada@example.com");
    await ada.page.getByRole("button", { name: "New report" }).click();
    await expect(ada.page).toHaveURL(/\/r\//);
    const reportId = decodeURIComponent(new URL(ada.page.url()).pathname.slice(3));
    await ada.page.getByLabel("Report name").fill("Client plan");
    await ada.page.getByLabel("Report name").blur();
    await expect.poll(async () => (await readReport(reportId)).name).toBe("Client plan");

    await ada.page.getByRole("button", { name: "Share" }).click();
    const dialog = ada.page.getByRole("dialog", { name: /Share Client plan/ });
    await dialog.getByRole("radio", { name: "Edit" }).click();
    await expect(dialog.getByText("Opening it asks people to sign in.", { exact: false })).toBeVisible();
    await dialog.getByLabel("Label").fill("Client edits");
    await dialog.getByRole("button", { name: "Create edit link" }).click();
    await expect(dialog.getByRole("status")).toContainText("Edit link created");
    const row = dialog.locator("li[data-share-link-id]", { hasText: "Client edits" });
    await expect(row.getByText("Edit", { exact: true })).toBeVisible();
    await expect(row.getByText("No one has joined through this link yet.")).toBeVisible();
    const editUrl = await row.getByLabel("Share URL for Client edits").inputValue();

    await bea.page.goto(editUrl);
    await expect(bea.page.getByText("Someone shared")).toBeVisible();
    await signIn(bea.page, "bea@client.example", "Sign in to edit");
    await expect(bea.page).toHaveURL(`${appUrl}/r/${encodeURIComponent(reportId)}`);
    await expect(bea.page.getByTestId("report-name")).toHaveText("Client plan");
    await expect(bea.page.getByLabel("Report name")).toHaveCount(0);
    await expect(bea.page.getByRole("button", { name: "Export with data" })).toHaveCount(0);
    const [grantDownload] = await Promise.all([bea.page.waitForEvent("download"), bea.page.getByRole("button", { name: "Export", exact: true }).click().then(() => bea.page.getByRole("menuitem", { name: /Report file/ }).click())]);
    expect(grantDownload.suggestedFilename()).toMatch(/\.json$/);
    await expect(bea.page.getByRole("menuitem", { name: /Report with data/ })).toHaveCount(0);
    await expect(bea.page.getByRole("button", { name: "Share" })).toHaveCount(0);
    await bea.page.getByLabel("Choose CSV files").setInputFiles(csv);
    await expect(bea.page.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    await bea.page.getByRole("button", { name: "Close", exact: true }).click();
    await expect
      .poll(async () => {
        const source = (await readReport(reportId)).report.dataSources[0];
        return source ? `${source.name}:${Boolean(source.snapshot)}` : null;
      })
      .toBe("sales:true");

    await expect(bea.page.getByRole("button", { name: "Save a copy" })).toHaveCount(0);
    await bea.page.goto("/");
    await expect(bea.page.getByRole("heading", { level: 1, name: "Shared with me" })).toBeVisible();
    await expect(bea.page.getByRole("link", { name: /Client plan/ })).toBeVisible();
    await expect(bea.page.getByRole("button", { name: "New report" })).toHaveCount(0);
    await expect(bea.page.getByRole("button", { name: "Actions for Client plan" })).toHaveCount(0);
    await bea.page.getByRole("link", { name: /Client plan/ }).click();
    await expect(bea.page.getByTestId("report-name")).toHaveText("Client plan");

    await dialog.getByRole("button", { name: "Done" }).click();
    await ada.page.getByRole("button", { name: "Share" }).click();
    const reopened = ada.page.getByRole("dialog", { name: /Share Client plan/ });
    const joinedRow = reopened.locator("li[data-share-link-id]", { hasText: "Client edits" });
    await expect(joinedRow.locator('[data-member-email="bea@client.example"]')).toBeVisible();
    await joinedRow.getByRole("button", { name: "Revoke" }).click();
    await expect(reopened.getByRole("status")).toContainText("Link revoked. The people who joined through it can no longer edit.");

    await bea.page.reload();
    await expect(bea.page.getByText("Your account isn't allowed on this server")).toBeVisible();
    await bea.page.goto(editUrl);
    await expect(bea.page.getByRole("heading", { name: "This link is no longer active" })).toBeVisible();
  } finally {
    await ada.ctx.close();
    await bea.ctx.close();
  }
});

test("Remove locks out one person who joined and leaves the others", async ({ browser }) => {
  const ada = await newPage(browser);
  const bea = await newPage(browser);
  const cal = await newPage(browser);
  try {
    await ada.page.goto("/");
    await signIn(ada.page, "ada@example.com");
    await ada.page.getByRole("button", { name: "New report" }).click();
    await expect(ada.page).toHaveURL(/\/r\//);
    const reportId = decodeURIComponent(new URL(ada.page.url()).pathname.slice(3));
    await ada.page.getByRole("button", { name: "Share" }).click();
    const dialog = ada.page.getByRole("dialog", { name: /Share/ });
    await dialog.getByRole("radio", { name: "Edit" }).click();
    await dialog.getByLabel("Label").fill("Agency");
    await dialog.getByRole("button", { name: "Create edit link" }).click();
    const editUrl = await dialog.getByLabel("Share URL for Agency").inputValue();

    for (const [person, email] of [
      [bea, "bea@client.example"],
      [cal, "cal@agency.example"],
    ] as const) {
      await person.page.goto(editUrl);
      await signIn(person.page, email, "Sign in to edit");
      await expect(person.page).toHaveURL(`${appUrl}/r/${encodeURIComponent(reportId)}`);
    }

    await dialog.getByRole("button", { name: "Done" }).click();
    await ada.page.getByRole("button", { name: "Share" }).click();
    const reopened = ada.page.getByRole("dialog", { name: /Share/ });
    await reopened.getByRole("button", { name: "Remove bea@client.example" }).click();
    await expect(reopened.getByRole("status")).toContainText("Removed bea@client.example. They can no longer open this report.");
    await expect(reopened.locator('[data-member-email="bea@client.example"]')).toHaveCount(0);
    await expect(reopened.locator('[data-member-email="cal@agency.example"]')).toBeVisible();

    await bea.page.reload();
    await expect(bea.page.getByText("Your account isn't allowed on this server")).toBeVisible();
    await cal.page.reload();
    await expect(cal.page.getByTestId("report-name")).toBeVisible();
  } finally {
    await ada.ctx.close();
    await bea.ctx.close();
    await cal.ctx.close();
  }
});
