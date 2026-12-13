import { expect, test, type Page } from "@playwright/test";
import { expectInDataPanel, openDataPanel } from "./sampleCsv";

const SHEET_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vQasyncActionTest/pubhtml";

type Handle = {
  doc: { getState(): { report: { dataSources: { id: string; name: string; rowCount?: number }[] } } };
  dataStatus: { getState(): { sources: Record<string, { state: string }> } };
};
const sources = (page: Page) => page.evaluate(() => (window as unknown as { __qc: Handle }).__qc.doc.getState().report.dataSources);
const sourceStatuses = (page: Page) =>
  page.evaluate(() => Object.values((window as unknown as { __qc: Handle }).__qc.dataStatus.getState().sources));

test("double-clicking Load sample runs once and adds a single data source", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  await expect(page.getByRole("heading", { name: "Add your data" })).toBeVisible();

  await page.getByRole("button", { name: "Sample data", exact: true }).click();
  await expect(page.getByRole("button", { name: "Load sample" })).toBeVisible();
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("Load sample"));
    btn?.click();
    btn?.click();
  });

  await expectInDataPanel(page, "50K rows", 60_000);
  await expect
    .poll(async () => {
      const statuses = await sourceStatuses(page);
      return statuses.length > 0 && statuses.every((s) => s.state === "ready");
    })
    .toBe(true);
  await expect.poll(async () => (await sources(page)).length).toBe(1);
  expect(await sourceStatuses(page)).toHaveLength(1);
});

test("Refresh sheet deduplicates repeat clicks, shows in-progress feedback, and confirms completion", async ({ page }) => {
  let fetchCount = 0;
  let releaseRefresh: (() => void) | null = null;
  let csv = "region,revenue\nAPAC,10\nEMEA,20\nAmericas,30\n";

  await page.route(/docs\.google\.com\/spreadsheets\//, async (route) => {
    fetchCount += 1;
    if (fetchCount >= 2 && releaseRefresh === null) {
      await new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
    }
    await route.fulfill({
      status: 200,
      contentType: "text/csv; charset=utf-8",
      headers: { "access-control-allow-origin": "*" },
      body: csv,
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await page.getByLabel("Google Sheet link").fill(SHEET_URL);
  await page.getByRole("button", { name: "Add sheet" }).click();
  await expect(page.getByLabel("Data source name")).toHaveValue("Google Sheet", { timeout: 30_000 });
  await page.getByRole("button", { name: "Close", exact: true }).click();
  expect(fetchCount).toBe(1);

  csv = "region,revenue\nAPAC,10\nEMEA,20\nAmericas,30\nLATAM,40\n";
  const panel = await openDataPanel(page);
  await panel.locator(".group").first().hover();

  await page.evaluate(() => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid=data-panel] button[aria-label="Refresh sheet"]');
    btn?.click();
    btn?.click();
  });

  await expect(panel.getByText("Refreshing…")).toBeVisible();
  await expect(panel.locator('button[aria-label="Refreshing sheet…"]')).toBeDisabled();
  expect(fetchCount).toBe(2);

  releaseRefresh!();
  await expect(panel.getByText(/Refreshed · 4 rows/)).toBeVisible({ timeout: 15_000 });
  await expect(panel.getByText("Refreshing…")).toHaveCount(0);
  expect(fetchCount).toBe(2);
});

test("Refresh fields shows clear completion feedback in the data source editor", async ({ page }) => {
  const csv = {
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("region,revenue\nAPAC,10\nEMEA,20\n"),
  };
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles(csv);
  await expect(page.getByRole("button", { name: "Refresh fields" })).toBeVisible({ timeout: 30_000 });

  await page.getByRole("button", { name: "Refresh fields" }).click();
  await expect(page.getByRole("dialog").getByText("Fields up to date")).toBeVisible({ timeout: 15_000 });
});
