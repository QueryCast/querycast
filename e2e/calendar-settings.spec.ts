import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, TINY_SAMPLE_CSV } from "./sampleCsv";

const CSV = [
  "ordered,revenue",
  "2023-06-15,10",
  "2023-08-01,25",
  "2024-02-15,35",
  "2024-03-10,40",
].join("\n");

async function startWithCsv(page: Page, isoToday = "2024-03-10T12:00:00Z") {
  await page.clock.setSystemTime(new Date(isoToday));
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(CSV),
  });
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Fiscal year starts", exact: true })).toBeVisible({ timeout: 20_000 });
}

async function addWidget(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

async function choose(page: Page, label: string, option: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function readSavedReportJson(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const id = location.pathname.match(/\/r\/([^/]+)/)?.[1];
    if (!id) return null;
    const dbs = await indexedDB.databases();
    if (!dbs.some((db) => db.name === "querycast")) return null;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("querycast");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains("reports")) return null;
      return await new Promise<string | null>((resolve, reject) => {
        const tx = db.transaction("reports", "readonly");
        const req = tx.objectStore("reports").get(id);
        req.onsuccess = () => {
          const rec = req.result as { json?: string } | undefined;
          resolve(typeof rec?.json === "string" ? rec.json : null);
        };
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  });
}

test("fiscal year start exposes fiscal presets with expected range and FY chart labels", async ({ page }) => {
  await startWithCsv(page);

  await expect(page.getByText("Relative date ranges count from today in this time zone.")).toBeVisible();
  await expect(page.getByText(/Fiscal years are named/)).toHaveCount(0);

  await addWidget(page, /Date range/);
  const trigger = page.locator("[data-control=daterange] button.qc-control-trigger");
  await expect(trigger).toHaveAccessibleName(/range: All time/, { timeout: 20_000 });
  await trigger.click();
  const presets = page.getByRole("listbox", { name: "Presets" });
  await expect(presets).toBeVisible();
  await expect(presets.getByRole("option", { name: /This fiscal year/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.locator(".qc-page").click({ position: { x: 5, y: 5 } });
  await expect(page.getByRole("combobox", { name: "Fiscal year starts", exact: true })).toBeVisible();
  await choose(page, "Fiscal year starts", "July");
  await expect(page.getByText(/FY2024 = Jul 2023 – Jun 2024/)).toBeVisible();

  await addWidget(page, /Scorecard/);
  const scorecard = page.locator("[data-widget-id]").last();
  await expect(scorecard.getByText("110", { exact: true })).toBeVisible({ timeout: 20_000 });

  await trigger.click();
  await expect(presets.getByText("Fiscal", { exact: true })).toBeVisible();
  await presets.getByRole("option", { name: /This fiscal year/ }).click();
  await expect(trigger).toContainText("This fiscal year");
  await expect(scorecard.getByText("100", { exact: true })).toBeVisible();

  const appliedClause = await page.evaluate(() => {
    const ui = (window as unknown as {
      __qc: { ui: { getState(): { filters: Record<string, { clause?: { from?: string; to?: string } }> } } };
    }).__qc.ui.getState();
    return Object.values(ui.filters)[0]?.clause;
  });
  expect(appliedClause).toMatchObject({ from: "2023-07-01", to: "2024-03-10" });

  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(scorecard.getByText("110", { exact: true })).toBeVisible();

  await addWidget(page, /Line chart/);
  const lineChart = page.locator("[data-widget-id]").last();
  await expect(lineChart.locator("canvas").first()).toBeVisible({ timeout: 20_000 });
  await choose(page, "Date granularity", "Fiscal year");
  await expect(lineChart.locator(".opacity-50")).toHaveCount(0);
  await expect(lineChart.locator('[data-echarts="ready"]')).toBeVisible();

  const box = (await lineChart.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.75, box.y + box.height * 0.55, { button: "right" });
  await expect(page.getByRole("menuitem", { name: /Filter by FY202[34]/ })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.55);
  await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.55, { steps: 5 });
  await expect(page.getByText(/FY2024/).first()).toBeVisible();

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

test("switching week start to Sunday updates the date range popover's first weekday column", async ({ page }) => {
  await startWithCsv(page);

  await addWidget(page, /Date range/);
  const trigger = page.locator("[data-control=daterange] button.qc-control-trigger");
  await expect(trigger).toHaveAccessibleName(/range: All time/, { timeout: 20_000 });

  await trigger.click();
  const grid = page.getByRole("grid").last();
  await expect(grid.getByRole("columnheader").first()).toHaveAccessibleName("Monday");
  await expect(grid.getByRole("columnheader").first()).toHaveText("M");
  await page.keyboard.press("Escape");

  await page.locator(".qc-page").click({ position: { x: 5, y: 5 } });
  const weekGroup = page.getByRole("radiogroup", { name: "Week starts on" });
  await weekGroup.getByRole("radio", { name: "Sunday" }).click();

  await trigger.click();
  const sundayGrid = page.getByRole("grid").last();
  await expect(sundayGrid.getByRole("columnheader").first()).toHaveAccessibleName("Sunday");
  await expect(sundayGrid.getByRole("columnheader").first()).toHaveText("S");
  await expect(sundayGrid.getByRole("columnheader").nth(1)).toHaveAccessibleName("Monday");
});

test("time zone setting is searchable, shows UTC offset, and persists across reload", async ({ page }) => {
  await startWithCsv(page, "2026-11-25T12:00:00Z");

  const tzButton = page.getByRole("combobox", { name: "Time zone", exact: true });
  await tzButton.click();
  const search = page.getByRole("combobox", { name: "Search" });
  await expect(search).toBeFocused();
  await search.fill("Australia/Sydney");
  await page.getByRole("option", { name: /Australia\/Sydney/ }).click();

  await expect(tzButton).toHaveText("Australia/Sydney (UTC+11:00)");

  await expect
    .poll(async () => (await readSavedReportJson(page))?.includes('"timeZone": "Australia/Sydney"') ?? false, { timeout: 10_000 })
    .toBe(true);

  await page.reload();
  const tzAfterReload = page.getByRole("combobox", { name: "Time zone", exact: true });
  await expect(tzAfterReload).toBeVisible({ timeout: 20_000 });
  await expect(tzAfterReload).toHaveText("Australia/Sydney (UTC+11:00)");
});

test("a cascading dropdown keeps its options under a Sunday-week cross-filter", async ({ page }) => {
  await page.clock.setSystemTime(new Date("2024-12-31T12:00:00Z"));
  await openReportWithCsv(page, TINY_SAMPLE_CSV);
  await page.getByRole("radiogroup", { name: "Week starts on" }).getByRole("radio", { name: "Sunday" }).click();
  await addWidget(page, /^Dropdown/);

  await page.evaluate(() => {
    const qc = (window as unknown as {
      __qc: {
        doc: { getState(): { report: { dataSources: { id: string; fields: { id: string; type: string }[] }[] } } };
        ui: { getState(): { replaceFilters(f: unknown): void } };
      };
    }).__qc;
    const ds = qc.doc.getState().report.dataSources[0]!;
    const date = ds.fields.find((f) => f.type === "date")!;
    qc.ui.getState().replaceFilters({
      "xf:chart": { dataSourceId: ds.id, sourceWidgetId: "chart", clause: { kind: "in", dimension: { fieldId: date.id, granularity: "week" }, values: ["2024-12-22"] } },
    });
  });

  await page.getByRole("button", { name: "Region: All" }).click();
  await expect(page.getByRole("option", { name: /EMEA/ })).toBeVisible();
});
