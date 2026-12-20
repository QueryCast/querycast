import { expect, test, type Page } from "@playwright/test";

async function addWidget(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

async function choose(page: Page, label: string, option: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("scorecard and line chart compare against the previous period, overlay a sparkline comparison, and follow date-range controls", async ({
  page,
}) => {
  await page.clock.setSystemTime(new Date("2024-03-10T12:00:00Z"));
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("ordered,region,revenue\n2024-02-05,North,40\n2024-02-20,South,20\n2024-03-03,North,45\n2024-03-10,South,15"),
  });
  await page.getByRole("button", { name: "Close", exact: true }).click();

  await addWidget(page, /Scorecard/);
  const card = page.locator("[data-widget-id]").first();
  const delta = card.getByTestId("scorecard-delta");
  await expect(card.getByText("120", { exact: true })).toBeVisible();

  await choose(page, "Widget date range", "This month");
  await expect(card.getByText("60", { exact: true })).toBeVisible();
  await choose(page, "Comparison", "Previous period");
  await expect(delta).toHaveText("+50%");
  await expect(delta).toHaveAttribute("data-tone", "positive");

  await page.getByRole("tab", { name: "Style" }).click();
  await page.getByRole("switch", { name: "Sparkline" }).click();
  await expect(card.getByTestId("scorecard-sparkline-current")).toBeVisible();
  await expect(card.getByTestId("scorecard-sparkline-comparison")).toBeVisible();

  await page.getByRole("tab", { name: "Data" }).click();
  await choose(page, "Widget date range", "All time");
  await expect(card.getByTestId("scorecard-comparison-note")).toHaveText("Needs a date range");

  await addWidget(page, /Date range/);
  await page.getByRole("button", { name: /range: All time/ }).click();
  await page.getByRole("option", { name: "Last 30 days" }).click();
  await expect(delta).toHaveText("+100%");

  await addWidget(page, /Line chart/);
  const line = page.locator("[data-widget-id]").last();
  await choose(page, "Comparison", "Previous period");
  await expect(line.locator('[data-echarts="ready"]')).toBeVisible({ timeout: 20_000 });
  await expect(line.getByTestId("chart-comparison-note")).toHaveCount(0);
});
