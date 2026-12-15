import { expect, test, type Page } from "@playwright/test";
import { expectInDataPanel } from "./sampleCsv";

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
