import { expect, test, type Page } from "@playwright/test";

async function addWidget(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

async function pinToday(page: Page, iso = "2024-03-10") {
  await page.clock.setSystemTime(new Date(`${iso}T12:00:00Z`));
}

async function choose(page: Page, label: string, option: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("scorecard compares its period with the previous period and explains when it cannot", async ({ page }) => {
  await pinToday(page);
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("ordered,revenue\n2024-02-05,40\n2024-02-20,20\n2024-03-03,45\n2024-03-10,15"),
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
  await expect(delta).toHaveAttribute("title", "Current: 60\nPrevious: 40\nChange: +20\nChange %: +50%");
  await expect(delta).toHaveAttribute("data-tone", "positive");

  await page.getByRole("switch", { name: "Lower is better" }).click();
  await expect(delta).toHaveAttribute("data-tone", "negative");
  await page.getByRole("radio", { name: "Both" }).click();
  await expect(delta).toHaveText("+20 (+50%)");
  await page.getByRole("radio", { name: "Absolute" }).click();
  await expect(delta).toHaveText("+20");

  await page.getByRole("radio", { name: "% change" }).click();
  await choose(page, "Comparison", "Previous year to date");
  await expect(delta).toHaveText("—");

  await choose(page, "Widget date range", "All time");
  const note = card.getByTestId("scorecard-comparison-note");
  await expect(note).toHaveText("Needs a date range");
  await expect(note).toHaveAttribute("title", /current period/);
  await expect(page.getByRole("note")).toContainText("current period");

  await choose(page, "Comparison", "Previous period");
  await addWidget(page, /Date range/);
  await page.getByRole("button", { name: /range: All time/ }).click();
  await page.getByRole("option", { name: "Last 30 days" }).click();
  await expect(card.getByTestId("scorecard-delta")).toHaveText("+100%");
  await expect(card.getByTestId("scorecard-delta")).toHaveAttribute("title", /Current: 80\nPrevious: 40/);
});

test("scorecard sparkline is optional, buckets by span, overlays a dashed comparison, and hides on small cards", async ({ page }) => {
  await pinToday(page);
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({
    name: "trend.csv",
    mimeType: "text/csv",
    buffer: Buffer.from([
      "ordered,revenue",
      "2023-06-05,10",
      "2024-01-10,20",
      "2024-02-02,30",
      "2024-02-08,50",
      "2024-03-02,40",
      "2024-03-08,70",
      "2024-03-10,90",
    ].join("\n")),
  });
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await addWidget(page, /Scorecard/);

  const card = page.locator("[data-widget-id]").first();
  const sparkline = card.getByTestId("scorecard-sparkline");
  await expect(card.getByText("310", { exact: true })).toBeVisible();
  await expect(sparkline).toHaveCount(0);

  await page.getByRole("tab", { name: "Style" }).click();
  await page.getByRole("switch", { name: "Sparkline" }).click();
  await expect(sparkline).toBeVisible();
  await expect(sparkline).toHaveAttribute("data-granularity", "month");
  const tooSmall = page.getByRole("note").filter({ hasText: "too small to show the sparkline" });
  await expect(tooSmall).toHaveCount(0);
  await expect(card.getByTestId("scorecard-sparkline-current")).toBeVisible();
  await expect(card.getByTestId("scorecard-sparkline-comparison")).toHaveCount(0);

  await page.getByRole("tab", { name: "Data" }).click();
  await choose(page, "Widget date range", "Last 90 days");
  await expect(sparkline).toHaveAttribute("data-granularity", "week");

  await choose(page, "Widget date range", "This month");
  await expect(sparkline).toHaveAttribute("data-granularity", "day");
  await choose(page, "Comparison", "Previous period");
  const overlay = card.getByTestId("scorecard-sparkline-comparison");
  await expect(overlay).toBeVisible();
  await expect(overlay).toHaveAttribute("stroke-dasharray", /\d/);

  await page.evaluate(() => {
    const store = (window as unknown as {
      __qc: {
        doc: {
          getState(): {
            report: { pages: { id: string; widgets: { id: string; layout: { x: number; y: number; w: number; h: number } }[] }[] };
            setLayouts(pageId: string, layouts: Record<string, { x: number; y: number; w: number; h: number }>): void;
          };
        };
      };
    }).__qc.doc.getState();
    const p = store.report.pages[0]!;
    const w = p.widgets[0]!;
    store.setLayouts(p.id, { [w.id]: { ...w.layout, w: 3, h: 3 } });
  });
  await expect(sparkline).toHaveCount(0);
  await expect(card.getByText("200", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Style" }).click();
  await expect(tooSmall).toBeVisible();
});

test("line chart keeps rendering with comparison on and explains when it is paused", async ({ page }) => {
  await pinToday(page);
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("ordered,region,revenue\n2024-02-05,North,40\n2024-02-20,South,20\n2024-03-03,North,45\n2024-03-10,South,15"),
  });
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await addWidget(page, /Line chart/);

  const chart = page.locator("[data-widget-id]").first();
  await choose(page, "Widget date range", "This month");
  await choose(page, "Comparison", "Previous period");
  await expect(chart.locator("canvas").first()).toBeVisible({ timeout: 20_000 });
  await expect(chart.getByTestId("chart-comparison-note")).toHaveCount(0);

  await choose(page, "Widget date range", "All time");
  await expect(chart.getByTestId("chart-comparison-note")).toHaveText("Needs a date range");
});
