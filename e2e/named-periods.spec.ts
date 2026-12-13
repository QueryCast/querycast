import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, type CsvUpload } from "./sampleCsv";

const CSV: CsvUpload = {
  name: "promo-sales.csv",
  mimeType: "text/csv",
  buffer: Buffer.from(
    [
      "Date,Category,Amount",
      "2026-01-15,Core,100",
      "2026-02-10,Core,200",
      "2026-03-05,Promo,300",
      "2026-04-20,Promo,400",
      "2026-05-12,Spring,500",
      "2026-06-18,Summer,600",
    ].join("\n") + "\n",
  ),
};

const historyLength = (page: Page) => page.evaluate(() => window.__qc.doc.getState().history.past.length);

async function addWidget(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

test("named periods: create, apply to chart, edit updates chart, pick in view mode, delete converts to fixed and undo restores in one step", async ({ page }) => {
  await page.clock.setSystemTime(new Date("2026-06-20T12:00:00Z"));
  await openReportWithCsv(page, CSV);

  const section = page.getByTestId("named-periods-section");
  await expect(section).toBeVisible({ timeout: 20_000 });

  await section.getByRole("button", { name: "Add period" }).click();
  const form = section.getByTestId("named-period-form");
  await expect(form).toBeVisible();
  const saveBtn = form.getByRole("button", { name: "Save", exact: true });
  await expect(saveBtn).toBeDisabled();

  await form.getByRole("textbox", { name: "Period name" }).fill("Promo season");
  await form.getByRole("textbox", { name: "From date" }).fill("2026-05-01");
  await form.getByRole("textbox", { name: "To date" }).fill("2026-04-01");
  await expect(saveBtn).toBeDisabled();
  await expect(form.getByRole("alert")).toContainText("Start date must be on or before end date");

  await form.getByRole("textbox", { name: "From date" }).fill("2026-03-01");
  await form.getByRole("textbox", { name: "To date" }).fill("2026-04-30");
  await expect(saveBtn).toBeEnabled();
  await saveBtn.click();
  await expect(form).toHaveCount(0);
  await expect(section.getByText("Promo season", { exact: true })).toBeVisible();

  await addWidget(page, /Scorecard/);
  const firstCard = page.locator("[data-widget-id]").first();
  await expect(firstCard.getByText("2,100", { exact: true })).toBeVisible({ timeout: 20_000 });

  const dateRangeBtn = page.getByRole("combobox", { name: "Widget date range", exact: true });
  await dateRangeBtn.click();
  await expect(page.getByText("Report periods", { exact: true })).toBeVisible();
  await page.getByRole("option", { name: /Promo season/ }).click();
  await expect(dateRangeBtn).toContainText("Promo season");
  await expect(firstCard.getByText("700", { exact: true })).toBeVisible();

  await page.locator(".qc-page").click({ position: { x: 5, y: 5 } });
  await expect(section).toBeVisible();
  await section.getByRole("button", { name: "Edit period Promo season" }).click();
  await section.getByRole("textbox", { name: "To date" }).fill("2026-05-31");
  await section.getByRole("button", { name: "Save", exact: true }).click();
  await expect(firstCard.getByText("1,200", { exact: true })).toBeVisible();

  await addWidget(page, /Scorecard/);
  const secondCard = page.locator("[data-widget-id]").nth(1);
  await expect(secondCard.getByText("2,100", { exact: true })).toBeVisible({ timeout: 20_000 });

  await addWidget(page, /Date range/);
  const controlTrigger = page.locator("[data-control=daterange] button.qc-control-trigger");
  await expect(controlTrigger).toHaveAccessibleName(/range: All time/, { timeout: 20_000 });

  await page.getByRole("button", { name: "View", exact: true }).click();
  await controlTrigger.click();
  const presets = page.getByRole("listbox", { name: "Presets" });
  await expect(presets).toBeVisible();
  await expect(presets.getByText("Report periods", { exact: true })).toBeVisible();
  await presets.getByRole("option", { name: /Promo season/ }).click();
  await expect(controlTrigger).toContainText("Promo season");
  await expect(secondCard.getByText("1,200", { exact: true })).toBeVisible();

  await controlTrigger.click();
  await expect(presets.getByRole("option", { name: /Promo season/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(secondCard.getByText("2,100", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit", exact: true }).click();

  await page.locator(".qc-page").click({ position: { x: 5, y: 5 } });
  await expect(section).toBeVisible();
  const stepsBeforeDelete = await historyLength(page);
  await section.getByRole("button", { name: "Delete period Promo season" }).click();
  await expect(section.getByText("Promo season", { exact: true })).toHaveCount(0);
  expect(await historyLength(page)).toBe(stepsBeforeDelete + 1);

  await expect(firstCard.getByText("1,200", { exact: true })).toBeVisible();
  const afterDelete = await page.evaluate(() => {
    const report = window.__qc.doc.getState().report as {
      namedPeriods?: { id: string; name: string; from: string; to: string }[];
      pages: { widgets: { dateRange?: unknown }[] }[];
    };
    const w = report.pages[0]!.widgets[0];
    return {
      namedPeriods: report.namedPeriods,
      dateRange: w?.dateRange,
    };
  });
  expect(afterDelete.namedPeriods).toBeUndefined();
  expect(afterDelete.dateRange).toEqual({ kind: "fixed", from: "2026-03-01", to: "2026-05-31" });

  await page.getByRole("button", { name: /^Undo/ }).click();
  expect(await historyLength(page)).toBe(stepsBeforeDelete);
  await expect(section.getByText("Promo season", { exact: true })).toBeVisible();
  await expect(firstCard.getByText("1,200", { exact: true })).toBeVisible();
  const afterUndo = await page.evaluate(() => {
    const report = window.__qc.doc.getState().report as {
      namedPeriods?: { id: string }[];
      pages: { widgets: { dateRange?: unknown }[] }[];
    };
    const w = report.pages[0]!.widgets[0];
    return {
      periodId: report.namedPeriods?.[0]?.id,
      dateRange: w?.dateRange,
    };
  });
  expect(afterUndo.periodId).toBeTruthy();
  expect(afterUndo.dateRange).toEqual({ kind: "named", periodId: afterUndo.periodId });
});
