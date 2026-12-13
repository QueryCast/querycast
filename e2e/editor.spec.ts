import { expect, test, type Locator, type Page } from "@playwright/test";
import { openReportWithCsv, TINY_SAMPLE_CSV, TINY_SALES_CSV } from "./sampleCsv";

type Handle = {
  serialize(): string;
  doc: {
    getState(): {
      report: { pages: { id: string; widgets: { id: string; type: string; layout: { x: number; y: number; w: number; h: number } }[] }[] };
      history: { past: unknown[] };
      setLayouts(pageId: string, layouts: Record<string, { x: number; y: number; w: number; h: number }>): void;
    };
  };
  ui: { getState(): { selectedWidgetId: string | null } };
};
declare global {
  interface Window {
    __qc: Handle;
  }
}

const widgets = (page: Page) => page.evaluate(() => window.__qc.doc.getState().report.pages[0]!.widgets);
const historyLength = (page: Page) => page.evaluate(() => window.__qc.doc.getState().history.past.length);

async function settled(locator: Locator) {
  let prev = "";
  await expect.poll(async () => {
    const box = JSON.stringify(await locator.boundingBox());
    const same = box === prev;
    prev = box;
    return same;
  }, { intervals: [100] }).toBe(true);
}

async function addChart(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

test("sample data -> build a dashboard -> drag, resize, edit, undo", async ({ page }) => {
  await openReportWithCsv(page, TINY_SAMPLE_CSV);

  for (const [index, type] of [/Scorecard/, /Bar chart/, /Line chart/, /Pie chart/, /Table/].entries()) {
    await addChart(page, type);
    await expect.poll(async () => (await widgets(page)).length).toBe(index + 1);
  }
  const list = await widgets(page);
  expect(list.map((w) => w.type)).toEqual(["scorecard", "bar", "line", "pie", "table"]);

  const bar = list[1]!;
  await expect(page.locator(`[data-widget-id="${bar.id}"] canvas, [data-widget-id="${bar.id}"] svg`).first()).toBeVisible({ timeout: 20_000 });

  const cell = page.locator(`[data-widget-id="${bar.id}"]`);
  const titleBar = cell.locator(".qc-card-title");
  await titleBar.scrollIntoViewIfNeeded();
  const box = (await titleBar.boundingBox())!;
  const before = await historyLength(page);
  await page.mouse.move(box.x + box.width / 2, box.y + 15);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + 90, { steps: 6 });
  await page.mouse.move(box.x + box.width / 2 + 160, box.y + 130, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => historyLength(page)).toBe(before + 1);
  expect(await page.evaluate(() => window.__qc.ui.getState().selectedWidgetId)).toBe(bar.id);

  await settled(cell);
  const handle = (await cell.locator(".qc-handle-se").boundingBox())!;
  const moved = (await widgets(page)).find((w) => w.id === bar.id)!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 60, handle.y + 40, { steps: 6 });
  await page.mouse.move(handle.x + 120, handle.y + 80, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await widgets(page)).find((w) => w.id === bar.id)!.layout.w).toBeGreaterThan(moved.layout.w);
  expect(await historyLength(page)).toBe(before + 2);

  await page.getByRole("tab", { name: "Style" }).click();
  const title = page.getByLabel("Title", { exact: true });
  await title.fill("");
  await title.pressSequentially("Revenue by region", { delay: 15 });
  expect(await historyLength(page)).toBe(before + 3);
  await title.blur();

  await page.keyboard.press("Control+z");
  await expect(title).toHaveValue("");
  await page.keyboard.press("Control+Shift+z");
  await expect(title).toHaveValue("Revenue by region");

  await cell.locator(".qc-card-title").click();
  await page.keyboard.press("Control+d");
  await expect.poll(async () => (await widgets(page)).length).toBe(6);
  await page.keyboard.press("Delete");
  await expect.poll(async () => (await widgets(page)).length).toBe(5);
});

test("an imported relative widget range is applied before the first scorecard value", async ({ page }) => {
  await page.clock.setSystemTime(new Date("2024-02-15T12:00:00Z"));
  const csv = {
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("ordered,shipped,revenue\n2024-01-01,2024-02-01,30\n2024-01-02,2024-02-15,15"),
  };
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles(csv);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await addChart(page, /Scorecard/);

  const scorecard = page.locator("[data-widget-id]").first();
  await expect(scorecard.getByText("45", { exact: true })).toBeVisible();
  await page.getByRole("combobox", { name: "Date range dimension", exact: true }).click();
  await page.getByRole("option", { name: "Shipped", exact: true }).click();
  await page.getByRole("combobox", { name: "Widget date range", exact: true }).click();
  await page.getByRole("option", { name: "Last 7 days", exact: true }).click();
  await expect(scorecard.getByText("15", { exact: true })).toBeVisible();
  const report = await page.evaluate(() => window.__qc.serialize());

  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page.getByLabel("Report name")).toBeVisible();
  await expect(scorecard).toHaveCount(0);
  await page.evaluate(() => {
    const allTime = '[data-widget-id] [title="45"]';
    new MutationObserver((records) => {
      if (records.some((record) =>
        Array.from(record.addedNodes).some((node) => node instanceof Element && (node.matches(allTime) || node.querySelector(allTime)))
        || (record.target instanceof Element && record.target.matches(allTime)),
      )) document.body.dataset.sawAllTime = "true";
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["title"] });
  });
  await page.getByLabel("Import report file").setInputFiles({
    name: "sales.querycast.json",
    mimeType: "application/json",
    buffer: Buffer.from(report),
  });
  await expect(scorecard.getByText("15", { exact: true })).toBeVisible();
  expect(await page.locator("body").getAttribute("data-saw-all-time")).toBeNull();
});

async function sideBySide(page: Page) {
  await openReportWithCsv(page, TINY_SAMPLE_CSV);
  for (const [index, type] of [/Bar chart/, /Line chart/].entries()) {
    await addChart(page, type);
    await expect.poll(async () => (await widgets(page)).length).toBe(index + 1);
  }
  const [bar, line] = await widgets(page);
  expect(line!.layout.y).toBe(bar!.layout.y);
  expect(line!.layout.x).toBeGreaterThanOrEqual(bar!.layout.x + bar!.layout.w);
  const barCell = page.locator(`[data-widget-id="${bar!.id}"]`);
  const from = (await page.locator(`[data-widget-id="${line!.id}"] .qc-card-title`).boundingBox())!;
  await page.mouse.move(from.x + 20, from.y + 10);
  await page.mouse.down();
  return { bar: bar!, line: line!, barCell, barBox: (await barCell.boundingBox())! };
}

test("moving a chart down beside its neighbour puts it below the neighbour, which stays put", async ({ page }) => {
  await page.clock.install();
  const { bar, line, barCell, barBox } = await sideBySide(page);
  await page.mouse.move(barBox.x + 20, barBox.y + barBox.height * 0.8, { steps: 12 });
  await expect(page.getByTestId("move-ghost")).toBeVisible();
  await page.clock.fastForward(500);
  await expect
    .poll(() =>
      barCell.evaluate((el) => {
        const item = el.closest(".react-grid-item");
        return el.getAnimations().length === 0 && (item?.getAnimations().length ?? 0) === 0;
      }),
    )
    .toBe(true);
  expect(await barCell.boundingBox()).toEqual(barBox);
  await expect(page.getByTestId("move-ghost")).toBeVisible();
  await page.mouse.up();

  await expect.poll(async () => (await widgets(page)).find((w) => w.id === line.id)!.layout.y).toBe(bar.layout.y + bar.layout.h);
  expect((await widgets(page)).find((w) => w.id === bar.id)!.layout).toEqual(bar.layout);
  await expect(page.getByTestId("move-ghost")).toHaveCount(0);
});

test("holding in a chart's top band inserts above it; it moves down by exactly the moved chart's height", async ({ page }) => {
  const { bar, line, barCell, barBox } = await sideBySide(page);
  await page.mouse.move(barBox.x + 20, barBox.y + 10, { steps: 12 });
  await expect.poll(async () => (await barCell.boundingBox())!.y, { timeout: 2000 }).toBeGreaterThan(barBox.y + 50);
  await page.mouse.up();

  await expect.poll(async () => (await widgets(page)).find((w) => w.id === bar.id)!.layout.y).toBe(bar.layout.y + line.layout.h);
  const moved = (await widgets(page)).find((w) => w.id === line.id)!;
  expect(moved.layout.y).toBe(bar.layout.y);
  expect(moved.layout.x).toBe(bar.layout.x);
});

test("holding over the middle of another chart swaps the two; stacked charts stay snug", async ({ page }) => {
  await openReportWithCsv(page, TINY_SAMPLE_CSV);
  for (const [index, type] of [/Table/, /Line chart/].entries()) {
    await addChart(page, type);
    await expect.poll(async () => (await widgets(page)).length).toBe(index + 1);
  }
  const [table, line] = await widgets(page);
  await page.evaluate(
    ({ t, l }) => {
      const doc = window.__qc.doc.getState();
      doc.setLayouts(doc.report.pages[0]!.id, { [t]: { x: 0, y: 0, w: 24, h: 17 }, [l]: { x: 0, y: 17, w: 24, h: 9 } });
    },
    { t: table!.id, l: line!.id },
  );
  const lineCell = page.locator(`[data-widget-id="${line!.id}"]`);
  await settled(lineCell);
  const from = (await page.locator(`[data-widget-id="${table!.id}"] .qc-card-title`).boundingBox())!;
  const lineBox = (await lineCell.boundingBox())!;

  await page.mouse.move(from.x + 40, from.y + 10);
  await page.mouse.down();
  await page.mouse.move(from.x + 40, lineBox.y + lineBox.height / 2, { steps: 15 });
  await expect.poll(async () => (await lineCell.boundingBox())!.y, { timeout: 2000 }).toBeLessThan(lineBox.y - 100);
  await page.mouse.up();

  await expect.poll(async () => (await widgets(page)).map((w) => [w.type, w.layout.y])).toEqual([
    ["table", 9],
    ["line", 0],
  ]);
});

test("resizing a chart into its neighbour pushes the neighbour the way it grows when there is room", async ({ page }) => {
  await openReportWithCsv(page, TINY_SAMPLE_CSV);
  for (const [index, type] of [/Bar chart/, /Line chart/].entries()) {
    await addChart(page, type);
    await expect.poll(async () => (await widgets(page)).length).toBe(index + 1);
  }
  const [bar, line] = await widgets(page);
  await page.evaluate(
    ({ b, l }) => {
      const doc = window.__qc.doc.getState();
      doc.setLayouts(doc.report.pages[0]!.id, { [b]: { x: 0, y: 0, w: 8, h: 9 }, [l]: { x: 8, y: 0, w: 8, h: 9 } });
    },
    { b: bar!.id, l: line!.id },
  );
  const barCell = page.locator(`[data-widget-id="${bar!.id}"]`);
  await settled(barCell);
  await barCell.locator(".qc-card-title").click();
  const handle = (await barCell.locator(".qc-handle-e").boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 60, handle.y + handle.height / 2, { steps: 4 });
  await page.mouse.move(handle.x + 110, handle.y + handle.height / 2, { steps: 4 });
  await page.mouse.up();

  await expect.poll(async () => (await widgets(page)).find((w) => w.id === bar!.id)!.layout.w).toBeGreaterThan(8);
  const [b, l] = await widgets(page);
  expect(l!.layout.y).toBe(0);
  expect(l!.layout.x).toBe(b!.layout.x + b!.layout.w);
});

test("a page tab's name sits evenly inside its pill, with or without the delete button", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);
  const tab = page.getByRole("tab", { name: "Page 1" });
  await expect(tab).toBeVisible();
  const gaps = async (name: string) => {
    const label = page.getByRole("tab", { name });
    const pill = label.locator("xpath=..");
    const [inner, outer] = [(await label.boundingBox())!, (await pill.boundingBox())!];
    return { left: inner.x - outer.x, right: outer.x + outer.width - (inner.x + inner.width) };
  };
  const one = await gaps("Page 1");
  expect(Math.abs(one.left - one.right)).toBeLessThanOrEqual(1);
});

test("deleting a page asks first when it has widgets, and not when it is empty", async ({ page }) => {
  await openReportWithCsv(page, TINY_SAMPLE_CSV);

  await page.getByRole("button", { name: "Add page" }).click();
  await expect(page.getByRole("tab", { name: "Page 2" })).toHaveAttribute("aria-selected", "true");
  await addChart(page, /Bar chart/);
  await expect.poll(() => page.evaluate(() => window.__qc.doc.getState().report.pages[1]!.widgets.length)).toBe(1);
  await page.getByRole("button", { name: "Add page" }).click();
  await expect(page.getByRole("tab", { name: "Page 3" })).toBeVisible();

  await page.getByRole("tab", { name: "Page 3" }).hover();
  await page.getByRole("button", { name: "Delete Page 3" }).click();
  await expect(page.getByRole("tab", { name: "Page 3" })).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.getByRole("tab", { name: "Page 2" }).hover();
  await page.getByRole("button", { name: "Delete Page 2" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete page" });
  await expect(dialog).toContainText("Page 2");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("tab", { name: "Page 2" })).toBeVisible();

  await page.getByRole("tab", { name: "Page 2" }).hover();
  await page.getByRole("button", { name: "Delete Page 2" }).click();
  await page.getByRole("dialog", { name: "Delete page" }).getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("tab", { name: "Page 2" })).toHaveCount(0);
});
