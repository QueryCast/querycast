import { expect, test, type Browser } from "@playwright/test";
import { setPasswordFromLink, signInWithPassword, startAccountsServer, type AccountsServer } from "./accounts";

const csv = {
  name: "sales.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("region,revenue\nAPAC,100\nEMEA,250\n"),
};

test("on AUTH=none, the Share button shows the message and creating links is refused", async ({ page, request }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  const id = decodeURIComponent(new URL(page.url()).pathname.slice(3));

  const shareBtn = page.getByRole("button", { name: "Share" });
  await expect(shareBtn).toBeVisible();
  await shareBtn.click();
  await expect(page.getByText("Turn on sign-in to share.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create view link" })).toHaveCount(0);

  const apiRes = await request.post(`/api/reports/${encodeURIComponent(id)}/links`, {
    data: { label: "Nope" },
  });
  expect(apiRes.status()).toBe(403);
  expect(await apiRes.json()).toEqual({ error: "Turn on sign-in to share: set QUERYCAST_AUTH=accounts." });
});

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

      await expect
        .poll(async () => {
          const res = await ownerCtx.request.get(`${baseUrl}/api/reports/${encodeURIComponent(reportId)}`);
          const body = (await res.json()) as { name: string; report: { dataSources: { snapshot?: unknown }[]; pages: { widgets: unknown[] }[] } };
          return body.name === "Board Q4" && Boolean(body.report.dataSources[0]?.snapshot) && body.report.pages[0]!.widgets.length >= 1;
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
        await anon.goto(firstUrl);
        await expect(anon.getByRole("heading", { name: "Board Q4" })).toBeVisible();
        await expect(anon.getByText("350")).toBeVisible();
        expect(dataRequests, "the server runs the queries, so the browser loads neither the data nor DuckDB").toEqual([]);

        expect(await anonCtx.cookies()).toEqual([]);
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

  test("the owner copies a link after a reload and from another browser, and it opens the report", async ({ browser }) => {
    const { ctx: ownerCtx, page: owner } = await signInOwner(browser);
    const otherBrowser = await signInOwner(browser);
    const anonCtx = await browser.newContext({ baseURL: baseUrl });
    try {
      await owner.getByRole("button", { name: "New report" }).click();
      await expect(owner).toHaveURL(/\/r\//);
      await owner.getByLabel("Report name").fill("Copy Later");
      await owner.getByLabel("Report name").blur();
      const reportId = decodeURIComponent(new URL(owner.url()).pathname.slice(3));
      await expect
        .poll(async () => ((await (await ownerCtx.request.get(`${baseUrl}/api/reports/${encodeURIComponent(reportId)}`)).json()) as { name: string }).name)
        .toBe("Copy Later");

      await owner.getByRole("button", { name: "Share" }).click();
      let dialog = owner.getByRole("dialog", { name: /Share Copy Later/ });
      await dialog.getByLabel("Label").fill("Later");
      await dialog.getByRole("button", { name: "Create view link" }).click();
      const createdUrl = await dialog.getByLabel("Share URL for Later").inputValue();

      await owner.reload();
      await owner.getByRole("button", { name: "Share" }).click();
      dialog = owner.getByRole("dialog", { name: /Share Copy Later/ });
      const row = dialog.locator("li", { hasText: "Later" });
      await expect(row.getByLabel("Share URL for Later")).toHaveValue(createdUrl);
      await expect(row.getByText(/Reset link to get a copyable URL/)).toHaveCount(0);
      await expect(row.getByRole("button", { name: "Copy link with current filters" })).toBeEnabled();
      await row.getByRole("button", { name: "Copy link", exact: true }).click();
      await expect(row.getByRole("button", { name: "Copied" })).toBeVisible();
      await expect(dialog.getByRole("status")).toContainText("Link copied");
      const copied = await owner.evaluate(() => navigator.clipboard.readText());
      expect(copied).toBe(createdUrl);

      await otherBrowser.page.goto(`/r/${encodeURIComponent(reportId)}`);
      await otherBrowser.page.getByRole("button", { name: "Share" }).click();
      const otherRow = otherBrowser.page.getByRole("dialog", { name: /Share Copy Later/ }).locator("li", { hasText: "Later" });
      await otherRow.getByRole("button", { name: "Copy link", exact: true }).click();
      await expect(otherRow.getByRole("button", { name: "Copied" })).toBeVisible();
      expect(await otherBrowser.page.evaluate(() => navigator.clipboard.readText())).toBe(createdUrl);

      const anon = await anonCtx.newPage();
      await anon.goto(copied);
      await expect(anon.getByRole("heading", { name: "Copy Later" })).toBeVisible();
    } finally {
      await anonCtx.close();
      await otherBrowser.ctx.close();
      await ownerCtx.close();
    }
  });

  test("shows expired page for an expired link, inactive page for an unknown link, and refuses the 21st link", async ({ browser }) => {
    const { ctx: ownerCtx, page: owner } = await signInOwner(browser);
    const anonCtx = await browser.newContext({ baseURL: baseUrl });
    const anon = await anonCtx.newPage();
    try {
      await anon.goto("/s/does-not-exist-token");
      await expect(anon.getByRole("heading", { name: "This link is no longer active" })).toBeVisible();

      await owner.getByRole("button", { name: "New report" }).click();
      await expect(owner).toHaveURL(/\/r\//);
      const reportId = decodeURIComponent(new URL(owner.url()).pathname.slice(3));

      const shortExpiry = new Date(Date.now() + 500).toISOString();
      const expRes = await ownerCtx.request.post(`${baseUrl}/api/reports/${encodeURIComponent(reportId)}/links`, {
        data: { label: "Short", role: "view", expiresAt: shortExpiry },
      });
      expect(expRes.status()).toBe(201);
      const { url: expiredUrl, token: expiredToken } = (await expRes.json()) as { url: string; token: string };

      await expect
        .poll(async () => (await anonCtx.request.get(`${baseUrl}/api/share`, { headers: { "x-querycast-share-token": expiredToken } })).status())
        .toBe(410);
      await anon.goto(expiredUrl);
      await expect(anon.getByRole("heading", { name: "This link has expired" })).toBeVisible();

      for (let i = 2; i <= 20; i++) {
        const res = await ownerCtx.request.post(`${baseUrl}/api/reports/${encodeURIComponent(reportId)}/links`, {
          data: { label: `Link ${i}`, role: "view" },
        });
        expect(res.status()).toBe(201);
      }

      await owner.getByRole("button", { name: "Share" }).click();
      const dialog = owner.getByRole("dialog", { name: /Share / });
      await expect(dialog.getByText("20 of 20")).toBeVisible();
      await dialog.getByLabel("Label").fill("Link 21");
      await dialog.getByRole("button", { name: "Create view link" }).click();
      await expect(dialog.getByRole("alert")).toContainText(/20/);

      await owner.goto("/");
      await owner.getByRole("button", { name: `Account: ${email}` }).click();
      await owner.getByRole("menuitem", { name: "Sign out" }).click();
      await expect(owner.getByRole("heading", { name: "Sign in" })).toBeVisible();
    } finally {
      await anonCtx.close();
      await ownerCtx.close();
    }
  });
});
