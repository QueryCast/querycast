import { expect, test, type Page } from "@playwright/test";

const historyLength = (page: Page) => page.evaluate(() => window.__qc.doc.getState().history.past.length);

const CSV = [
  "Region,Channel,Quarter,Revenue",
  "North,Web,Q1,10",
  "North,Shop,Q2,20",
  "North,Web,Q2,30",
  "South,Web,Q1,100",
  "South,Web,Q1,50",
  "South,Shop,Q1,100",
  "South,Shop,Q2,100",
  "South,Web,Q2,5",
].join("\n");

test("pivot table: nested column headers, true totals, and a Column totals switch that undoes", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({ name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from(CSV) });
  await expect(page.getByRole("combobox", { name: "Number format for Revenue", exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Done", exact: true }).click();

  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: /Pivot table/ }).click();
  const table = page.locator("[data-pivot-scroll] table");
  await expect(table.locator("thead")).toContainText("Shop", { timeout: 20_000 });
  await expect(table.locator("tbody th").first()).toHaveText("South");

  await page.getByRole("button", { name: "Add metric", exact: true }).click();
  await page.getByRole("listbox").getByRole("option", { name: /Revenue/ }).first().click();
  await page.getByRole("combobox", { name: "Aggregation" }).nth(1).click();
  await page.getByRole("listbox").getByRole("option", { name: "Average" }).click();

  await page.getByRole("button", { name: "Add column dimension", exact: true }).click();
  await page.getByRole("listbox").getByRole("option", { name: /Quarter/ }).first().click();

  const headerRows = table.locator("thead tr");
  await expect(headerRows).toHaveCount(3);
  const channels = headerRows.nth(0).locator("th.qc-pv-ch");
  await expect(channels).toHaveText(["Shop", "Web", "Total"]);
  await expect(channels.nth(0)).toHaveAttribute("colspan", "4");
  await expect(headerRows.nth(1).locator("th.qc-pv-ch")).toHaveText(["Q1", "Q2", "Q1", "Q2"]);
  await expect(headerRows.nth(2).locator("th.qc-pv-ch")).toHaveText(["Revenue", "Avg Revenue", "Revenue", "Avg Revenue", "Revenue", "Avg Revenue", "Revenue", "Avg Revenue", "Revenue", "Avg Revenue"]);

  const south = table.locator("tbody tr").nth(0);
  await expect(south.locator("th")).toHaveText("South");
  await expect(south.locator("td")).toHaveText(["100", "100", "100", "100", "150", "75", "5", "5", "355", "71"]);
  const north = table.locator("tbody tr").nth(1);
  await expect(north.locator("td")).toHaveText(["", "", "20", "20", "10", "10", "30", "30", "60", "20"]);

  const totals = table.locator("tfoot tr");
  await expect(totals.locator("th")).toHaveText("Total");
  await expect(totals.locator("td")).toHaveText(["100", "100", "120", "60", "160", "53.33", "35", "17.5", "415", "51.88"]);

  await page.getByRole("tab", { name: "Style" }).click();
  const before = await historyLength(page);
  await page.getByRole("switch", { name: "Column totals" }).click();
  await expect(table.locator("tfoot")).toHaveCount(0);
  expect(await historyLength(page)).toBe(before + 1);
  await expect(page.getByRole("switch", { name: "Column totals" })).toHaveAttribute("aria-checked", "false");

  await page.keyboard.press("Control+z");
  await expect(totals.locator("td").last()).toHaveText("51.88");
  await expect(page.getByRole("switch", { name: "Column totals" })).toHaveAttribute("aria-checked", "true");

  await table.locator("tbody th button", { hasText: "North" }).click();
  await expect(north).toHaveAttribute("aria-selected", "true");
  await expect(south).toHaveCSS("opacity", "0.4");
});
