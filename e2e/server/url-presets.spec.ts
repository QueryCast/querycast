import { expect, test, type Browser, type Page } from "@playwright/test";
import { setPasswordFromLink, signInWithPassword, startAccountsServer, type AccountsServer } from "./accounts";

const csv = {
  name: "sales.csv",
  mimeType: "text/csv",
  buffer: Buffer.from(
    [
      "region,channel,order_date,revenue,active,customer",
      "APAC,Web,2024-01-15,100,true,Acme Asia",
      "APAC,Retail,2024-02-20,200,false,Beta Asia",
      "EMEA,Web,2024-03-10,300,true,Acme Europe",
      "EMEA,Partner,2024-04-05,400,false,Gamma Europe",
      "NA,Retail,2024-05-12,500,true,Delta US",
    ].join("\n") + "\n",
  ),
};

async function addFromMenu(page: Page, optionName: RegExp): Promise<void> {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: optionName }).click();
}

test.describe("URL presets and Copy link with current filters", () => {
  const email = "owner@example.com";
  const password = "presets-e2e-password";
  let server: AccountsServer;
  let baseUrl = "";

  test.beforeAll(async () => {
    server = await startAccountsServer("presets");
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

  test("presets every control type on share links and /r/<id>#view, ignores invalid/unknown/unnamed, and round-trips Copy link with current filters", async ({
    browser,
  }) => {
    const { ctx: ownerCtx, page: owner } = await signInOwner(browser);
    const anonCtx = await browser.newContext({ baseURL: baseUrl, permissions: ["clipboard-read", "clipboard-write"] });
    try {
      await owner.getByRole("button", { name: "New report" }).click();
      await expect(owner).toHaveURL(/\/r\//);
      const reportId = decodeURIComponent(new URL(owner.url()).pathname.slice(3));

      await owner.getByLabel("Report name").fill("Preset Sales");
      await owner.getByLabel("Report name").blur();

      await owner.getByLabel("Choose CSV files").setInputFiles(csv);
      await expect(owner.getByRole("button", { name: "Close", exact: true })).toBeVisible();
      await owner.getByRole("button", { name: "Close", exact: true }).click();

      await owner.getByRole("button", { name: "Scorecard", exact: true }).click();
      await expect(owner.getByText("1,500", { exact: true })).toBeVisible();

      const panel = owner.getByRole("complementary", { name: "Properties" });

      await addFromMenu(owner, /Dropdown/);
      await expect(panel.getByRole("textbox", { name: "URL name" })).toHaveValue("region");
      const regionCard = owner.locator("[data-control=dropdown]").first();
      const regionTrigger = regionCard.locator("button.qc-control-trigger");
      await regionTrigger.click();
      await owner.getByRole("option", { name: /EMEA/ }).click();
      await expect(owner.getByText("700", { exact: true })).toBeVisible();
      await regionCard.getByText("Region", { exact: true }).click();
      await panel.getByRole("button", { name: "Use current value as default" }).click();
      await expect(panel.getByText(/Starts at EMEA/)).toBeVisible();

      await addFromMenu(owner, /Multi-select/);
      await panel.getByRole("combobox", { name: "Control field" }).click();
      await owner.getByRole("option", { name: "Channel" }).click();
      await panel.getByRole("textbox", { name: "URL name" }).fill("channel");
      await panel.getByRole("textbox", { name: "URL name" }).press("Enter");

      await addFromMenu(owner, /Date range/);
      await expect(panel.getByRole("textbox", { name: "URL name" })).toHaveValue("order_date");

      await addFromMenu(owner, /Slider/);
      await expect(panel.getByRole("textbox", { name: "URL name" })).toHaveValue("revenue");

      await addFromMenu(owner, /Input box/);
      await panel.getByRole("combobox", { name: "Control field" }).click();
      await owner.getByRole("option", { name: "Customer" }).click();
      await panel.getByRole("textbox", { name: "URL name" }).fill("customer");
      await panel.getByRole("textbox", { name: "URL name" }).press("Enter");

      await addFromMenu(owner, /Checkbox/);
      await expect(panel.getByRole("textbox", { name: "URL name" })).toHaveValue("active");

      await addFromMenu(owner, /Dropdown/);
      await panel.getByRole("textbox", { name: "URL name" }).fill("");
      await panel.getByRole("textbox", { name: "URL name" }).press("Enter");
      await expect(panel.getByRole("textbox", { name: "URL name" })).toHaveValue("");

      await expect
        .poll(async () => {
          const res = await ownerCtx.request.get(`${baseUrl}/api/reports/${encodeURIComponent(reportId)}`);
          const body = (await res.json()) as {
            name: string;
            report: { dataSources: { snapshot?: unknown }[]; pages: { widgets: unknown[] }[] };
          };
          return (
            body.name === "Preset Sales" &&
            Boolean(body.report.dataSources[0]?.snapshot) &&
            body.report.pages[0]!.widgets.length === 8
          );
        })
        .toBe(true);

      await regionTrigger.click();
      await owner.getByRole("option", { name: /APAC/ }).click();
      const ownerCustomerInput = owner.getByRole("textbox", { name: /customer contains/i });
      await ownerCustomerInput.fill("Beta");
      await ownerCustomerInput.press("Enter");
      await expect(owner.getByText("200", { exact: true })).toBeVisible();

      await owner.getByRole("button", { name: "Share" }).click();
      const dialog = owner.getByRole("dialog", { name: /Share Preset Sales/ });
      await dialog.getByLabel("Label").fill("Clients");
      await dialog.getByRole("button", { name: "Create view link" }).click();

      const row = dialog.locator("li", { hasText: "Clients" });
      await expect(row).toBeVisible();
      const baseShareUrl = await row.getByLabel("Share URL for Clients").inputValue();
      expect(baseShareUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]+$/);

      await row.getByRole("button", { name: "Copy link with current filters" }).click();
      await expect(dialog.getByRole("status")).toContainText("Link copied");
      const shareDialogFilteredUrl = await owner.evaluate(() => navigator.clipboard.readText());
      const parsedShareDialogUrl = new URL(shareDialogFilteredUrl);
      expect(parsedShareDialogUrl.pathname).toBe(new URL(baseShareUrl).pathname);
      expect(parsedShareDialogUrl.searchParams.get("region")).toBe("APAC");
      expect(parsedShareDialogUrl.searchParams.get("customer")).toBe("Beta");

      const anon = await anonCtx.newPage();
      await anon.goto(shareDialogFilteredUrl);
      await expect(anon.getByRole("heading", { name: "Preset Sales" })).toBeVisible();
      await expect(anon.getByText("200", { exact: true })).toBeVisible();
      await expect(anon.locator("[data-control=dropdown] button.qc-control-trigger").first()).toContainText("APAC");
      await expect(anon.getByRole("textbox", { name: /customer contains/i })).toHaveValue("Beta");

      await anon.goto(
        `${baseShareUrl}?region=APAC,NA&channel=Web,Retail&order_date=2024-01-01..2024-05-31&revenue=150..500&customer=US&active=true&unknown_key=ignored`,
      );
      await expect(anon.getByText("500", { exact: true })).toBeVisible();
      await expect(anon.getByRole("textbox", { name: /customer contains/i })).toHaveValue("US");
      await expect(anon.getByRole("checkbox", { name: "active" })).toBeChecked();
      await expect(anon.getByTestId("slider-range")).toContainText("150 – 500");

      await anon.goto(`${baseShareUrl}?region=APAC&revenue=notanumber&active=maybe&unknown=1`);
      await expect(anon.getByText("300", { exact: true })).toBeVisible();
      await expect(anon.locator("[data-control=dropdown] button.qc-control-trigger").first()).toContainText("APAC");
      await expect(anon.locator("[data-control=dropdown] button.qc-control-trigger").nth(1)).toContainText("All");
      await expect(anon.getByRole("checkbox", { name: "active" })).not.toBeChecked();

      await anon.getByRole("checkbox", { name: "active" }).check();
      await expect(anon.getByText("100", { exact: true })).toBeVisible(); // APAC + active=true -> 100
      await expect.poll(() => new URL(anon.url()).search).toBe("?unknown=1&region=APAC&active=true");

      await anon.getByRole("button", { name: "Copy link with current filters" }).click();
      await expect(anon.getByRole("status")).toContainText("Link copied");
      const viewShareFilteredUrl = await anon.evaluate(() => navigator.clipboard.readText());
      const parsedViewShareUrl = new URL(viewShareFilteredUrl);
      expect(parsedViewShareUrl.pathname).toBe(new URL(baseShareUrl).pathname);
      expect(parsedViewShareUrl.searchParams.get("region")).toBe("APAC");
      expect(parsedViewShareUrl.searchParams.get("active")).toBe("true");
      expect(parsedViewShareUrl.searchParams.has("unknown")).toBe(false);

      const anon2 = await anonCtx.newPage();
      await anon2.goto(viewShareFilteredUrl);
      await expect(anon2.getByText("100", { exact: true })).toBeVisible();
      await expect(anon2.locator("[data-control=dropdown] button.qc-control-trigger").first()).toContainText("APAC");
      await expect(anon2.getByRole("checkbox", { name: "active" })).toBeChecked();
      await anon2.close();
      await anon.close();

      const viewPage = await ownerCtx.newPage();
      await viewPage.goto(`/r/${encodeURIComponent(reportId)}?region=NA&active=true#view`);
      await expect(viewPage.getByRole("heading", { name: "Preset Sales" })).toBeVisible();
      await expect(viewPage.getByText("500", { exact: true })).toBeVisible();
      await expect(viewPage.locator("[data-control=dropdown] button.qc-control-trigger").first()).toContainText("NA");
      await expect(viewPage.getByRole("checkbox", { name: "active" })).toBeChecked();

      await viewPage.locator("[data-control=dropdown] button.qc-control-trigger").first().click();
      await viewPage.getByRole("option", { name: /APAC/ }).click();
      await expect(viewPage.getByText("100", { exact: true })).toBeVisible();

      await viewPage.getByRole("button", { name: "Copy link with current filters" }).click();
      await expect(viewPage.getByRole("status")).toContainText("Link copied");
      const reportViewFilteredUrl = await viewPage.evaluate(() => navigator.clipboard.readText());
      const parsedReportViewUrl = new URL(reportViewFilteredUrl);
      expect(parsedReportViewUrl.pathname).toBe(`/r/${encodeURIComponent(reportId)}`);
      expect(parsedReportViewUrl.hash).toBe("#view");
      expect(parsedReportViewUrl.searchParams.get("region")).toBe("APAC");
      expect(parsedReportViewUrl.searchParams.get("active")).toBe("true");

      const viewPage2 = await ownerCtx.newPage();
      await viewPage2.goto(reportViewFilteredUrl);
      await expect(viewPage2.getByText("100", { exact: true })).toBeVisible();
      await expect(viewPage2.locator("[data-control=dropdown] button.qc-control-trigger").first()).toContainText("APAC");
      await expect(viewPage2.getByRole("checkbox", { name: "active" })).toBeChecked();
      await viewPage2.close();
      await viewPage.close();
    } finally {
      await anonCtx.close();
      await ownerCtx.close();
    }
  });

  test("presets after #view and in the editor, and the address bar follows the filters", async ({ browser }) => {
    const { ctx, page: owner } = await signInOwner(browser);
    try {
      await owner.getByRole("button", { name: "New report" }).click();
      await expect(owner).toHaveURL(/\/r\//);
      const reportId = decodeURIComponent(new URL(owner.url()).pathname.slice(3));
      const reportPath = `/r/${encodeURIComponent(reportId)}`;
      await owner.getByLabel("Report name").fill("Region Sales");
      await owner.getByLabel("Report name").blur();
      await owner.getByLabel("Choose CSV files").setInputFiles(csv);
      await owner.getByRole("button", { name: "Close", exact: true }).click();
      await owner.getByRole("button", { name: "Scorecard", exact: true }).click();
      await expect(owner.getByText("1,500", { exact: true })).toBeVisible();

      const panel = owner.getByRole("complementary", { name: "Properties" });
      await addFromMenu(owner, /Dropdown/);
      await expect(panel.getByRole("textbox", { name: "URL name" })).toHaveValue("region");
      await owner.locator("[data-control=dropdown] button.qc-control-trigger").click();
      await owner.getByRole("option", { name: /EMEA/ }).click();
      await expect(owner.getByText("700", { exact: true })).toBeVisible();
      await owner.locator("[data-control=dropdown]").getByText("Region", { exact: true }).click();
      await panel.getByRole("button", { name: "Use current value as default" }).click();
      await expect(panel.getByText(/Starts at EMEA/)).toBeVisible();

      type Saved = { updatedAt: string; report: { dataSources: { snapshot?: unknown }[]; pages: { widgets: { defaultFilter?: unknown }[] }[] } };
      const saved = async () => (await (await ctx.request.get(`${baseUrl}/api/reports/${encodeURIComponent(reportId)}`)).json()) as Saved;
      await expect
        .poll(async () => {
          const body = await saved();
          return Boolean(body.report.dataSources[0]?.snapshot) && body.report.pages[0]!.widgets.some((w) => w.defaultFilter);
        })
        .toBe(true);
      await expect.poll(() => new URL(owner.url()).search).toBe("");
      await expect(owner.locator("[data-save-status=saved]")).toBeVisible();
      const before = await saved();
      await owner.close();

      const trigger = (p: Page) => p.locator("[data-control=dropdown] button.qc-control-trigger");
      const pick = async (p: Page, region: string) => {
        await trigger(p).click();
        await p.getByRole("option", { name: new RegExp(region) }).click();
      };

      const view = await ctx.newPage();
      await view.goto(`${reportPath}#view?region=APAC`);
      await expect(view.getByRole("heading", { name: "Region Sales" })).toBeVisible();
      await expect(view.getByText("300", { exact: true })).toBeVisible();
      await expect(trigger(view)).toContainText("APAC");
      await expect(view).toHaveURL(`${baseUrl}${reportPath}?region=APAC#view`);

      const historyLength = await view.evaluate(() => history.length);
      await pick(view, "NA");
      await expect(view.getByText("500", { exact: true })).toBeVisible();
      await expect(view).toHaveURL(`${baseUrl}${reportPath}?region=NA#view`);
      expect(await view.evaluate(() => history.length)).toBe(historyLength);
      await view.getByRole("button", { name: "Copy link with current filters" }).click();
      await expect(view.getByRole("status")).toContainText("Link copied");
      expect(await view.evaluate(() => navigator.clipboard.readText())).toBe(view.url());

      await pick(view, "EMEA");
      await expect(view.getByText("700", { exact: true })).toBeVisible();
      await expect(view).toHaveURL(`${baseUrl}${reportPath}#view`);

      const loads = await view.evaluate(() => performance.getEntriesByType("navigation").length + performance.timeOrigin);
      await view.goto(`${reportPath}#view?region=APAC`);
      await expect(view.getByText("300", { exact: true })).toBeVisible();
      await expect(trigger(view)).toContainText("APAC");
      await expect(view).toHaveURL(`${baseUrl}${reportPath}?region=APAC#view`);
      expect(await view.evaluate(() => performance.getEntriesByType("navigation").length + performance.timeOrigin)).toBe(loads);

      await view.goto(`${reportPath}?region=NA&utm_source=mail#view?region=APAC`);
      await expect(view.getByText("500", { exact: true })).toBeVisible();
      await expect(view).toHaveURL(`${baseUrl}${reportPath}?utm_source=mail&region=NA#view`);
      await pick(view, "APAC");
      await expect(view).toHaveURL(`${baseUrl}${reportPath}?utm_source=mail&region=APAC#view`);

      await view.goto(`${reportPath}#view?region=North`);
      await expect(trigger(view)).toContainText("North");
      await expect(view.getByRole("region", { name: "Active filters" })).toContainText("Region: North");
      await expect(view.getByText("700", { exact: true })).toHaveCount(0);
      await view.close();

      const editor = await ctx.newPage();
      await editor.clock.install();
      await editor.goto(`${reportPath}?region=APAC`);
      await expect(editor.getByLabel("Report name")).toHaveValue("Region Sales");
      await expect(editor.getByText("300", { exact: true })).toBeVisible();
      await expect(trigger(editor)).toContainText("APAC");
      await expect(editor.getByRole("region", { name: "Active filters" })).toContainText("Region: APAC");
      await expect(editor).toHaveURL(`${baseUrl}${reportPath}?region=APAC`);
      await pick(editor, "NA");
      await expect(editor.getByText("500", { exact: true })).toBeVisible();
      await expect(editor).toHaveURL(`${baseUrl}${reportPath}?region=NA`);
      await editor.getByRole("button", { name: "View", exact: true }).click();
      await expect(editor).toHaveURL(`${baseUrl}${reportPath}?region=NA#view`);
      await editor.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(editor).toHaveURL(`${baseUrl}${reportPath}?region=NA`);
      await pick(editor, "EMEA");
      await expect(editor).toHaveURL(`${baseUrl}${reportPath}`);
      await editor.clock.fastForward(1200);
      await expect(editor.locator("[data-save-status=saved]")).toBeVisible();
      const after = await saved();
      expect(after.updatedAt).toBe(before.updatedAt);
      expect(after.report).toEqual(before.report);

      await editor.goto(reportPath);
      await expect(editor.getByText("700", { exact: true })).toBeVisible();
      await expect(trigger(editor)).toContainText("EMEA");
      await editor.close();
    } finally {
      await ctx.close();
    }
  });
});
