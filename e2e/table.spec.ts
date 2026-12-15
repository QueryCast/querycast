import { expect, test, type Locator, type Page } from "@playwright/test";
import { themes } from "../src/document/themes";
import { openReportWithCsv, TINY_SAMPLE_CSV } from "./sampleCsv";

type SortSpec = { column: string; dir: "asc" | "desc" };
type Handle = {
  doc: {
    getState(): {
      report: {
        theme: Record<string, string>;
        pages: {
          widgets: {
            id: string;
            type: string;
            query: { sort: SortSpec[]; limit?: number };
            style: { pageSize?: number; showTotals?: boolean };
          }[];
        }[];
      };
      history: { past: unknown[] };
      setTheme(theme: object): void;
    };
  };
  ui: {
    getState(): {
      filters: Record<string, unknown>;
      tableSort: Record<string, SortSpec[]>;
      tablePage: Record<string, number>;
    };
  };
  queries: { getState(): { entries: Map<string, { status: string }> } };
};
type W = { __qc: Handle };
type Rgb = [number, number, number];

const widgets = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.pages[0]!.widgets);
const historyLength = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.doc.getState().history.past.length);
const savedJson = (page: Page) => page.evaluate(() => JSON.stringify((window as unknown as W).__qc.doc.getState().report));
const uiTableSort = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.ui.getState().tableSort);
const uiTablePage = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.ui.getState().tablePage);
const hasReadyQuery = (page: Page, ...fragments: string[]) =>
  page.evaluate(
    (f) => [...(window as unknown as W).__qc.queries.getState().entries].some(([request, e]) => e.status === "ready" && f.every((x) => request.includes(x))),
    fragments,
  );

const parseRgb = (css: string): Rgb => (css.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number) as Rgb;
const hexToRgb = (hex: string): Rgb => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const luminance = ([r, g, b]: Rgb) => {
  const lin = (c: number) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const contrast = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

async function add(page: Page, name: RegExp): Promise<Locator> {
  const before = (await widgets(page)).length;
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
  await expect.poll(async () => (await widgets(page)).length).toBe(before + 1);
  const w = (await widgets(page)).at(-1)!;
  return page.locator(`[data-widget-id="${w.id}"]`);
}

async function choose(page: Page, label: string, option: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function metricCells(table: Locator) {
  const styles = await table
    .locator("[data-row-index] [role='cell']:nth-child(3)")
    .evaluateAll((els) =>
      els.map((el) => {
        const css = getComputedStyle(el);
        return { background: css.backgroundColor, color: css.color };
      }),
    );
  return styles.map((s) => ({ background: parseRgb(s.background), color: parseRgb(s.color) }));
}

test("table sorting and pagination: query-side multi-sort, temporary view sort, offset paging and cross-filter stability", async ({ page }) => {
  await openReportWithCsv(page, TINY_SAMPLE_CSV);
  const card = await add(page, /Table/);
  const id = (await widgets(page))[0]!.id;
  await expect(card.getByRole("table")).toBeVisible({ timeout: 20_000 });
  await expect(card.locator("[data-table-pager]")).toHaveCount(0);

  const limitInput = page.getByLabel("Row limit");
  await limitInput.fill("3");
  await limitInput.blur();
  await expect.poll(() => hasReadyQuery(page, '"limit":3')).toBe(true);
  await expect(card.locator("[data-row-index]")).toHaveCount(3);

  await page.getByRole("button", { name: "Add sort" }).click();
  await page.getByRole("option", { name: "Region", exact: true }).click();
  await expect.poll(async () => (await widgets(page))[0]!.query.sort).toEqual([
    { column: "m0", dir: "desc" },
    { column: "d0", dir: "asc" },
  ]);
  await expect(card.locator('[data-sort-priority="1"]')).toHaveText("1");
  await expect(card.locator('[data-sort-priority="2"]')).toHaveText("2");

  const sortList = page.getByRole("list", { name: "Sort columns" });
  await sortList.getByRole("button", { name: "Reorder sort 2" }).press("ArrowUp");
  await expect(sortList.getByRole("button", { name: "Reorder sort 1" })).toBeFocused();
  await expect.poll(async () => (await widgets(page))[0]!.query.sort).toEqual([
    { column: "d0", dir: "asc" },
    { column: "m0", dir: "desc" },
  ]);
  await expect.poll(() => hasReadyQuery(page, '"limit":3', '"sort":[{"column":"d0","dir":"asc"},{"column":"m0","dir":"desc"}]')).toBe(true);

  const countryHeader = card.getByRole("columnheader", { name: /Country/ });
  await countryHeader.click();
  await expect.poll(async () => (await widgets(page))[0]!.query.sort).toEqual([{ column: "d1", dir: "asc" }]);
  await expect(countryHeader).toHaveAttribute("aria-sort", "ascending");
  await expect.poll(() => hasReadyQuery(page, '"limit":3', '"sort":[{"column":"d1","dir":"asc"}]')).toBe(true);
  await expect(card.locator(".opacity-50")).toHaveCount(0);
  const firstCountryAsc = await card.locator('[data-row-index="0"] [role="cell"]').nth(1).innerText();

  await countryHeader.click();
  await expect.poll(async () => (await widgets(page))[0]!.query.sort).toEqual([{ column: "d1", dir: "desc" }]);
  await expect(countryHeader).toHaveAttribute("aria-sort", "descending");
  await expect.poll(() => hasReadyQuery(page, '"limit":3', '"sort":[{"column":"d1","dir":"desc"}]')).toBe(true);
  await expect(card.locator(".opacity-50")).toHaveCount(0);
  const firstCountryDesc = await card.locator('[data-row-index="0"] [role="cell"]').nth(1).innerText();
  expect(firstCountryAsc.localeCompare(firstCountryDesc)).toBeLessThan(0);

  const savedBeforeView = (await widgets(page))[0]!.query.sort;
  await page.getByRole("button", { name: "View", exact: true }).click();
  await expect(card.getByRole("table")).toBeVisible();
  const regionHeader = card.getByRole("columnheader", { name: /Region/ });
  const revenueHeader = card.getByRole("columnheader", { name: /Revenue/ });
  await regionHeader.click();
  await revenueHeader.click({ modifiers: ["Shift"] });
  await expect.poll(async () => (await uiTableSort(page))[id]).toEqual([
    { column: "d0", dir: "asc" },
    { column: "m1", dir: "desc" },
  ]);
  await expect(regionHeader.locator('[data-sort-priority="1"]')).toHaveText("1");
  await expect(revenueHeader.locator('[data-sort-priority="2"]')).toHaveText("2");
  await expect.poll(() => hasReadyQuery(page, '"limit":3', `"tableSort":{"${id}":[{"column":"d0","dir":"asc"},{"column":"m1","dir":"desc"}]}`)).toBe(true);
  expect((await widgets(page))[0]!.query.sort).toEqual(savedBeforeView);

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect.poll(async () => Object.keys(await uiTableSort(page))).toEqual([]);
  await expect(card.getByRole("columnheader", { name: /Country/ })).toHaveAttribute("aria-sort", "descending");

  await card.locator(".qc-card-title").click();
  await page.getByRole("tab", { name: "Data" }).click();
  await page.getByLabel("Row limit").fill("500");
  await page.getByRole("tab", { name: "Style" }).click();
  const beforePageSetting = await historyLength(page);
  await page.getByRole("combobox", { name: "Table rows" }).click();
  await page.getByRole("option", { name: "Pages of 10", exact: true }).click();
  expect((await widgets(page))[0]!.style.pageSize).toBe(10);
  expect(await historyLength(page)).toBe(beforePageSetting + 1);

  const pager = card.locator("[data-table-pager]");
  const label = pager.locator("[data-pager-label]");
  await expect(label).toHaveText(/^1–10 of \d+$/, { timeout: 20_000 });
  const total = Number((await label.innerText()).split(" of ")[1]);
  expect(total).toBeGreaterThan(10);
  await expect(card.locator("[data-row-index]")).toHaveCount(10);
  await expect.poll(() => hasReadyQuery(page, '"pageSize":10')).toBe(true);
  const firstPageFirstRow = await card.locator('[data-row-index="0"]').innerText();

  const savedBeforePage = await savedJson(page);
  await pager.getByRole("button", { name: "Next page" }).click();
  await expect.poll(() => hasReadyQuery(page, '"pageSize":10', '"tablePage":1')).toBe(true);
  await expect(label).toHaveText(`11–${Math.min(20, total)} of ${total}`);
  expect(await card.locator('[data-row-index="0"]').innerText()).not.toBe(firstPageFirstRow);
  expect((await uiTablePage(page))[id]).toBe(1);
  expect(await savedJson(page)).toBe(savedBeforePage);
  await pager.getByRole("button", { name: "Previous page" }).click();
  await expect(label).toHaveText(`1–10 of ${total}`);

  await pager.getByRole("button", { name: "Next page" }).click();
  await expect(label).toHaveText(`11–${Math.min(20, total)} of ${total}`);
  await card.getByRole("columnheader", { name: /Country/ }).click();
  await expect(label).toHaveText(`1–10 of ${total}`);
  await expect.poll(async () => (await uiTablePage(page))[id]).toBeUndefined();

  await page.getByRole("button", { name: "View", exact: true }).click();
  await expect(label).toHaveText(`1–10 of ${total}`);
  await pager.getByRole("button", { name: "Next page" }).click();
  await expect(label).toHaveText(`11–${Math.min(20, total)} of ${total}`);
  await card.locator('[data-row-index="0"]').click();
  await expect(label).toHaveText(`11–${Math.min(20, total)} of ${total}`);
  expect((await uiTablePage(page))[id]).toBe(1);
});

test("table totals row, heatmap scales, and conditional formatting rules", async ({ page }) => {
  await openReportWithCsv(page, TINY_SAMPLE_CSV);
  const scorecard = await add(page, /Scorecard/);
  const table = await add(page, /Table/);
  await expect(table.locator("[data-row-index]").first()).toBeVisible({ timeout: 20_000 });
  await expect(table.locator(".opacity-50")).toHaveCount(0);

  await page.getByLabel("Row limit").fill("3");
  await expect(table.locator("[data-row-index]")).toHaveCount(3);
  await expect(table.locator(".opacity-50")).toHaveCount(0);

  await page.getByRole("tab", { name: "Style" }).click();
  const beforeHistory = await historyLength(page);
  await page.getByRole("switch", { name: "Totals row" }).click();
  expect(await historyLength(page)).toBe(beforeHistory + 1);

  const totalsRow = table.locator("[data-totals-row='true']");
  await expect(totalsRow).toBeVisible();
  await expect(table.locator(".opacity-50")).toHaveCount(0);
  await expect(totalsRow.locator("[data-col-id='d0']")).toHaveText("Total");
  const totalM0 = (await totalsRow.locator("[data-col-id='m0']").getAttribute("title"))!;
  expect(totalM0).toMatch(/\d/);
  await expect(scorecard.locator(`[title="${totalM0}"]`)).toBeVisible();

  await expect(totalsRow.locator("[aria-hidden='true']")).toHaveCount(0);
  const firstRowBarWidth = await table
    .locator("[data-row-index='0'] [aria-hidden='true'] > div")
    .first()
    .evaluate((el) => Number.parseFloat((el as HTMLElement).style.width));
  expect(firstRowBarWidth).toBe(100);

  await totalsRow.click();
  expect(await page.evaluate(() => Object.keys((window as unknown as W).__qc.ui.getState().filters))).toEqual([]);
  const beforeFirstRowText = await table.locator("[data-row-index='0']").textContent();
  await table.getByRole("columnheader", { name: /Country/ }).click();
  await expect.poll(() => table.locator("[data-row-index='0']").textContent()).not.toBe(beforeFirstRowText);
  expect(await totalsRow.locator("[data-col-id='m0']").getAttribute("title")).toBe(totalM0);

  await table.locator(".qc-card-title").click();
  await page.getByRole("tab", { name: "Data" }).click();
  await page.getByLabel("Row limit").fill("500");
  await table.getByRole("columnheader", { name: /Units/ }).click();
  await expect.poll(() => table.locator("[data-row-index]").count()).toBeGreaterThan(3);
  await expect(table.locator(".opacity-50")).toHaveCount(0);
  const tableBox = (await table.boundingBox())!;
  const footerBoxBefore = (await totalsRow.boundingBox())!;
  expect(footerBoxBefore.y + footerBoxBefore.height).toBeLessThanOrEqual(tableBox.y + tableBox.height + 2);
  await table.locator("[role='table']").evaluate((el) => {
    el.parentElement!.scrollTop = 200;
  });
  const footerBoxAfter = (await totalsRow.boundingBox())!;
  expect(Math.abs(footerBoxAfter.y - footerBoxBefore.y)).toBeLessThanOrEqual(2);

  const firstRow = table.locator("[data-row-index]").first();
  const dimension = firstRow.getByRole("cell").first();
  const metricCell = firstRow.getByRole("cell").nth(2);
  await expect(metricCell.locator("[aria-hidden='true']")).toHaveCount(1);
  await page.getByRole("tab", { name: "Style" }).click();
  const heatmap = page.getByRole("group", { name: /^Heatmap: / }).first();
  await heatmap.getByRole("checkbox").check();
  await expect(metricCell.locator("[aria-hidden='true']")).toHaveCount(0);

  const theme = await page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.theme);
  const cells = await metricCells(table);
  expect(cells.some((c) => c.background.join() === hexToRgb(theme.accent!).join())).toBe(true);
  expect(cells.some((c) => c.background.join() === hexToRgb(theme.surface!).join())).toBe(true);

  await heatmap.getByLabel("Scale").selectOption("three");
  await heatmap.getByRole("button", { name: "Middle colour: Warning" }).click();
  const diverging = await metricCells(table);
  expect(diverging.some((c) => c.background.join() === hexToRgb(theme.negative!).join())).toBe(true);
  expect(diverging.some((c) => c.background.join() === hexToRgb(theme.positive!).join())).toBe(true);

  for (const t of themes) {
    await page.evaluate((next) => (window as unknown as W).__qc.doc.getState().setTheme(next), t);
    await expect.poll(async () => {
      const painted = await metricCells(table);
      return painted.length > 0 && painted.every((c) => contrast(c.background, c.color) >= 4.5);
    }, { message: t.id }).toBe(true);
  }
  await page.evaluate((prev) => (window as unknown as W).__qc.doc.getState().setTheme(prev), theme);

  await heatmap.getByRole("checkbox").uncheck();
  await expect(metricCell.locator("[aria-hidden='true']")).toHaveCount(1);

  const addRule = page.getByRole("button", { name: "Add rule" });
  await addRule.click();
  const firstRule = page.getByRole("group", { name: "Rule 1", exact: true });
  await expect(metricCell).toHaveCSS("color", "rgb(21, 128, 61)");

  await addRule.click();
  const secondRule = page.getByRole("group", { name: "Rule 2", exact: true });
  await secondRule.getByLabel("Target").selectOption("row");
  await secondRule.getByRole("button", { name: "Text colour: Warning", exact: true }).click();
  await expect(dimension).toHaveCSS("color", "rgb(180, 83, 9)");
  await expect(metricCell).toHaveCSS("color", "rgb(21, 128, 61)");

  const grip = (await firstRule.getByRole("button", { name: "Reorder rule 1" }).boundingBox())!;
  const below = (await page.getByRole("group", { name: "Rule 2" }).boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, below.y + below.height - 10, { steps: 10 });
  await page.mouse.up();
  await expect(metricCell).toHaveCSS("color", "rgb(180, 83, 9)");

  await firstRule.getByLabel("Column").selectOption("d0");
  await firstRule.getByLabel("Condition").selectOption("startsWith");
  await firstRule.getByLabel("Value").fill("AP");
  await expect(dimension).toHaveText("APAC");
  await expect(metricCell).toHaveCSS("color", "rgb(180, 83, 9)");
  await firstRule.getByLabel("Value").fill("EM");
  await expect(metricCell).toHaveCSS("color", "rgb(21, 128, 61)");
  await firstRule.getByLabel("Value").fill("AP");
  await firstRule.getByRole("checkbox", { name: "Background colour" }).check();
  await firstRule.getByLabel("Background colour: custom colour").fill("#123456");
  await expect(dimension).toHaveCSS("background-color", "rgb(18, 52, 86)");

  await page.evaluate(() => {
    const store = (window as unknown as W).__qc.doc.getState();
    store.setTheme({ ...store.report.theme, warning: "#654321" });
  });
  await expect(metricCell).toHaveCSS("color", "rgb(101, 67, 33)");
  await expect(dimension).toHaveCSS("background-color", "rgb(18, 52, 86)");

  const dropdown = await add(page, /Dropdown/);
  await dropdown.getByRole("button", { name: /region: All/i }).click();
  await page.getByRole("option", { name: /EMEA/ }).click();
  await expect(table.locator(".opacity-50")).toHaveCount(0);
  await expect(scorecard.locator(".opacity-50")).toHaveCount(0);
  await expect.poll(() => totalsRow.locator("[data-col-id='m0']").getAttribute("title")).not.toBe(totalM0);
  const filteredTotalM0 = (await totalsRow.locator("[data-col-id='m0']").getAttribute("title"))!;
  await expect(scorecard.locator(`[title="${filteredTotalM0}"]`)).toBeVisible();
});

test("table comparison columns: modes, tooltips, semantic colours, and sorting by comparison column", async ({ page }) => {
  await page.clock.setSystemTime(new Date("2024-03-14T12:00:00Z"));
  await openReportWithCsv(page, {
    name: "regions.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      [
        "ordered,region,revenue",
        "2024-02-05,North,100",
        "2024-02-10,South,200",
        "2024-02-12,East,20",
        "2024-03-05,North,150",
        "2024-03-10,South,160",
        "2024-03-12,East,60",
        "2024-03-14,West,90",
      ].join("\n"),
    ),
  });
  const card = await add(page, /Table/);
  await expect(card.getByRole("table")).toBeVisible({ timeout: 20_000 });

  await choose(page, "Widget date range", "This month");
  await choose(page, "Comparison", "Previous period");

  const pctHeader = card.getByRole("columnheader", { name: /Δ %/ });
  await expect(pctHeader).toBeVisible();
  await expect(card.getByRole("columnheader", { name: /Previous/ })).toHaveCount(0);

  const row0Pct = card.locator('[data-row-index="0"] [data-col-id="m0_pct"]');
  const row1Pct = card.locator('[data-row-index="1"] [data-col-id="m0_pct"]');
  const row2Pct = card.locator('[data-row-index="2"] [data-col-id="m0_pct"]');
  const row3Pct = card.locator('[data-row-index="3"] [data-col-id="m0_pct"]');

  await expect(row0Pct).toHaveText("-20%");
  await expect(row0Pct).toHaveAttribute("data-tone", "negative");
  await expect(row0Pct).toHaveAttribute("title", "Current: 160\nPrevious: 200\nChange: -40\nChange %: -20%");
  await expect(row0Pct.locator("span")).toHaveCSS("color", "rgb(185, 28, 28)");
  await expect(row1Pct).toHaveText("+50%");
  await expect(row1Pct).toHaveAttribute("data-tone", "positive");
  await expect(row1Pct.locator("span")).toHaveCSS("color", "rgb(21, 128, 61)");
  await expect(row2Pct).toHaveText("—");
  await expect(row2Pct).toHaveAttribute("data-tone", "neutral");
  await expect(row3Pct).toHaveText("+200%");

  await choose(page, "Comparison columns", "Previous + Δ %");
  await expect(card.getByRole("columnheader", { name: /Previous/ })).toBeVisible();
  const row0Prev = card.locator('[data-row-index="0"] [data-col-id="m0_prev"]');
  await expect(row0Prev).toHaveText("200");
  await expect(row0Prev).toHaveAttribute("title", "Current: 160\nPrevious: 200\nChange: -40\nChange %: -20%");

  await choose(page, "Comparison columns", "Δ + Δ %");
  await expect(card.getByRole("columnheader", { name: /Previous/ })).toHaveCount(0);
  await expect(card.getByRole("columnheader", { name: /· Δ$/ })).toBeVisible();
  await expect(card.locator('[data-row-index="0"] [data-col-id="m0_delta"]')).toHaveText("-40");
  await expect(card.locator('[data-row-index="0"] [data-col-id="m0_delta"]')).toHaveAttribute("data-tone", "negative");

  const limitInput = page.getByLabel("Row limit");
  await limitInput.fill("2");
  await limitInput.blur();
  await expect(card.locator("[data-row-index]")).toHaveCount(2);

  await pctHeader.click();
  await expect(pctHeader).toHaveAttribute("aria-sort", "descending");
  await expect(card.locator('[data-row-index="0"] [role="cell"]').first()).toHaveText("East");
  await expect(card.locator('[data-row-index="0"] [data-col-id="m0_pct"]')).toHaveText("+200%");
  await expect(card.locator('[data-row-index="1"] [role="cell"]').first()).toHaveText("North");
  await expect(card.locator('[data-row-index="1"] [data-col-id="m0_pct"]')).toHaveText("+50%");

  await page.getByRole("button", { name: "View", exact: true }).click();
  await expect(card.getByRole("table")).toBeVisible();
  await card.getByRole("columnheader", { name: /· Δ$/ }).click();
  await expect(card.locator('[data-row-index="0"] [role="cell"]').first()).toHaveText("North");
  await expect(card.locator('[data-row-index="0"] [data-col-id="m0_delta"]')).toHaveText("+50");
  await expect(card.locator('[data-row-index="1"] [role="cell"]').first()).toHaveText("East");
  await expect(card.locator('[data-row-index="1"] [data-col-id="m0_delta"]')).toHaveText("+40");

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await card.click();
  await choose(page, "Widget date range", "All time");
  await expect(card.getByTestId("table-comparison-note")).toHaveText("Needs a date range");
  await expect(card.getByRole("columnheader", { name: /Δ %/ })).toHaveCount(0);
});
