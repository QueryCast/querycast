import { expect, test, type Page } from "@playwright/test";

const historyLength = (page: Page) => page.evaluate(() => window.__qc.doc.getState().history.past.length);

test("table metrics inherit field formats and can override them in one undo step", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("Region,Revenue,Margin\nEast,1234.5,0.25\nWest,100,0.5\n"),
  });

  const fieldFormat = page.getByRole("combobox", { name: "Number format for Revenue", exact: true });
  await expect(fieldFormat).toBeVisible({ timeout: 20_000 });
  const beforeFieldEdit = await historyLength(page);
  await fieldFormat.click();
  await page.getByRole("listbox").getByRole("option", { name: "Currency" }).click();
  expect(await historyLength(page)).toBe(beforeFieldEdit + 1);
  await page.getByRole("button", { name: "Refresh fields" }).click();
  await expect(fieldFormat).toHaveText("Currency");
  await page.getByRole("button", { name: "Done", exact: true }).click();

  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: /Table/ }).click();
  const table = page.getByRole("table");
  await expect(table.getByText("$1,234.50", { exact: true })).toBeVisible({ timeout: 20_000 });

  await page.getByRole("tab", { name: "Style" }).click();
  await page.getByRole("combobox", { name: "Number format", exact: true }).click();
  await page.getByRole("option", { name: "2 decimals" }).click();
  await expect(table.getByText("0.50", { exact: true })).toBeVisible();
  await expect(table.getByText("$1,234.50", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Data" }).click();
  const beforeOverride = await historyLength(page);
  await page.getByRole("button", { name: "Options for metric 2", exact: true }).click();
  await page.getByRole("option", { name: "Percent" }).click();
  expect(await historyLength(page)).toBe(beforeOverride + 1);
  await expect(table.getByText("25%", { exact: true })).toBeVisible();
  await expect(table.getByText("$1,234.50", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Options for metric 2", exact: true })).toHaveAttribute("title", "Number format: Percent");

  await page.keyboard.press("Control+z");
  await expect(table.getByText("0.50", { exact: true })).toBeVisible();
  await page.keyboard.press("Control+Shift+z");
  await expect(table.getByText("25%", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Options for metric 2", exact: true }).click();
  await page.getByRole("option", { name: /Currency/ }).click();
  const code = page.getByLabel("Currency for metric 2");
  await code.pressSequentially("E UR");
  await expect(code).toHaveValue("EUR");
  await code.press("Enter");
  await expect(code).toBeHidden();
  await expect(page.getByRole("button", { name: "Options for metric 2", exact: true })).toHaveAttribute("title", "Number format: Currency (EUR)");
});
