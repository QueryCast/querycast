import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { expectInDataPanel, openDataPanel } from "./sampleCsv";

const sales = { name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from("region,revenue\nAPAC,10\nEMEA,20\nAmericas,30\n") };

test("a bundle exported from one browser opens with its data in another", async ({ browser, page }, info) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  await page.getByLabel("Choose CSV files").setInputFiles(sales);
  await expect(page.getByRole("button", { name: "Close", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Close", exact: true }).click();

  const [bundle] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click().then(() => page.getByRole("menuitem", { name: /Report with data/ }).click())]);
  const bundlePath = info.outputPath("app-bundle.querycast.zip");
  await bundle.saveAs(bundlePath);
  expect(readFileSync(bundlePath).subarray(0, 2).toString()).toBe("PK");

  const [plain] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click().then(() => page.getByRole("menuitem", { name: /Report file/ }).click())]);
  expect(plain.suggestedFilename()).toMatch(/\.querycast\.json$/);

  const other = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const fresh = await other.newPage();
  await fresh.goto("/");
  await fresh.getByRole("button", { name: "New report" }).click();
  await expect(fresh).toHaveURL(/\/r\//);
  await fresh.getByLabel("Import report file").setInputFiles(bundlePath);
  await expect((await openDataPanel(fresh)).getByRole("button", { name: "sales", exact: true })).toBeVisible({ timeout: 30_000 });
  await expectInDataPanel(fresh, "3 rows");
  await expect(fresh.getByRole("button", { name: /Re-attach/ })).toHaveCount(0);
  await other.close();
});

test("a file that is not a bundle is refused with a message", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  await page.getByLabel("Import report file").setInputFiles({ name: "notes.zip", mimeType: "application/zip", buffer: Buffer.from("not a zip") });
  await expect(page.getByRole("alert").filter({ hasText: /not a valid zip|not a QueryCast/ })).toBeVisible();
});
