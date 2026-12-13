import { expect, test } from "@playwright/test";
import { openDataPanel } from "./sampleCsv";

test("creates a calculated field from the Data menu and keeps it through rename and refresh", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("Unit Price,Quantity\n8,2\n12,3\n"),
  });
  await page.getByRole("button", { name: "Done", exact: true }).click();

  await (await openDataPanel(page)).getByRole("button", { name: "New calculated field" }).click({ timeout: 10_000 });
  await page.getByLabel("Field name").fill("Total");
  const formula = page.getByLabel("Formula", { exact: true });
  await formula.fill("RoU");
  await expect(page.getByRole("option", { name: "round" })).toBeVisible();
  await formula.press("ArrowDown");
  await formula.press("Enter");
  await expect(formula).toHaveValue("round()");

  await formula.pressSequentially("[Unit");
  await page.getByRole("option", { name: "[Unit Price]", exact: true }).click();
  await formula.pressSequentially(" * [Quantity]");
  await expect(formula).toHaveValue("round([Unit Price] * [Quantity])");
  await page.getByRole("button", { name: "Add field", exact: true }).click();

  await page.getByRole("button", { name: "Total", exact: true }).click();
  await expect(page.getByText("round([Unit Price] * [Quantity])", { exact: true })).toBeVisible();
  await page.getByLabel("Display name for Unit Price").fill("Price");
  await page.getByRole("button", { name: "Refresh fields" }).click();
  await expect(page.getByText("round([Price] * [Quantity])", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect((await openDataPanel(page)).getByRole("button", { name: "Total", exact: true })).toBeVisible();

  const saved = await page.evaluate(() => window.__qc.serialize());
  expect(JSON.parse(saved).dataSources[0].fields).toContainEqual(expect.objectContaining({
    name: "Total",
    formula: "round([unit_price] * [quantity])",
  }));
});

test("field pickers offer '+ New calculated field' and select the result", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("Region,Revenue\nEast,10\nEast,40\nWest,30\n"),
  });
  await page.getByRole("button", { name: "Done", exact: true }).click();
  const crashes: string[] = [];
  page.on("pageerror", (e) => crashes.push(e.message));
  const widgets = () => page.evaluate(() => JSON.parse(window.__qc.serialize()).pages[0].widgets as { query: { dimensions: unknown[]; metrics: unknown[] } }[]);
  const createField = async (name: string, formula: string) => {
    await page.getByRole("option", { name: "New calculated field" }).click();
    await page.getByLabel("Field name").fill(name);
    await page.getByLabel("Formula", { exact: true }).fill(formula);
    await page.getByRole("button", { name: "Add field", exact: true }).click();
  };

  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: /Bar chart/ }).click({ timeout: 10_000 });
  await page.getByRole("tab", { name: "Data" }).click();
  await page.getByRole("combobox", { name: "Metric 1", exact: true }).click();
  await createField("Doubled", "[Revenue] * 2");
  await expect(page.getByRole("combobox", { name: "Metric 1", exact: true })).toContainText("Doubled");
  expect((await widgets()).at(-1)!.query.metrics[0]).toMatchObject({ fieldId: "doubled", agg: "sum" });

  await page.getByRole("combobox", { name: "Dimension 1", exact: true }).click();
  await createField("Size", 'if([Revenue] >= 30, "Large", "Small")');
  await expect(page.getByRole("combobox", { name: "Dimension 1", exact: true })).toContainText("Size");
  expect((await widgets()).at(-1)!.query.dimensions[0]).toMatchObject({ fieldId: "size" });

  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: /Dropdown/ }).click();
  await page.getByRole("combobox", { name: "Control field", exact: true }).click();
  await createField("Tier", 'if([Revenue] >= 30, "Gold", "Basic")');
  expect((await widgets()).at(-1)!.query.dimensions[0]).toMatchObject({ fieldId: "tier" });
  await page.getByRole("button", { name: /tier: All/i }).click();
  await expect(page.getByRole("option", { name: /Gold/ })).toContainText("2");
  await page.getByRole("option", { name: /Gold/ }).click();
  await expect(page.getByText("Tier", { exact: true }).first()).toBeVisible();

  const panel = await openDataPanel(page);
  for (const name of ["Doubled", "Size", "Tier"]) {
    await expect(panel.getByRole("button", { name, exact: true })).toBeVisible();
  }
  expect(crashes).toEqual([]);
});
