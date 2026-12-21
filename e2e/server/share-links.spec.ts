import { expect, test, type Browser } from "@playwright/test";
import { setPasswordFromLink, signInWithPassword, startAccountsServer, type AccountsServer } from "./accounts";

const csv = {
  name: "sales.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("region,revenue\nAPAC,100\nEMEA,250\n"),
};

test.describe("view share links on a server with accounts", () => {
  const email = "owner@example.com";
  const password = "share-e2e-password";
  let server: AccountsServer;
  let baseUrl = "";

  test.beforeAll(async () => {
    server = await startAccountsServer("share");
    baseUrl = server.url;
    await setPasswordFromLink(baseUrl, await server.addUser(email), password);
  });

  test.afterAll(async () => {
    await server?.stop();
  });

  async function signInOwner(browser: Browser) {
    const ctx = await browser.newContext({ baseURL: baseUrl, permissions: ["clipboard-read", "clipboard-write"] });
    const page = await ctx.newPage();
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await signInWithPassword(page, email, password);
    await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible();
    return { ctx, page };
  }

  test("owner creates, copies, resets and revokes a view link; anonymous browser views report data without Export or Edit", async ({
    browser,
  }) => {
    const { ctx: ownerCtx, page: owner } = await signInOwner(browser);
    try {
      await owner.getByRole("button", { name: "New report" }).click();
      await expect(owner).toHaveURL(/\/r\//);
      const reportId = decodeURIComponent(new URL(owner.url()).pathname.slice(3));

      await owner.getByLabel("Report name").fill("Board Q4");
      await owner.getByLabel("Report name").blur();

      await owner.getByLabel("Choose CSV files").setInputFiles(csv);
      await expect(owner.getByRole("button", { name: "Close", exact: true })).toBeVisible();
      await owner.getByRole("button", { name: "Close", exact: true }).click();
      await owner.getByRole("button", { name: "Scorecard", exact: true }).click();
      await expect(owner.getByText("350")).toBeVisible();
      await owner.getByRole("button", { name: "Add", exact: true }).first().click();
      await owner.getByRole("option", { name: /Dropdown/ }).click();

      await expect
        .poll(async () => {
          const res = await ownerCtx.request.get(`${baseUrl}/api/reports/${encodeURIComponent(reportId)}`);
          const body = (await res.json()) as { name: string; report: { dataSources: { snapshot?: unknown }[]; pages: { widgets: unknown[] }[] } };
          return body.name === "Board Q4" && Boolean(body.report.dataSources[0]?.snapshot) && body.report.pages[0]!.widgets.length >= 2;
        })
        .toBe(true);

      await owner.getByRole("button", { name: "Share" }).click();
      const dialog = owner.getByRole("dialog", { name: /Share Board Q4/ });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText("Anyone with a view link can see and download what this report shows, including every row of its tables.")).toBeVisible();

      const future = new Date(Date.now() + 14 * 24 * 3600 * 1000);
      const expiryStr = `${future.getFullYear()}-${String(future.getMonth() + 1).padStart(2, "0")}-${String(future.getDate()).padStart(2, "0")}`;
      await dialog.getByLabel("Label").fill("Investors");
      await dialog.getByLabel("Expires (optional)").fill(expiryStr);
      await dialog.getByRole("button", { name: "Create view link" }).click();

      const row = dialog.locator("li", { hasText: "Investors" });
      await expect(row).toBeVisible();
      await expect(row.getByText("View", { exact: true })).toBeVisible();
      await expect(row.getByText(/Expires /)).toBeVisible();

      const urlInput = row.getByLabel("Share URL for Investors");
      const firstUrl = await urlInput.inputValue();
      expect(firstUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]+$/);

      await row.getByRole("button", { name: "Copy link", exact: true }).click();
      await expect(row.getByRole("button", { name: "Copied" })).toBeVisible();

      const anonCtx = await browser.newContext({ baseURL: baseUrl });
      const anon = await anonCtx.newPage();
      const dataRequests: string[] = [];
      anon.on("request", (request) => void (/\/api\/blobs\/|\/files\/|duckdb/.test(request.url()) && dataRequests.push(request.url())));
      try {
        await anon.goto(`${firstUrl}?region=APAC`);
        await expect(anon.getByRole("heading", { name: "Board Q4" })).toBeVisible();
        await expect(anon.getByText("100")).toBeVisible();
        expect(dataRequests, "the server runs the queries, so the browser loads neither the data nor DuckDB").toEqual([]);

        expect(await anonCtx.cookies()).toEqual([]);
        await expect(anon.getByRole("button", { name: /^Account/ })).toHaveCount(0);
        await expect(anon.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
        await expect(anon.getByRole("button", { name: "Export", exact: true })).toHaveCount(0);
        await expect(anon.getByRole("button", { name: "Export with data", exact: true })).toHaveCount(0);
        await expect(anon.getByRole("button", { name: "Download CSV" })).toHaveCount(0);
        await expect(anon.getByRole("button", { name: "Import", exact: true })).toHaveCount(0);

        await row.getByRole("button", { name: "Reset link" }).click();
        await expect(dialog.getByRole("status")).toContainText("Link reset. The previous URL no longer works.");
        await expect(urlInput).not.toHaveValue(firstUrl);
        const secondUrl = await urlInput.inputValue();
        expect(secondUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]+$/);

        await anon.goto(firstUrl);
        await expect(anon.getByRole("heading", { name: "This link is no longer active" })).toBeVisible();

        await anon.goto(secondUrl);
        await expect(anon.getByRole("heading", { name: "Board Q4" })).toBeVisible();
        await expect(anon.getByText("350")).toBeVisible();

        await row.getByRole("button", { name: "Revoke" }).click();
        await expect(row).toHaveCount(0);

        await anon.goto(secondUrl);
        await expect(anon.getByRole("heading", { name: "This link is no longer active" })).toBeVisible();
      } finally {
        await anonCtx.close();
      }
    } finally {
      await ownerCtx.close();
    }
  });
});
