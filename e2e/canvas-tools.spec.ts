import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, TINY_SALES_CSV } from "./sampleCsv";

type WidgetLayout = { x: number; y: number; w: number; h: number };
type WidgetRec = {
  id: string;
  type?: string;
  kind?: string;
  layout: WidgetLayout;
  z?: number;
  locked?: true;
  groupId?: string;
  style?: Record<string, unknown>;
};

type Qc = {
  doc: {
    getState(): {
      report: { pages: { id: string; name: string; widgets: WidgetRec[] }[] };
      history: { past: unknown[] };
      setLayouts(pageId: string, layouts: Record<string, WidgetLayout>): void;
      updateWidget(widgetId: string, recipe: (w: WidgetRec) => void): void;
    };
  };
  ui: {
    getState(): {
      selectedWidgetId: string | null;
      selectedWidgetIds: string[];
      activePageId: string | null;
    };
  };
};

type W = { __qc: Qc };

const page0Id = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.pages[0]!.id);
const page0Widgets = (page: Page) =>
  page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.pages[0]!.widgets);
const widgetById = (page: Page, id: string) =>
  page.evaluate((wid) => {
    for (const p of (window as unknown as W).__qc.doc.getState().report.pages) {
      const found = p.widgets.find((w) => w.id === wid);
      if (found) return found;
    }
    return null;
  }, id);
const selectedIds = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.ui.getState().selectedWidgetIds);
const historyLen = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.doc.getState().history.past.length);

async function add(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

async function setLayouts(page: Page, layouts: Record<string, WidgetLayout>) {
  const pid = await page0Id(page);
  await page.evaluate(
    ([id, map]) => {
      (window as unknown as W).__qc.doc.getState().setLayouts(id!, map!);
    },
    [pid, layouts] as const,
  );
}

test("shift-click multi-select align left aligns stored x and undoes in one step", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);

  await add(page, /Rectangle/);
  await add(page, /Rectangle/);
  await expect.poll(async () => (await page0Widgets(page)).length).toBe(2);
  const [aId, bId] = (await page0Widgets(page)).map((w) => w.id);

  await setLayouts(page, {
    [aId!]: { x: 4, y: 1, w: 12, h: 5 },
    [bId!]: { x: 16, y: 8, w: 12, h: 5 },
  });

  const a = page.locator(`[data-widget-id="${aId}"]`);
  const b = page.locator(`[data-widget-id="${bId}"]`);
  await a.click();
  await b.click({ modifiers: ["Shift"] });

  const panel = page.getByTestId("multi-select-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByText("2 widgets selected")).toBeVisible();

  const before = await historyLen(page);
  await panel.getByRole("button", { name: "Align left" }).click();
  expect(await historyLen(page)).toBe(before + 1);
  expect((await widgetById(page, aId!))?.layout.x).toBe(4);
  expect((await widgetById(page, bId!))?.layout.x).toBe(4);

  await page.keyboard.press("Control+z");
  expect((await widgetById(page, aId!))?.layout.x).toBe(4);
  expect((await widgetById(page, bId!))?.layout.x).toBe(16);
});

test("grouping two decorations (Ctrl+G) and dragging one moves both by the same offset", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);

  await add(page, /Rectangle/);
  await add(page, /Rectangle/);
  await expect.poll(async () => (await page0Widgets(page)).length).toBe(2);
  const [aId, bId] = (await page0Widgets(page)).map((w) => w.id);

  await setLayouts(page, {
    [aId!]: { x: 2, y: 2, w: 8, h: 5 },
    [bId!]: { x: 14, y: 2, w: 8, h: 5 },
  });

  const a = page.locator(`[data-widget-id="${aId}"]`);
  const b = page.locator(`[data-widget-id="${bId}"]`);
  await a.click();
  await b.click({ modifiers: ["Shift"] });
  await page.keyboard.press("Control+g");

  await expect.poll(async () => (await widgetById(page, aId!))?.groupId).toBeTruthy();
  const gid = (await widgetById(page, aId!))!.groupId;
  expect((await widgetById(page, bId!))?.groupId).toBe(gid);

  await page.locator(".qc-page").click({ position: { x: 5, y: 5 } });
  await expect.poll(() => selectedIds(page)).toEqual([]);

  const box = (await a.boundingBox())!;
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 120, startY + 96, { steps: 10 });
  await page.mouse.up();

  await expect.poll(async () => (await widgetById(page, aId!))?.layout.x).toBeGreaterThan(2);
  const aAfter = (await widgetById(page, aId!))!.layout;
  const bAfter = (await widgetById(page, bId!))!.layout;
  const dx = aAfter.x - 2;
  const dy = aAfter.y - 2;
  expect(dx).toBeGreaterThan(0);
  expect(dy).toBeGreaterThan(0);
  expect(bAfter.x).toBe(14 + dx);
  expect(bAfter.y).toBe(2 + dy);
});

test("z-order: Bring to front changes paint order and hit-testing on overlapping shapes", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);

  await add(page, /Rectangle/);
  await add(page, /Rectangle/);
  await expect.poll(async () => (await page0Widgets(page)).length).toBe(2);
  const [lowerId, upperId] = (await page0Widgets(page)).map((w) => w.id);

  await setLayouts(page, {
    [lowerId!]: { x: 2, y: 2, w: 14, h: 8 },
    [upperId!]: { x: 10, y: 4, w: 14, h: 8 },
  });

  const lower = page.locator(`[data-widget-id="${lowerId}"]`);
  const upper = page.locator(`[data-widget-id="${upperId}"]`);
  // Wait for react-grid-layout's CSS transform transition to settle so both boxes sit at their new coordinates.
  await expect
    .poll(async () => {
      const [l, u] = [await lower.boundingBox(), await upper.boundingBox()];
      if (!l || !u) return false;
      const overlapW = Math.min(l.x + l.width, u.x + u.width) - Math.max(l.x, u.x);
      const overlapH = Math.min(l.y + l.height, u.y + u.height) - Math.max(l.y, u.y);
      if (!(u.x - l.x > 40 && overlapW > 40 && overlapH > 40)) return false;
      return page.evaluate(
        (ids) =>
          ids.every((id) => {
            const el = document.querySelector(`[data-widget-id="${id}"]`);
            const item = el?.closest(".react-grid-item");
            return (el?.getAnimations().length ?? 0) === 0 && (item?.getAnimations().length ?? 0) === 0;
          }),
        [lowerId!, upperId!],
      );
    })
    .toBe(true);

  const lowerBox = (await lower.boundingBox())!;
  const upperBox = (await upper.boundingBox())!;
  const overlapX = (Math.max(lowerBox.x, upperBox.x) + Math.min(lowerBox.x + lowerBox.width, upperBox.x + upperBox.width)) / 2;
  const overlapY = (Math.max(lowerBox.y, upperBox.y) + Math.min(lowerBox.y + lowerBox.height, upperBox.y + upperBox.height)) / 2;

  const hitAtOverlap = () =>
    page.evaluate(
      ([x, y]) => document.elementFromPoint(x!, y!)?.closest<HTMLElement>("[data-widget-id]")?.dataset.widgetId ?? null,
      [overlapX, overlapY],
    );

  await expect.poll(hitAtOverlap).toBe(upperId);

  await page.mouse.click(lowerBox.x + 12, lowerBox.y + 12, { button: "right" });
  const menu = page.getByTestId("widget-menu");
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Bring to front" }).click();

  await expect
    .poll(async () => {
      const l = await widgetById(page, lowerId!);
      const u = await widgetById(page, upperId!);
      return (l?.z ?? 0) > (u?.z ?? 0);
    })
    .toBe(true);
  await expect.poll(hitAtOverlap).toBe(lowerId);
});

test("locking a widget blocks drag and arrow keys, and unlocking restores movement", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);

  await add(page, /Rectangle/);
  await expect.poll(async () => (await page0Widgets(page)).length).toBe(1);
  const shapeId = (await page0Widgets(page))[0]!.id;
  await setLayouts(page, { [shapeId]: { x: 6, y: 4, w: 12, h: 6 } });

  const shape = page.locator(`[data-widget-id="${shapeId}"]`);
  await shape.click({ button: "right", position: { x: 12, y: 12 } });
  await page.getByTestId("widget-menu").getByRole("menuitem", { name: "Lock" }).click();

  await expect(shape.getByTestId("lock-badge")).toBeVisible();
  expect((await widgetById(page, shapeId))?.locked).toBe(true);

  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  expect((await widgetById(page, shapeId))?.layout).toEqual({ x: 6, y: 4, w: 12, h: 6 });

  const box = (await shape.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 72, { steps: 8 });
  await page.mouse.up();
  expect((await widgetById(page, shapeId))?.layout).toEqual({ x: 6, y: 4, w: 12, h: 6 });

  await shape.click({ button: "right", position: { x: 12, y: 12 } });
  await page.getByTestId("widget-menu").getByRole("menuitem", { name: "Unlock" }).click();
  expect((await widgetById(page, shapeId))?.locked).toBeUndefined();

  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await widgetById(page, shapeId))?.layout.x).toBe(7);
});

test("copy/paste style copies chart style without title and shows disabled z-order items on charts", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);

  await add(page, /Bar chart/);
  await add(page, /Bar chart/);
  await expect.poll(async () => (await page0Widgets(page)).length).toBe(2);
  const [bar1Id, bar2Id] = (await page0Widgets(page)).map((w) => w.id);

  await setLayouts(page, {
    [bar1Id!]: { x: 0, y: 0, w: 22, h: 10 },
    [bar2Id!]: { x: 24, y: 0, w: 22, h: 10 },
  });
  await page.evaluate(
    ([id1, id2]) => {
      const store = (window as unknown as W).__qc.doc.getState();
      store.updateWidget(id1!, (w) => {
        w.style = { ...w.style, title: "Source Bar", showLabels: true, color: "palette:3" };
      });
      store.updateWidget(id2!, (w) => {
        w.style = { ...w.style, title: "Target Bar", showLabels: false };
      });
    },
    [bar1Id, bar2Id],
  );

  const bar1 = page.locator(`[data-widget-id="${bar1Id}"]`);
  const bar2 = page.locator(`[data-widget-id="${bar2Id}"]`);

  await bar1.locator(".qc-card-title").click({ button: "right" });
  const menu = page.getByTestId("widget-menu");
  await expect(menu).toBeVisible();
  for (const label of ["Bring to front", "Bring forward", "Send backward", "Send to back"]) {
    const item = menu.getByRole("menuitem", { name: label });
    await expect(item).toBeDisabled();
    await expect(item).toHaveAttribute("aria-disabled", "true");
    await expect(item).toHaveAttribute("title", "Charts and controls always sit above shapes and text");
  }
  await page.keyboard.press("Escape");

  await bar1.locator(".qc-card-title").click();
  await page.keyboard.press("Control+Alt+KeyC");
  await bar2.locator(".qc-card-title").click();
  await page.keyboard.press("Control+Alt+KeyV");

  await expect.poll(async () => (await widgetById(page, bar2Id!))?.style?.showLabels).toBe(true);
  const styleAfter = (await widgetById(page, bar2Id!))?.style;
  expect(styleAfter?.color).toBe("palette:3");
  expect(styleAfter?.title).toBe("Target Bar");
});

test("Ctrl+C then Ctrl+V on a shape pastes a copy with a new id", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);

  await add(page, /Rectangle/);
  await expect.poll(async () => (await page0Widgets(page)).length).toBe(1);
  const origId = (await page0Widgets(page))[0]!.id;

  const shape = page.locator(`[data-widget-id="${origId}"]`);
  await shape.click();
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+v");

  await expect.poll(async () => (await page0Widgets(page)).length).toBe(2);
  const list = await page0Widgets(page);
  expect(list[1]!.id).not.toBe(origId);
  expect(list[1]!.kind).toBe("shape");
});
