import { expect, test, type Page } from "@playwright/test";

const CSV = [
  "ordered,revenue",
  "2023-06-15,10",
  "2023-08-01,25",
  "2024-02-15,35",
  "2024-03-10,40",
].join("\n");

async function addWidget(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

async function choose(page: Page, label: string, option: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("fiscal year start exposes fiscal presets and FY/FP table labels", async ({ page }) => {
  await page.clock.setSystemTime(new Date("2024-03-10T12:00:00Z"));
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(CSV),
  });
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Fiscal year starts", exact: true })).toBeVisible({ timeout: 20_000 });

  await addWidget(page, /Date range/);
  const trigger = page.locator("[data-control=daterange] button.qc-control-trigger");
  await expect(trigger).toHaveAccessibleName(/range: All time/, { timeout: 20_000 });
  await trigger.click();
  const presets = page.getByRole("listbox", { name: "Presets" });
  await expect(presets.getByRole("option", { name: /This fiscal year/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.locator(".qc-page").click({ position: { x: 5, y: 5 } });
  await choose(page, "Fiscal year starts", "July");
  await expect(page.getByText(/FY2024 = Jul 2023 – Jun 2024/)).toBeVisible();

  await addWidget(page, /Scorecard/);
  const scorecard = page.locator("[data-widget-id]").last();
  await expect(scorecard.getByText("110", { exact: true })).toBeVisible({ timeout: 20_000 });

  await trigger.click();
  await presets.getByRole("option", { name: /This fiscal year/ }).click();
  await expect(trigger).toContainText("This fiscal year");
  await expect(scorecard.getByText("100", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(scorecard.getByText("110", { exact: true })).toBeVisible();

  await addWidget(page, /Table/);
  const table = page.getByRole("table");
  await expect(table).toBeVisible({ timeout: 20_000 });
  await choose(page, "Date granularity", "Fiscal year");
  await expect(table.getByText("FY2023", { exact: true })).toBeVisible();
  await expect(table.getByText("FY2024", { exact: true })).toBeVisible();

  await choose(page, "Date granularity", "Fiscal period");
  await expect(table.getByText("FY2024 P2", { exact: true })).toBeVisible();
  await expect(table.getByText("FY2023 P12", { exact: true })).toBeVisible();
});
