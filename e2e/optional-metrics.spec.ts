import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, type CsvUpload } from "./sampleCsv";

const CSV: CsvUpload = {
  name: "regions-cost.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("Region,Revenue,Cost\nNorth,1000,400\nSouth,600,250\nEast,400,150\n"),
};

const historyLength = (page: Page) => page.evaluate(() => window.__qc.doc.getState().history.past.length);

async function addWidget(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

function panelSection(page: Page, title: string) {
  return page.locator("aside section", { has: page.locator("h3", { hasText: title }) });
}

async function chartSeriesNames(page: Page): Promise<string[]> {
  return page.locator("[data-echarts]").first().evaluate((el) => {
    const opt = (el as unknown as { __echarts?: { getOption(): { series?: { name?: string }[] } | undefined } }).__echarts?.getOption();
    return (opt?.series ?? []).map((s) => s.name ?? "");
  });
}

test("bar chart: viewer toggles optional metrics in view mode, cannot uncheck the last one, and undo removes the optional metric in one step", async ({ page }) => {
  await openReportWithCsv(page, CSV);

  await addWidget(page, /Bar chart/);
  await expect.poll(() => chartSeriesNames(page), { timeout: 20_000 }).toEqual(["Revenue"]);

  await page.getByRole("tab", { name: "Data" }).click();
  const optionalSection = panelSection(page, "Optional metrics");
  await expect(optionalSection).toBeVisible();

  const beforeAdd = await historyLength(page);
  await optionalSection.getByRole("button", { name: "Add optional metric" }).click();
  await page.getByRole("option", { name: /^Cost/ }).click();
  await expect(optionalSection.getByRole("combobox", { name: "Optional metric 1", exact: true })).toContainText("Cost");
  expect(await historyLength(page)).toBe(beforeAdd + 1);

  await page.getByRole("button", { name: "View", exact: true }).click();
  const card = page.locator(".qc-card").first();
  await card.hover();
  const pickerButton = card.getByRole("button", { name: "Choose metrics" });
  await expect(pickerButton).toBeVisible();
  await pickerButton.click();

  const revenueRow = page.getByRole("checkbox", { name: "Sum of Revenue" });
  const costRow = page.getByRole("checkbox", { name: "Sum of Cost" });
  await expect(revenueRow).toBeVisible();
  await expect(revenueRow).toBeChecked();
  await expect(revenueRow).toBeDisabled();
  await expect(costRow).not.toBeChecked();
  await expect(costRow).toBeEnabled();

  await costRow.click();
  await expect.poll(() => chartSeriesNames(page)).toEqual(["Revenue", "Cost"]);
  await expect(costRow).toBeChecked();
  await expect(revenueRow).toBeEnabled();

  await revenueRow.click();
  await expect.poll(() => chartSeriesNames(page)).toEqual(["Cost"]);
  await expect(revenueRow).not.toBeChecked();
  await expect(costRow).toBeChecked();
  await expect(costRow).toBeDisabled();

  expect(await historyLength(page)).toBe(beforeAdd + 1);

  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("button", { name: /^Undo/ }).click();
  expect(await historyLength(page)).toBe(beforeAdd);
  await expect(card.getByRole("button", { name: "Choose metrics" })).toHaveCount(0);
  await expect.poll(() => chartSeriesNames(page)).toEqual(["Revenue"]);
});

test("scorecard: optional metric replaces the displayed value in view mode", async ({ page }) => {
  await openReportWithCsv(page, CSV);

  await addWidget(page, /Scorecard/);
  const card = page.locator(".qc-card").first();
  await expect(card.getByText("2,000", { exact: true })).toBeVisible({ timeout: 20_000 });

  await page.getByRole("tab", { name: "Data" }).click();
  const optionalSection = panelSection(page, "Optional metrics");
  await optionalSection.getByRole("button", { name: "Add optional metric" }).click();
  await page.getByRole("option", { name: /^Cost/ }).click();

  await page.getByRole("button", { name: "View", exact: true }).click();
  await card.hover();
  await card.getByRole("button", { name: "Choose metrics" }).click();

  const revenueRadio = page.getByRole("radio", { name: "Sum of Revenue" });
  const costRadio = page.getByRole("radio", { name: "Sum of Cost" });
  await expect(revenueRadio).toBeChecked();
  await expect(costRadio).not.toBeChecked();

  await costRadio.click();
  await expect(card.getByText("800", { exact: true })).toBeVisible();
  await expect(card.getByText("Cost", { exact: true })).toBeVisible();

  await card.hover();
  await card.getByRole("button", { name: "Choose metrics" }).click();
  await page.getByRole("radio", { name: "Sum of Revenue" }).click();
  await expect(card.getByText("2,000", { exact: true })).toBeVisible();
});
