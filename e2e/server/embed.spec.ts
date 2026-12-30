import { createServer, type Server } from "node:http";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { setPasswordFromLink, signInWithPassword, startAccountsServer, type AccountsServer } from "./accounts";
import { freePort } from "./spawnServer";

const csv = {
  name: "sales.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("region,revenue\nAPAC,100\nEMEA,250\n"),
};

async function expectFrameBlocked(page: Page) {
  await expect.poll(() => page.frames()[1]?.url()).toBe("chrome-error://chromewebdata/");
}

test.describe("embedding a view link on another site", () => {
  const email = "owner@example.com";
  const password = "embed-e2e-password";
  let server: AccountsServer;
  // Stands in for other websites, serving `sitePages` by index. It is on loopback like the test server,
  // because Chromium never lets a public page frame a loopback one; `localhost` and `127.0.0.1` are two origins on it.
  let otherSites: Server;
  const sitePages: string[] = [];
  let allowedSite = "";
  let otherSite = "";

  test.beforeAll(async () => {
    const port = await freePort();
    otherSites = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(sitePages[Number(req.url?.slice(1))] ?? "");
    });
    await new Promise<void>((resolve) => otherSites.listen(port, "127.0.0.1", resolve));
    allowedSite = `http://localhost:${port}`;
    otherSite = `http://127.0.0.1:${port}`;
    server = await startAccountsServer("embed", ["--embed-origins", allowedSite]);
    await setPasswordFromLink(server.url, await server.addUser(email), password);
  });

  test.afterAll(async () => {
    await server?.stop();
    otherSites?.close();
  });

  async function openOn(visitor: BrowserContext, site: string, html: string): Promise<Page> {
    const page = await visitor.newPage();
    const index = sitePages.push(`<!doctype html><title>Intranet</title>${html}`) - 1;
    await page.goto(`${site}/${index}`);
    return page;
  }

  test("only an allowed site can frame the embed page, only while the link allows it, and the report works inside", async ({ browser }) => {
    const ownerCtx = await browser.newContext({ baseURL: server.url });
    const owner = await ownerCtx.newPage();
    const visitor = await browser.newContext();
    try {
      await owner.goto("/");
      await expect(owner.getByRole("heading", { name: "Sign in" })).toBeVisible();
      await signInWithPassword(owner, email, password);
      await expect(owner.getByRole("heading", { name: "Reports" })).toBeVisible();
      await owner.getByRole("button", { name: "New report" }).click();
      await expect(owner).toHaveURL(/\/r\//);
      const reportId = decodeURIComponent(new URL(owner.url()).pathname.slice(3));
      await owner.getByLabel("Report name").fill("Weekly sales");
      await owner.getByLabel("Report name").blur();
      await owner.getByLabel("Choose CSV files").setInputFiles(csv);
      await owner.getByRole("button", { name: "Close", exact: true }).click();
      await owner.getByRole("button", { name: "Scorecard", exact: true }).click();
      await owner.getByRole("button", { name: "Add", exact: true }).first().click();
      await owner.getByRole("option", { name: /Dropdown/ }).click();
      await expect(owner.getByText("350", { exact: true })).toBeVisible();
      await expect
        .poll(async () => {
          const body = (await (await ownerCtx.request.get(`/api/reports/${encodeURIComponent(reportId)}`)).json()) as {
            report: { dataSources: { snapshot?: unknown }[]; pages: { widgets: unknown[] }[] };
          };
          return Boolean(body.report.dataSources[0]?.snapshot) && body.report.pages[0]!.widgets.length === 2;
        })
        .toBe(true);

      await owner.getByRole("button", { name: "Share" }).click();
      const dialog = owner.getByRole("dialog", { name: /Share Weekly sales/ });
      await dialog.getByLabel("Label").fill("Intranet");
      await dialog.getByRole("button", { name: "Create view link" }).click();
      const row = dialog.locator("li", { hasText: "Intranet" });
      const shareUrl = await row.getByLabel("Share URL for Intranet").inputValue();
      await row.getByRole("button", { name: "Embed" }).click();
      await expect(row.getByText(`This server lets ${allowedSite} embed it.`)).toBeVisible();
      const allow = row.getByRole("switch", { name: "Allow embedding on other websites" });
      await allow.click();
      await expect(dialog.getByRole("status")).toContainText("Embedding turned on");
      const snippet = await row.getByLabel("Embed code for Intranet").inputValue();
      expect(snippet).toContain(`src="${shareUrl.replace("/s/", "/e/")}"`);

      const intranet = await openOn(visitor, allowedSite, snippet);
      const frame = intranet.frameLocator("iframe");
      await expect(frame.getByText("350", { exact: true })).toBeVisible();
      await expect(frame.getByRole("heading", { name: "Weekly sales" })).toHaveCount(0);
      await frame.locator("[data-control=dropdown] button.qc-control-trigger").click();
      await frame.getByRole("option", { name: /EMEA/ }).click();
      await expect(frame.getByText("250", { exact: true })).toBeVisible();
      await expect(frame.getByRole("link", { name: "Open full report" })).toHaveAttribute("href", `${shareUrl}?region=EMEA`);

      await expectFrameBlocked(await openOn(visitor, otherSite, snippet));
      await expectFrameBlocked(await openOn(visitor, allowedSite, `<iframe src="${shareUrl}"></iframe>`));

      await visitor.route("**/api/share", (route) => route.abort("connectionrefused"));
      const outage = (await openOn(visitor, allowedSite, snippet)).frameLocator("iframe");
      await expect(outage.getByRole("button", { name: "Try again" })).toBeVisible();
      await expect(outage.getByRole("button", { name: /^Account/ })).toHaveCount(0);
      await visitor.unroute("**/api/share");

      await allow.click();
      await expect(dialog.getByRole("status")).toContainText("Embedding turned off");
      await intranet.reload();
      await expectFrameBlocked(intranet);
    } finally {
      await visitor.close();
      await ownerCtx.close();
    }
  });
});
