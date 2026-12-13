import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, TINY_SAMPLE_CSV } from "./sampleCsv";

type SortSpec = { column: string; dir: "asc" | "desc" };
type WidgetState = { id: string; type: string; query: { sort: SortSpec[] } };

const widgets = (page: Page): Promise<WidgetState[]> =>
  page.evaluate(() => window.__qc.doc.getState().report.pages[0]!.widgets as unknown as WidgetState[]);

const historyLength = (page: Page): Promise<number> =>
  page.evaluate(() => window.__qc.doc.getState().history.past.length);

async function addChart(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

test("non-table charts use the sort list UI and respect per-chart sort caps", async ({ page }) => {
  await openReportWithCsv(page, TINY_SAMPLE_CSV);

  await addChart(page, /Bar chart/);
  await expect.poll(async () => (await widgets(page))[0]?.type).toBe("bar");
  await expect(page.getByRole("button", { name: "Sort by", exact: true })).toHaveCount(0);

  const sortList = page.getByRole("list", { name: "Sort columns" });
  await expect(sortList).toBeVisible();
  await expect(sortList.getByRole("combobox", { name: "Sort column 1" })).toBeVisible();
  await expect(sortList.getByRole("button", { name: "Sort direction 1" })).toHaveText("Desc");

  await page.getByRole("button", { name: "Add metric", exact: true }).click();
  await page.getByRole("listbox").getByRole("option", { name: /revenue/i }).first().click();

  const addSort = page.getByRole("button", { name: "Add sort", exact: true });
  await expect(addSort).toBeVisible();
  const beforeAdd = await historyLength(page);
  await addSort.click();
  await page.getByRole("listbox").getByRole("option").first().click();
  await expect.poll(async () => (await widgets(page))[0]!.query.sort).toEqual([
    { column: "m0", dir: "desc" },
    { column: "d0", dir: "asc" },
  ]);
  expect(await historyLength(page)).toBe(beforeAdd + 1);
  await expect(addSort).toHaveCount(0);

  const beforeMove = await historyLength(page);
  await sortList.getByRole("button", { name: "Reorder sort 2" }).press("ArrowUp");
  await expect.poll(async () => (await widgets(page))[0]!.query.sort).toEqual([
    { column: "d0", dir: "asc" },
    { column: "m0", dir: "desc" },
  ]);
  expect(await historyLength(page)).toBe(beforeMove + 1);

  const beforeDir = await historyLength(page);
  await sortList.getByRole("button", { name: "Sort direction 1" }).click();
  await expect.poll(async () => (await widgets(page))[0]!.query.sort).toEqual([
    { column: "d0", dir: "desc" },
    { column: "m0", dir: "desc" },
  ]);
  expect(await historyLength(page)).toBe(beforeDir + 1);

  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await widgets(page))[0]!.query.sort).toEqual([
    { column: "d0", dir: "asc" },
    { column: "m0", dir: "desc" },
  ]);

  await sortList.getByRole("button", { name: "Remove sort 2" }).click();
  await expect(addSort).toBeVisible();
  await sortList.getByRole("button", { name: "Remove sort 1" }).click();
  await expect(page.getByText("Default order")).toBeVisible();
  await expect(addSort).toBeVisible();

  await addSort.click();
  await page.getByRole("listbox").getByRole("option", { name: /revenue/i }).first().click();
  await expect.poll(async () => (await widgets(page))[0]!.query.sort).toEqual([{ column: "m1", dir: "desc" }]);

  await addChart(page, /Waterfall/);
  await expect.poll(async () => (await widgets(page))[1]?.type).toBe("waterfall");
  await expect(sortList.getByRole("combobox", { name: "Sort column 1" })).toBeVisible();
  await expect(addSort).toHaveCount(0);

  await sortList.getByRole("button", { name: "Remove sort 1" }).click();
  await expect(page.getByText("Default order")).toBeVisible();
  await expect(addSort).toBeVisible();
  await addSort.click();
  await page.getByRole("listbox").getByRole("option").first().click();
  await expect.poll(async () => (await widgets(page))[1]!.query.sort).toEqual([{ column: "d0", dir: "asc" }]);
  await expect(addSort).toHaveCount(0);
});
