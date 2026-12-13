import { expect, test, type Page } from "@playwright/test";
import { clickDataSourceAction, csvInput, openDataPanel, type CsvUpload } from "./sampleCsv";

const REVENUE_CSV: CsvUpload = {
  name: "revenue.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("Region,Revenue\nNorth,100\nSouth,200\nEast,200\n"),
};

async function addWidget(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

test("parameter drives a calculated field scorecard in view mode, refuses delete while in use, and undoes in one step", async ({ page }) => {
  const crashes: string[] = [];
  page.on("pageerror", (err) => crashes.push(err.message));

  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await csvInput(page).setInputFiles(REVENUE_CSV);

  const section = page.getByTestId("parameters-section");
  await expect(section).toBeVisible({ timeout: 30_000 });

  await section.getByRole("button", { name: "Add parameter" }).click();
  const form = page.getByTestId("parameter-form");
  await expect(form).toBeVisible();
  await form.getByLabel("Parameter name").fill("Discount");
  await form.getByRole("radio", { name: "Range", exact: true }).click();
  await form.getByLabel("Minimum").fill("0");
  await form.getByLabel("Maximum").fill("1");
  await form.getByLabel("Step").fill("0.1");
  await form.getByLabel("Default value").fill("0");
  await form.getByRole("button", { name: "Add parameter", exact: true }).click();

  await expect(form).toHaveCount(0);
  await expect(section.getByText("Discount", { exact: true })).toBeVisible();
  await expect(section.getByText("[@Discount]", { exact: true })).toBeVisible();

  await page.keyboard.press("Control+z");
  await expect(section.getByText("Discount", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Control+Shift+z");
  await expect(section.getByText("Discount", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Done", exact: true }).click();

  const panel = await openDataPanel(page);
  await panel.getByRole("button", { name: "New calculated field" }).click({ timeout: 10_000 });
  await page.getByLabel("Field name").fill("Net Revenue");
  const formula = page.getByLabel("Formula", { exact: true });
  await formula.click();
  await formula.pressSequentially("[Revenue] * (1 - [@Dis");
  await expect(page.getByRole("option", { name: "[@Discount]", exact: true })).toBeVisible();
  await page.getByRole("option", { name: "[@Discount]", exact: true }).click();
  await formula.pressSequentially(")");
  await expect(formula).toHaveValue("[Revenue] * (1 - [@Discount])");
  await page.getByRole("button", { name: "Add field", exact: true }).click();

  const saved = await page.evaluate(() => JSON.parse(window.__qc.serialize()));
  const paramId: string = saved.dataSources[0].parameters[0].id;
  expect(saved.dataSources[0].fields).toContainEqual(
    expect.objectContaining({
      name: "Net Revenue",
      formula: `[revenue] * (1 - [@${paramId}])`,
    }),
  );

  await clickDataSourceAction(page, "Edit fields");
  await expect(section.getByText("Discount", { exact: true })).toBeVisible();
  await section.getByRole("button", { name: "Delete parameter Discount" }).click();
  const deleteNotice = page.getByTestId("parameter-delete-notice");
  await expect(deleteNotice).toBeVisible();
  await expect(deleteNotice).toContainText("Net Revenue");
  await expect(section.getByText("Discount", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Done", exact: true }).click();

  await addWidget(page, /Scorecard/);
  await page.getByRole("tab", { name: "Data" }).click();
  await page.getByRole("combobox", { name: "Metric 1", exact: true }).click();
  await page.getByRole("option", { name: "Net Revenue" }).click();

  const scorecardCard = page.locator(".qc-card").first();
  await expect(scorecardCard).toContainText("500", { timeout: 20_000 });

  await addWidget(page, /Parameter control/);
  const paramCard = page.locator('[data-control="parameter"]');
  await expect(paramCard).toBeVisible();
  await expect(paramCard).toContainText("Discount");
  await expect(page.locator("[data-filter-chip]")).toHaveCount(0);

  await page.getByRole("button", { name: "View", exact: true }).click();
  const slider = paramCard.getByRole("slider", { name: "Discount" });
  await expect(slider).toBeVisible();

  await slider.fill("0.2");
  await expect(paramCard.getByTestId("parameter-slider-value")).toHaveText("0.2");
  await expect(scorecardCard).toContainText("400", { timeout: 10_000 });

  await slider.fill("0.5");
  await expect(paramCard.getByTestId("parameter-slider-value")).toHaveText("0.5");
  await expect(scorecardCard).toContainText("250", { timeout: 10_000 });

  await expect(page.locator("[data-filter-chip]")).toHaveCount(0);
  expect(crashes).toEqual([]);
});
