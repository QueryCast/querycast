import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";


type Box = { x: number; y: number; width: number; height: number };
type Qc = {
  doc: {
    getState(): {
      report: { layout?: { width: string }; pages: { id: string; widgets: { id: string; type: string; layout: unknown }[] }[] };
      history: { past: unknown[] };
      setLayouts(pageId: string, layouts: Record<string, { x: number; y: number; w: number; h: number }>): void;
    };
  };
};
const state = <T>(page: Page, read: (s: ReturnType<Qc["doc"]["getState"]>) => T): Promise<T> =>
  page.evaluate(
    (src) => new Function("s", `return (${src})(s)`)((window as unknown as { __qc: Qc }).__qc.doc.getState()) as unknown,
    read.toString(),
  ) as Promise<T>;

async function buildDashboard(page: Page, info: TestInfo) {
  const csv = info.outputPath("sales.csv");
  await mkdir(dirname(csv), { recursive: true });
  const regions = ["APAC", "EMEA", "Americas", "LATAM"];
  const categories = ["Hardware", "Software", "Services"];
  const rows = Array.from({ length: 12 }, (_, i) => {
    const month = String((i % 12) + 1).padStart(2, "0");
    const day = String((i % 27) + 1).padStart(2, "0");
    return `${regions[i % regions.length]},${categories[i % categories.length]},${20 + ((i * 7) % 90)},${1 + (i % 9)},2024-${month}-${day}`;
  });
  await writeFile(csv, ["region,category,revenue,units,ordered", ...rows].join("\n"));

  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles(csv);
  const close = page.getByRole("button", { name: "Close", exact: true });
  await expect(close).toBeVisible({ timeout: 30_000 });
  await close.click();

  for (const [i, name] of [/Dropdown/, /Scorecard/, /Scorecard/, /Scorecard/, /Bar chart/, /Line chart/, /Pie chart/, /Table/].entries()) {
    await page.getByRole("button", { name: "Add", exact: true }).first().click();
    await page.getByRole("option", { name }).click();
    await expect.poll(() => state(page, (s) => s.report.pages[0]!.widgets.length)).toBe(i + 1);
  }

  await page.evaluate(() => {
    const store = (window as unknown as { __qc: Qc }).__qc.doc.getState();
    const [dropdown, a, b, c, bar, line, pie, table] = store.report.pages[0]!.widgets.map((w) => w.id) as [string, string, string, string, string, string, string, string];
    store.setLayouts(store.report.pages[0]!.id, {
      [dropdown]: { x: 0, y: 0, w: 8, h: 2 },
      [a]: { x: 0, y: 2, w: 8, h: 4 },
      [b]: { x: 8, y: 2, w: 8, h: 4 },
      [c]: { x: 16, y: 2, w: 8, h: 4 },
      [bar]: { x: 0, y: 6, w: 12, h: 9 },
      [line]: { x: 12, y: 6, w: 12, h: 9 },
      [pie]: { x: 0, y: 15, w: 8, h: 9 },
      [table]: { x: 8, y: 15, w: 16, h: 9 },
    });
  });
  await page.keyboard.press("Escape");
}

const cells = (page: Page) => page.locator("[data-widget-id]");

async function boxes(page: Page): Promise<Box[]> {
  const out: Box[] = [];
  for (const cell of await cells(page).all()) {
    const box = await cell.boundingBox();
    if (box) out.push(box);
  }
  return out;
}

const intersects = (a: Box, b: Box) => a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5;

async function noOverlap(page: Page) {
  const all = await boxes(page);
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (intersects(all[i]!, all[j]!)) return false;
  return true;
}

const noHorizontalScroll = (canvas: Locator) => canvas.evaluate((el) => el.scrollWidth <= el.clientWidth);

async function settle(page: Page) {
  await expect(page.locator("[data-widget-id] canvas").first()).toBeVisible();
  await expect(page.locator("[data-widget-id] .opacity-50")).toHaveCount(0);
}

async function enterViewMode(page: Page) {
  await page.getByRole("button", { name: "View", exact: true }).click();
  await expect(page.locator("aside")).toHaveCount(0);
}

const pageEl = (page: Page) => page.locator(".qc-page");
const canvasEl = (page: Page) => page.locator(".qc-canvas");

test("view mode: capped and centred on ultrawide, reflows on medium and narrow windows", async ({ page }, info) => {
  await page.setViewportSize({ width: 1480, height: 1100 });
  await buildDashboard(page, info);
  const savedLayouts = () => state(page, (s) => JSON.stringify(s.report.pages[0]!.widgets.map((w) => w.layout)));
  const saved = await savedLayouts();
  await enterViewMode(page);
  expect(await cells(page).count()).toBe(8);

  await page.setViewportSize({ width: 2560, height: 1300 });
  await expect(pageEl(page)).toHaveAttribute("data-bp", "wide");
  await settle(page);
  const wide = (await pageEl(page).boundingBox())!;
  // offsetWidth, not clientWidth: the scrollbar track is reserved on both sides, so the page is centred in the whole
  // canvas box (and on the same axis as the header / filter bar above it).
  const canvasWidth = await canvasEl(page).evaluate((el) => (el as HTMLElement).offsetWidth);
  expect(wide.width).toBe(1200);
  expect(Math.abs(wide.x - (canvasWidth - wide.width - wide.x))).toBeLessThanOrEqual(1);
  expect(await noOverlap(page)).toBe(true);
  const [bar, line] = (await boxes(page)).slice(4, 6) as [Box, Box];
  expect(Math.abs(bar.y - line.y)).toBeLessThan(2);
  expect(line.x).toBeGreaterThan(bar.x + bar.width - 1);

  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(pageEl(page)).toHaveAttribute("data-bp", "wide");
  await expect.poll(async () => (await pageEl(page).boundingBox())!.width).toBe(1200);
  await settle(page);

  await page.setViewportSize({ width: 900, height: 1000 });
  await expect(pageEl(page)).toHaveAttribute("data-bp", "medium");
  await settle(page);
  await expect.poll(() => noHorizontalScroll(canvasEl(page))).toBe(true);
  await expect.poll(() => noOverlap(page)).toBe(true);
  const mediumPage = (await pageEl(page).boundingBox())!;
  const mediumBoxes = await boxes(page);
  const mediumBar = mediumBoxes[4]!;
  const mediumLine = mediumBoxes[5]!;
  expect(mediumBar.width).toBeGreaterThan(mediumPage.width - 60); // full width minus the 24 px padding either side
  expect(mediumLine.y).toBeGreaterThan(mediumBar.y + mediumBar.height - 1);
  for (const b of mediumBoxes) {
    expect(b.x).toBeGreaterThanOrEqual(mediumPage.x);
    expect(b.x + b.width).toBeLessThanOrEqual(mediumPage.x + mediumPage.width + 0.5);
  }

  await page.setViewportSize({ width: 400, height: 900 });
  await expect(pageEl(page)).toHaveAttribute("data-bp", "narrow");
  await settle(page);
  await expect.poll(() => noHorizontalScroll(canvasEl(page))).toBe(true);
  await expect.poll(() => noOverlap(page)).toBe(true);
  const [dropdown, s1, s2, ...stacked] = await boxes(page);
  expect(Math.abs(s1!.y - s2!.y)).toBeLessThan(1);
  expect(s2!.x).toBeGreaterThan(s1!.x + s1!.width - 1);
  const column = [dropdown!, ...stacked];
  expect(new Set(column.map((b) => Math.round(b.x))).size).toBe(1);
  expect(new Set(column.map((b) => Math.round(b.width))).size).toBe(1);
  for (let i = 1; i < column.length; i++) expect(column[i]!.y).toBeGreaterThan(column[i - 1]!.y);
  expect(column[0]!.width).toBeGreaterThan(300);
  await page.setViewportSize({ width: 400, height: 2600 });
  await settle(page);

  expect(await savedLayouts()).toBe(saved);
});

test("report setting: Full width spans the window at 2560, one undo step", async ({ page }, info) => {
  await page.setViewportSize({ width: 2560, height: 1300 });
  await buildDashboard(page, info);
  await settle(page);
  const canvasWidth = await canvasEl(page).evaluate((el) => el.clientWidth);

  await expect.poll(async () => (await pageEl(page).boundingBox())!.width).toBe(1200);

  const steps = await state(page, (s) => s.history.past.length);
  await page.getByRole("radio", { name: "Full width" }).click();
  await expect.poll(async () => (await pageEl(page).boundingBox())!.width).toBe(canvasWidth);
  await expect(pageEl(page)).toHaveAttribute("data-page-width", "full");
  expect(await state(page, (s) => s.history.past.length)).toBe(steps + 1);
  expect(await state(page, (s) => s.report.layout)).toEqual({ width: "full" });
  expect(await noOverlap(page)).toBe(true);
  await settle(page);

  expect(await page.evaluate(() => (window as unknown as { __qc: { serialize(): string } }).__qc.serialize())).toContain('"layout": {\n    "width": "full"\n  }');
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await pageEl(page).boundingBox())!.width).toBe(1200);
  expect(await state(page, (s) => s.report.layout)).toBeUndefined();
  await expect(page.getByRole("radio", { name: "Fixed" })).toHaveAttribute("aria-checked", "true");

  await page.getByRole("radio", { name: "Full width" }).click();
  await enterViewMode(page);
  const viewWidth = await canvasEl(page).evaluate((el) => el.clientWidth);
  await expect.poll(async () => (await pageEl(page).boundingBox())!.width).toBe(viewWidth);
});

test("edit mode: below the wide breakpoint the layout is read-only and says so; Desktop/Tablet/Mobile preview", async ({ page }, info) => {
  await page.setViewportSize({ width: 1480, height: 1100 });
  await buildDashboard(page, info);
  await settle(page);
  const notice = page.getByTestId("layout-locked");
  await expect(notice).toHaveCount(0);
  await expect(pageEl(page)).toHaveAttribute("data-bp", "wide");

  await page.getByRole("radio", { name: "Tablet" }).click();
  await expect(pageEl(page)).toHaveAttribute("data-bp", "medium");
  await expect(notice).toHaveAttribute("title", "Previewing the responsive layout. Switch to Desktop to edit the layout");
  await settle(page);
  const frame = (await page.locator(".qc-frame").boundingBox())!;
  expect(Math.round(frame.width)).toBe(768);
  expect(await noOverlap(page)).toBe(true);

  const before = await state(page, (s) => ({ steps: s.history.past.length, layouts: JSON.stringify(s.report.pages[0]!.widgets.map((w) => w.layout)) }));
  const target = cells(page).nth(4).locator(".qc-card-title");
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + 120, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("ArrowRight");
  await expect(cells(page).nth(4).locator(".qc-handle-se")).toBeHidden();
  expect(await state(page, (s) => ({ steps: s.history.past.length, layouts: JSON.stringify(s.report.pages[0]!.widgets.map((w) => w.layout)) }))).toEqual(before);

  await page.getByRole("radio", { name: "Mobile" }).click();
  await expect(pageEl(page)).toHaveAttribute("data-bp", "narrow");
  await settle(page);

  await page.getByRole("radio", { name: "Desktop" }).click();
  await expect(pageEl(page)).toHaveAttribute("data-bp", "wide");
  await expect(notice).toHaveCount(0);
  expect((await state(page, (s) => ({ steps: s.history.past.length, layouts: JSON.stringify(s.report.pages[0]!.widgets.map((w) => w.layout)) })))).toEqual(before);

  await page.setViewportSize({ width: 1024, height: 768 });
  const properties = page.getByRole("complementary", { name: "Properties" });
  const rightToggle = page.locator("[data-panel-toggle=right]");
  await expect(properties).toBeHidden();
  const canvasWidth = (await canvasEl(page).boundingBox())!.width;
  await cells(page).nth(1).locator(".qc-card").click({ position: { x: 40, y: 20 } });
  await expect(properties.getByRole("tab", { name: "Style" })).toBeVisible();
  expect((await canvasEl(page).boundingBox())!.width).toBe(canvasWidth);
  await properties.getByRole("tab", { name: "Style" }).click();
  await expect(cells(page).nth(1)).toHaveAttribute("data-selected", "true");
  await cells(page).nth(2).locator(".qc-card").click({ position: { x: 40, y: 20 } });
  await expect(cells(page).nth(2)).toHaveAttribute("data-selected", "true");
  await expect(properties).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(properties).toBeHidden();
  await rightToggle.click();
  await expect(properties).toBeVisible();
  await pageEl(page).click({ position: { x: 5, y: 5 } });
  await expect(properties).toBeHidden();
  await page.keyboard.press("Control+.");
  await expect(properties).toBeVisible();
  await rightToggle.click();
  await expect(properties).toBeHidden();

  await page.setViewportSize({ width: 800, height: 700 });
  await page.getByRole("radio", { name: "Mobile" }).click();
  await expect(notice).toBeVisible();
  await expect(notice.getByText("Preview only", { exact: false })).toBeHidden();
  await page.getByRole("radio", { name: "Desktop" }).click();

  await page.setViewportSize({ width: 450, height: 900 });
  await expect(pageEl(page)).toHaveAttribute("data-bp", "narrow");
  await expect(notice).toHaveAttribute("title", "Showing the responsive preview because layout editing needs a wider window");
});
