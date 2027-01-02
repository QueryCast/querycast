import { expect, test, type Page } from "@playwright/test";

const csv = {
  name: "sales.csv",
  mimeType: "text/csv",
  buffer: Buffer.from(
    [
      "region,revenue,active",
      "APAC,100,true",
      "APAC,200,false",
      "EMEA,300,true",
      "EMEA,400,false",
      "NA,500,true",
    ].join("\n") + "\n",
  ),
};

async function addFromMenu(page: Page, optionName: RegExp): Promise<void> {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: optionName }).click();
}

test("URL presets work on /r/<id>?...#view, normalize #view?..., follow filter edits, and round-trip Copy link with current filters", async ({
  browser,
  request,
}, info) => {
  const baseURL = info.project.use.baseURL!;
  const ctx = await browser.newContext({ baseURL, permissions: ["clipboard-read", "clipboard-write"] });
  try {
    const owner = await ctx.newPage();
    await owner.goto("/");
    await owner.getByRole("button", { name: "New report" }).click();
    await expect(owner).toHaveURL(/\/r\//);
    const reportId = decodeURIComponent(new URL(owner.url()).pathname.slice(3));
    const reportPath = `/r/${encodeURIComponent(reportId)}`;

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
    await addFromMenu(owner, /Checkbox/);
    await expect(panel.getByRole("textbox", { name: "URL name" })).toHaveValue("active");

    await expect
      .poll(async () => {
        const body = (await (await request.get(`/api/reports/${encodeURIComponent(reportId)}`)).json()) as {
          name: string;
          report: { dataSources: { snapshot?: unknown }[]; pages: { widgets: unknown[] }[] };
        };
        return body.name === "Preset Sales" && Boolean(body.report.dataSources[0]?.snapshot) && body.report.pages[0]!.widgets.length === 3;
      })
      .toBe(true);
    await owner.close();

    // Presets after #view normalize to ?...#view and apply live DuckDB filters without reloading.
    const view = await ctx.newPage();
    await view.goto(`${reportPath}#view?region=APAC&active=true`);
    await expect(view.getByRole("heading", { name: "Preset Sales" })).toBeVisible();
    await expect(view.getByText("100", { exact: true })).toBeVisible();
    await expect(view).toHaveURL(`${baseURL}${reportPath}?region=APAC&active=true#view`);

    // Changing a filter updates the URL in place (without adding history entries) and round-trips via Copy link.
    const historyLength = await view.evaluate(() => history.length);
    await view.locator("[data-control=dropdown] button.qc-control-trigger").click();
    await view.getByRole("option", { name: /NA/ }).click();
    await expect(view.getByText("500", { exact: true })).toBeVisible();
    await expect(view).toHaveURL(`${baseURL}${reportPath}?region=NA&active=true#view`);
    expect(await view.evaluate(() => history.length)).toBe(historyLength);

    await view.getByRole("button", { name: "Copy link with current filters" }).click();
    await expect(view.getByRole("region", { name: "Notifications" })).toContainText("Link copied");
    const copiedUrl = await view.evaluate(() => navigator.clipboard.readText());
    expect(copiedUrl).toBe(view.url());

    const reopened = await ctx.newPage();
    await reopened.goto(copiedUrl);
    await expect(reopened.getByText("500", { exact: true })).toBeVisible();
    await expect(reopened.locator("[data-control=dropdown] button.qc-control-trigger")).toContainText("NA");
    await expect(reopened.getByRole("checkbox", { name: "active" })).toBeChecked();
    await reopened.close();
    await view.close();
  } finally {
    await ctx.close();
  }
});
