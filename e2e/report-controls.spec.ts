import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, type CsvUpload } from "./sampleCsv";

const REGIONS_CSV: CsvUpload = {
  name: "regions.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("region,revenue\nNorth,100\nSouth,200\nEast,300\n"),
};

type Layout = { x: number; y: number; w: number; h: number };
type StoredWidget = { id: string; type?: string; layout: Layout; reportControl?: true; hiddenPageIds?: string[] };
type Qc = {
  doc: {
    getState(): {
      report: { pages: { id: string; widgets: StoredWidget[] }[] };
      history: { past: unknown[] };
      applyLayouts(pageId: string, layouts: Record<string, Layout>): void;
    };
  };
};
type W = { __qc: Qc };

const historyLen = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.doc.getState().history.past.length);
const storedWidget = (page: Page, id: string) =>
  page.evaluate((wid) => (window as unknown as W).__qc.doc.getState().report.pages.flatMap((p) => p.widgets).find((w) => w.id === wid)!, id);

async function addWidget(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

async function tableAndDropdown(page: Page): Promise<string> {
  await openReportWithCsv(page, REGIONS_CSV);
  await addWidget(page, /Table/);
  await expect(page.getByRole("table").getByText("South", { exact: true })).toBeVisible({ timeout: 20_000 });
  await addWidget(page, /Dropdown/);
  await expect.poll(() => page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.pages[0]!.widgets.length)).toBe(2);
  return page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.pages[0]!.widgets.find((w) => w.type === "dropdown")!.id);
}

const cell = (page: Page, id: string) => page.locator(`.qc-page [data-widget-id="${id}"]`);

test("Show on every page draws the control on every page's canvas, where it filters that page", async ({ page }) => {
  const ddId = await tableAndDropdown(page);
  const table = page.getByRole("table");

  await cell(page, ddId).click({ position: { x: 8, y: 8 } });
  const toggle = page.getByRole("switch", { name: "Show on every page" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  const before = await historyLen(page);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(await historyLen(page)).toBe(before + 1);
  await expect(cell(page, ddId).getByTestId("shared-badge")).toBeVisible();
  const usual = (await storedWidget(page, ddId)).layout;

  await page.getByRole("button", { name: "Add page" }).click();
  await expect(page.getByRole("tab", { name: "Page 2" })).toHaveAttribute("aria-selected", "true");
  await expect(cell(page, ddId)).toBeVisible();
  await expect(cell(page, ddId)).toHaveAttribute("data-dimmed", "true");
  await addWidget(page, /Table/);
  await expect(table.getByText("South", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(cell(page, ddId)).not.toHaveAttribute("data-dimmed", "true");
  expect((await storedWidget(page, ddId)).layout).toEqual(usual);

  await page.getByRole("button", { name: "View", exact: true }).click();
  await cell(page, ddId).getByRole("button", { name: /region: All/i }).click();
  await page.getByRole("option", { name: /^North/ }).click();
  await page.keyboard.press("Escape");
  await expect(table.getByText("South", { exact: true })).toHaveCount(0);
  await expect(table.getByText("North", { exact: true })).toBeVisible();
  await expect(cell(page, ddId).getByTestId("shared-badge")).toHaveCount(0);
  await page.getByRole("tab", { name: "Page 1" }).click();
  await expect(cell(page, ddId).getByRole("button", { name: /region: North/i })).toBeVisible();
  await expect(table.getByText("South", { exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await cell(page, ddId).click({ button: "right", position: { x: 8, y: 8 } });
  await page.getByTestId("widget-menu").getByRole("menuitem", { name: "Hide on this page" }).click();
  await expect(cell(page, ddId)).toHaveCount(0);
  await page.getByRole("tab", { name: "Page 2" }).click();
  await cell(page, ddId).click({ position: { x: 8, y: 8 } });
  const chips = page.getByRole("group", { name: "Pages this control shows on" });
  await expect(chips.getByRole("button", { name: "Page 1" })).toHaveAttribute("aria-pressed", "false");
  await expect(chips.getByRole("button", { name: "Page 2" })).toBeDisabled();
  await chips.getByRole("button", { name: "Page 1" }).click();
  await page.getByRole("tab", { name: "Page 1" }).click();
  await expect(cell(page, ddId)).toBeVisible();
});

test("where a page's own widget takes the usual spot, the control sits elsewhere without moving it; turning it off keeps it on the edited page", async ({ page }) => {
  const ddId = await tableAndDropdown(page);
  const usual = (await storedWidget(page, ddId)).layout;

  await page.getByRole("button", { name: "Add page" }).click();
  await addWidget(page, /Table/);
  await expect(page.getByRole("table").getByText("South", { exact: true })).toBeVisible({ timeout: 20_000 });
  const page2 = await page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.pages[1]!);
  const tableId = page2.widgets[0]!.id;
  await page.evaluate(
    ([pid, tid, l]) => (window as unknown as W).__qc.doc.getState().applyLayouts(pid, { [tid]: { x: l.x, y: l.y, w: l.w, h: 8 } }),
    [page2.id, tableId, usual] as const,
  );
  const tableLayout = (await storedWidget(page, tableId)).layout;

  await page.getByRole("tab", { name: "Page 1" }).click();
  await cell(page, ddId).click({ position: { x: 8, y: 8 } });
  await page.getByRole("switch", { name: "Show on every page" }).click();

  await page.getByRole("tab", { name: "Page 2" }).click();
  await expect(cell(page, ddId)).toBeVisible();
  expect((await storedWidget(page, tableId)).layout).toEqual(tableLayout);
  await expect
    .poll(async () => {
      const t = (await cell(page, tableId).boundingBox())!;
      const d = (await cell(page, ddId).boundingBox())!;
      return d.x >= t.x + t.width || d.x + d.width <= t.x || d.y >= t.y + t.height || d.y + d.height <= t.y;
    })
    .toBe(true);
  await cell(page, ddId).click({ position: { x: 8, y: 8 } });
  await expect(page.getByText(/usual spot is taken on this page/)).toBeVisible();

  const before = await historyLen(page);
  await cell(page, ddId).click({ button: "right", position: { x: 8, y: 8 } });
  await page.getByTestId("widget-menu").getByRole("menuitem", { name: "Show on this page only" }).click();
  expect(await historyLen(page)).toBe(before + 1);
  const after = await storedWidget(page, ddId);
  expect(after.reportControl).toBeUndefined();
  expect(after.layout).not.toEqual(usual);
  await expect(cell(page, ddId)).toBeVisible();
  await page.getByRole("tab", { name: "Page 1" }).click();
  await expect(cell(page, ddId)).toHaveCount(0);
});
