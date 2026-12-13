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

test("mobile phone (390x844): empty-state top bar and connector tiles fit without overlap or overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();

  const tiles = ["Files", "Google Sheets", "Sample data", "All connectors"].map((name) => page.getByRole("button", { name, exact: true }));
  for (const tile of tiles) await expect(tile).toBeVisible();

  const checkPhoneLayout = async (viewportWidth: number) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    const headerBox = (await page.locator("header").boundingBox())!;
    expect(headerBox.height).toBeLessThanOrEqual(48);

    const topBarItems = await page.locator("header").evaluate((header) => {
      const items: { label: string; x: number; y: number; width: number; height: number }[] = [];
      const isVisible = (el: Element) => {
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      for (const el of header.querySelectorAll("button, input, img, span")) {
        if (el.tagName === "SPAN" && (el.closest("button") || el.querySelector("button, input, img, span"))) continue;
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        items.push({
          label: el.getAttribute("aria-label") || el.textContent?.trim() || el.tagName,
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
        });
      }
      return items;
    });

    expect(topBarItems.length).toBeGreaterThanOrEqual(5);
    for (const item of topBarItems) {
      expect(item.x, `${item.label} left edge`).toBeGreaterThanOrEqual(-0.5);
      expect(item.x + item.width, `${item.label} right edge`).toBeLessThanOrEqual(viewportWidth + 0.5);
    }
    for (let i = 0; i < topBarItems.length; i++) {
      for (let j = i + 1; j < topBarItems.length; j++) {
        expect(
          intersects(topBarItems[i]!, topBarItems[j]!),
          `top bar overlap between "${topBarItems[i]!.label}" and "${topBarItems[j]!.label}"`,
        ).toBe(false);
      }
    }

    const tileBoxes: Box[] = [];
    for (const tile of tiles) {
      const box = (await tile.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth + 0.5);
      tileBoxes.push(box);
      const overflow = await tile.evaluate((el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
      expect(overflow).toBe(false);
    }
    for (let i = 0; i < tileBoxes.length; i++) {
      for (let j = i + 1; j < tileBoxes.length; j++) {
        expect(intersects(tileBoxes[i]!, tileBoxes[j]!)).toBe(false);
      }
    }
  };

  await checkPhoneLayout(390);

  await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "View", exact: true })).toBeVisible();

  const reportName = page.getByLabel("Report name");
  await reportName.fill("Quarterly Executive Sales Overview Report 2026");
  await reportName.blur();
  await checkPhoneLayout(390);

  await page.getByRole("button", { name: "More actions" }).click();
  await expect(page.getByRole("menuitem", { name: "New report" })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Export", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Import" })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 360, height: 800 });
  await checkPhoneLayout(360);
});

/** Polls: right after `setViewportSize` the layout can still be mid-reflow (a transient desktop-width scrollWidth). */
async function assertNoPageScroll(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), {
      message: "page horizontal scroll (px past the viewport)",
    })
    .toBeLessThanOrEqual(0);
}

async function assertInViewport(locator: Locator, vw: number, vh: number, label: string) {
  await expect(locator, `${label} should be visible`).toBeVisible();
  const box = (await locator.boundingBox())!;
  expect(box, `${label} boundingBox`).not.toBeNull();
  expect(box.x, `${label} left edge`).toBeGreaterThanOrEqual(-0.5);
  expect(box.y, `${label} top edge`).toBeGreaterThanOrEqual(-0.5);
  expect(box.x + box.width, `${label} right edge`).toBeLessThanOrEqual(vw + 0.5);
  expect(box.y + box.height, `${label} bottom edge`).toBeLessThanOrEqual(vh + 0.5);
}

async function assertChromeControls(container: Locator, vw: number, vh: number, label: string) {
  const report = await container.evaluate((root, { vw, vh }) => {
    const rootRect = root.getBoundingClientRect();
    const visibleRect = (el: Element) => {
      let r = el.getBoundingClientRect();
      let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
      for (let p = el.parentElement; p && p !== root.parentElement; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (s.overflowX !== "visible" || s.overflowY !== "visible") {
          const pr = p.getBoundingClientRect();
          left = Math.max(left, pr.left);
          top = Math.max(top, pr.top);
          right = Math.min(right, pr.right);
          bottom = Math.min(bottom, pr.bottom);
        }
      }
      return { left, top, right, bottom, width: right - left, height: bottom - top, raw: r };
    };
    const isVisible = (el: Element) => {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    };
    const items: { label: string; x: number; y: number; width: number; height: number; raw: DOMRect; el: Element }[] = [];
    const selector = "button, input:not([type=hidden]):not([type=color]), select, a, [role=tab], [role=radio], [role=menuitem], [role=switch]";
    const all = Array.from(root.querySelectorAll(selector));
    for (const el of all) {
      if (!isVisible(el)) continue;
      if (all.some((other) => other !== el && other.contains(el))) continue;
      const v = visibleRect(el);
      if (v.width <= 1 || v.height <= 1) continue;
      items.push({
        label: el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 40) || el.tagName,
        x: v.left,
        y: v.top,
        width: v.width,
        height: v.height,
        raw: v.raw,
        el,
      });
    }

    const outOfBounds: string[] = [];
    const wrappedButtons: string[] = [];
    for (const item of items) {
      if (item.raw.left < -0.5 || item.raw.right > vw + 0.5) {
        outOfBounds.push(`${item.label} (x=${item.raw.left.toFixed(1)}, right=${item.raw.right.toFixed(1)}, vw=${vw})`);
      }
      if (item.y < -0.5 || item.y + item.height > vh + 0.5) {
        const partiallyClippedByContainer = item.y < rootRect.top + 1 || item.y + item.height > rootRect.bottom - 1;
        if (!partiallyClippedByContainer) {
          outOfBounds.push(`${item.label} (y=${item.y.toFixed(1)}, bottom=${(item.y + item.height).toFixed(1)}, vh=${vh})`);
        }
      }
      if (item.el.tagName === "BUTTON") {
        const range = document.createRange();
        const walker = document.createTreeWalker(item.el, NodeFilter.SHOW_TEXT);
        let textNode = walker.nextNode();
        while (textNode) {
          if (textNode.textContent?.trim()) {
            const parent = textNode.parentElement;
            const style = parent ? getComputedStyle(parent) : null;
            if (!style || !(style.position === "absolute" && style.width === "1px" && style.height === "1px")) {
              range.selectNodeContents(textNode);
              const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0.5 && rect.height > 0.5);
              const lineTops: number[] = [];
              for (const rect of rects) {
                if (!lineTops.some((t) => Math.abs(t - rect.top) <= 3)) lineTops.push(rect.top);
              }
              if (lineTops.length > 1) {
                wrappedButtons.push(`${item.label} (${lineTops.length} lines)`);
                break;
              }
            }
          }
          textNode = walker.nextNode();
        }
      }
    }

    const overlaps: string[] = [];
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i]!;
        const b = items[j]!;
        if (a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5) {
          overlaps.push(`"${a.label}" vs "${b.label}"`);
        }
      }
    }
    return { count: items.length, outOfBounds, wrappedButtons, overlaps };
  }, { vw, vh });

  expect(report.outOfBounds, `${label}: controls out of viewport`).toEqual([]);
  expect(report.overlaps, `${label}: overlapping controls`).toEqual([]);
  expect(report.wrappedButtons, `${label}: wrapped button labels`).toEqual([]);
}

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function addWidgetFromMenu(page: Page, optionPattern: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: optionPattern }).click();
}

test("mobile phone: edit mode with dashboard — empty page, top bar, toolbar, drawers, and all property panels", async ({ page }, info) => {
  const csv = info.outputPath("sales-mobile.csv");
  await mkdir(dirname(csv), { recursive: true });
  const regions = ["APAC", "EMEA", "Americas", "LATAM"];
  const categories = ["Hardware", "Software", "Services"];
  const rows = Array.from({ length: 120 }, (_, i) => {
    const month = String((i % 12) + 1).padStart(2, "0");
    const day = String((i % 27) + 1).padStart(2, "0");
    return `${regions[i % regions.length]},${categories[i % categories.length]},${20 + ((i * 7) % 90)},${1 + (i % 9)},2024-${month}-${day}`;
  });
  await writeFile(csv, ["region,category,revenue,units,ordered", ...rows].join("\n"));

  await page.setViewportSize({ width: 1480, height: 1100 });
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles(csv);
  const closeEditor = page.getByRole("button", { name: "Close", exact: true });
  await expect(closeEditor).toBeVisible();
  await closeEditor.click();

  for (const [vw, vh] of [[390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width: vw, height: vh });
    await expect(page.getByText("Add your first chart")).toBeVisible();
    await assertNoPageScroll(page);
    // Retried like assertNoPageScroll: under load the quick-add buttons can be measured before the post-resize reflow.
    await expect(() => assertChromeControls(page.locator("header"), vw, vh, `empty-page header ${vw}`)).toPass();
    await expect(() => assertChromeControls(page.locator(".qc-page"), vw, vh, `empty-page quick-add ${vw}`)).toPass();
  }

  await page.setViewportSize({ width: 1480, height: 1100 });
  for (const pattern of [/Dropdown/, /Date range/, /Scorecard/, /Bar chart/, /Line chart/, /Pie chart/, /Table/, /Heading, paragraph/, /Rectangle/]) {
    await addWidgetFromMenu(page, pattern);
  }
  await expect.poll(() => state(page, (s) => s.report.pages[0]!.widgets.length)).toBe(9);
  await page.getByLabel("Choose an image").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: TINY_PNG });
  await expect.poll(() => state(page, (s) => s.report.pages[0]!.widgets.length)).toBe(10);
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(pageEl(page)).toHaveAttribute("data-bp", "narrow");
  await settle(page);
  await assertNoPageScroll(page);
  await assertChromeControls(page.locator("header"), 390, 844, "edit header 390");
  const toolbar = page.locator("main > div").first();
  await assertChromeControls(toolbar, 390, 844, "canvas toolbar 390");
  await expect(page.getByTestId("layout-locked")).toBeVisible();
  await expect.poll(() => noHorizontalScroll(canvasEl(page))).toBe(true);
  await expect.poll(() => noOverlap(page)).toBe(true);

  for (const modeName of ["Tablet", "Mobile", "Desktop"] as const) {
    await page.getByRole("radio", { name: modeName }).click();
    await assertNoPageScroll(page);
    await expect(page.getByTestId("layout-locked")).toBeVisible();
  }
  await page.getByRole("radio", { name: "Tablet" }).click();
  await page.getByRole("radio", { name: "Desktop" }).click();

  const canvasBefore = (await canvasEl(page).boundingBox())!;
  const dataButton = page.locator("[data-data-menu]");
  await dataButton.click();
  const dataPanel = page.getByTestId("data-panel");
  await assertInViewport(dataPanel, 390, 844, "sidebar overlay 390");
  const sidebarBox = (await dataPanel.boundingBox())!;
  expect(sidebarBox.width).toBeLessThanOrEqual(390 * 0.9 + 1);
  const canvasDuring = (await canvasEl(page).boundingBox())!;
  expect(Math.round(canvasDuring.x)).toBe(Math.round(canvasBefore.x));
  expect(Math.round(canvasDuring.width)).toBe(Math.round(canvasBefore.width));
  await assertNoPageScroll(page);
  await assertChromeControls(dataPanel, 390, 844, "sidebar overlay controls 390");
  await expect(dataPanel.getByRole("button", { name: "Edit fields" })).toBeVisible();

  const rightToggle = page.locator("[data-panel-toggle=right]");
  const properties = page.getByRole("complementary", { name: "Properties" });
  await rightToggle.click();
  await assertInViewport(properties, 390, 844, "report property panel 390");
  await expect(dataPanel).toBeHidden();
  const propBox = (await properties.boundingBox())!;
  expect(propBox.width).toBeLessThanOrEqual(390 * 0.9 + 1);
  await assertNoPageScroll(page);
  await assertChromeControls(properties, 390, 844, "report panel controls 390");

  await dataButton.click();
  await expect(dataPanel).toBeVisible();
  await expect(properties).toBeHidden();
  await dataButton.click();
  await expect(dataPanel).toBeHidden();

  const widgetIds = await state(page, (s) =>
    s.report.pages[0]!.widgets.map((w) => ({ id: w.id, type: w.type, kind: (w as { kind?: string }).kind })),
  );
  const tableId = widgetIds.find((w) => w.type === "table")!.id;
  await page.evaluate((id) => (window as unknown as { __qc: { ui: { getState(): { selectWidget(id: string | null): void } } } }).__qc.ui.getState().selectWidget(id), tableId);
  await assertInViewport(properties, 390, 844, "table data panel 390");
  await assertChromeControls(properties, 390, 844, "table data tab controls 390");

  await properties.getByRole("tab", { name: "Style" }).click();
  await assertChromeControls(properties, 390, 844, "table style tab controls 390");

  const dropdownId = widgetIds.find((w) => w.type === "dropdown")!.id;
  await page.evaluate(() => (window as unknown as { __qc: { ui: { getState(): { setRightPanelTab(t: string): void } } } }).__qc.ui.getState().setRightPanelTab("setup"));
  await page.evaluate((id) => (window as unknown as { __qc: { ui: { getState(): { selectWidget(id: string | null): void } } } }).__qc.ui.getState().selectWidget(id), dropdownId);
  await assertChromeControls(properties, 390, 844, "control tab controls 390");

  const decoId = widgetIds.find((w) => w.kind === "text")!.id;
  await page.evaluate((id) => (window as unknown as { __qc: { ui: { getState(): { selectWidget(id: string | null): void } } } }).__qc.ui.getState().selectWidget(id), decoId);
  await assertChromeControls(properties, 390, 844, "decoration panel controls 390");

  await rightToggle.click();
  await expect(properties).toBeHidden();

  await page.setViewportSize({ width: 360, height: 800 });
  await assertNoPageScroll(page);
  await assertChromeControls(page.locator("header"), 360, 800, "edit header 360");
  await assertChromeControls(toolbar, 360, 800, "canvas toolbar 360");

  await dataButton.click();
  await assertInViewport(dataPanel, 360, 800, "sidebar overlay 360");
  await assertChromeControls(dataPanel, 360, 800, "sidebar overlay controls 360");
  await dataButton.click();

  await page.evaluate((id) => (window as unknown as { __qc: { ui: { getState(): { selectWidget(id: string | null): void } } } }).__qc.ui.getState().selectWidget(id), tableId);
  await assertInViewport(properties, 360, 800, "table data panel 360");
  await assertChromeControls(properties, 360, 800, "table data panel controls 360");
  await rightToggle.click();
});

test("mobile phone: EngineBadge (booting/error), LoadingCard, PendingSource, ReattachButton, and import error banner", async ({ page }) => {
  let releaseWasm: (() => void) | null = null;
  const wasmBlocked = new Promise<void>((resolve) => {
    releaseWasm = resolve;
  });
  await page.route(/duckdb.*\.(wasm|worker\.js)/, async (route) => {
    await wasmBlocked;
    await route.abort("failed");
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page.locator("header [title^='Starting data engine']")).toBeVisible();
  await assertNoPageScroll(page);
  await assertChromeControls(page.locator("header"), 390, 844, "engine booting header 390");

  await page.setViewportSize({ width: 360, height: 800 });
  await assertNoPageScroll(page);
  await assertChromeControls(page.locator("header"), 360, 800, "engine booting header 360");

  releaseWasm!();
  await expect(page.locator("header").getByText("Engine error")).toBeVisible({ timeout: 15_000 });
  await assertNoPageScroll(page);
  await assertChromeControls(page.locator("header"), 360, 800, "engine error header 360");

  await page.setViewportSize({ width: 390, height: 844 });
  await assertNoPageScroll(page);
  await assertChromeControls(page.locator("header"), 390, 844, "engine error header 390");
  await page.unroute(/duckdb.*\.(wasm|worker\.js)/);

  let failSheet: (() => void) | null = null;
  const sheetPending = new Promise<void>((resolve) => {
    failSheet = resolve;
  });
  await page.route(/docs\.google\.com\/spreadsheets\//, async (route) => {
    await sheetPending;
    await route.abort("failed");
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
  await page.getByLabel("Google Sheet link").fill("https://docs.google.com/spreadsheets/d/e/2PACX-1vQtestmobile/pubhtml");
  await page.getByRole("button", { name: "Add sheet" }).click();
  await expect(page.getByText("Reading file", { exact: false })).toBeVisible();
  await assertNoPageScroll(page);

  const loadingCard = page.getByText("Reading file", { exact: false });
  await assertInViewport(loadingCard, 390, 844, "first source loading 390");
  await expect(page.locator("[data-data-menu]")).toHaveCount(0);

  failSheet!();
  const failure = page.getByRole("alert").filter({ hasText: /could not be loaded/i });
  await expect(failure).toBeVisible({ timeout: 10_000 });
  await assertInViewport(failure, 390, 844, "first source error 390");
  await assertChromeControls(failure, 390, 844, "first source error controls 390");
  await assertNoPageScroll(page);
  await page.getByRole("button", { name: "Close Google Sheet dialog" }).click();
  const dataPanel = page.getByTestId("data-panel");

  const stubReport = JSON.stringify({
    version: 1,
    id: "r-reattach",
    name: "Quarterly Revenue Analysis Report",
    theme: { id: "default", name: "Default", background: "#fafafa", surface: "#ffffff", border: "#e4e4e7", text: "#18181b", mutedText: "#71717a", accent: "#4f46e5", positive: "#16a34a", negative: "#dc2626", warning: "#d97706", palette: ["#4f46e5"], fontFamily: "Inter, sans-serif", radius: 8 },
    dataSources: [{ id: "ds-missing", name: "quarterly_sales_2026_export", kind: "csv", fileName: "quarterly_sales_2026_export.csv", fields: [{ id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" }] }],
    pages: [{ id: "p1", name: "Overview", widgets: [] }],
  });
  await page.getByLabel("Import report file").setInputFiles({
    name: "report.querycast.json",
    mimeType: "application/json",
    buffer: Buffer.from(stubReport),
  });
  const notices = page.getByRole("region", { name: "Data source notices" });
  await expect(notices).toBeVisible();
  await assertNoPageScroll(page);
  await assertChromeControls(notices, 390, 844, "reattach notice 390");

  await page.locator("[data-data-menu]").click();
  await assertInViewport(dataPanel, 390, 844, "reattach sidebar 390");
  await assertChromeControls(dataPanel, 390, 844, "reattach sidebar controls 390");
  await page.locator("[data-data-menu]").click();

  await page.setViewportSize({ width: 360, height: 800 });
  await assertNoPageScroll(page);
  await assertChromeControls(notices, 360, 800, "reattach notice 360");

  await page.getByLabel("Import report file").setInputFiles({
    name: "broken.json",
    mimeType: "application/json",
    buffer: Buffer.from("{not valid json"),
  });
  const alertBanner = page.locator("[role=alert]").first();
  await assertInViewport(alertBanner, 360, 800, "import error alert 360");
  await assertChromeControls(alertBanner, 360, 800, "import error alert controls 360");
});

test("mobile phone: view mode dashboard — header, filters, all widgets, table pagination/sort", async ({ page }, info) => {
  await page.setViewportSize({ width: 1480, height: 1100 });
  await buildDashboard(page, info);
  await addWidgetFromMenu(page, /Date range/);
  await addWidgetFromMenu(page, /Heading, paragraph/);
  await addWidgetFromMenu(page, /Rectangle/);
  await page.getByLabel("Choose an image").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: TINY_PNG });
  await expect.poll(() => state(page, (s) => s.report.pages[0]!.widgets.length)).toBe(12);

  await page.evaluate(() => {
    const doc = (window as unknown as { __qc: { doc: { getState(): { report: { pages: { widgets: { id: string; type: string; style?: { pageSize?: number } }[] }[] }; setReportName(n: string): void; updateWidget(id: string, fn: (w: { style: { pageSize?: number } }) => void): void } } } }).__qc.doc.getState();
    doc.setReportName("Global Quarterly Executive Performance Dashboard 2026");
    const tbl = doc.report.pages[0]!.widgets.find((w) => w.type === "table")!;
    doc.updateWidget(tbl.id, (w) => {
      w.style.pageSize = 10;
    });
  });

  await enterViewMode(page);

  for (const [vw, vh] of [[390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width: vw, height: vh });
    await expect(pageEl(page)).toHaveAttribute("data-bp", "narrow");
    await settle(page);
    await assertNoPageScroll(page);
    await assertChromeControls(page.locator("header"), vw, vh, `view header ${vw}`);
    await assertChromeControls(page.getByRole("region", { name: "Active filters" }), vw, vh, `view filter bar ${vw}`);
    await expect.poll(() => noHorizontalScroll(canvasEl(page))).toBe(true);
    await expect.poll(() => noOverlap(page)).toBe(true);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("[data-control=dropdown] button.qc-control-trigger").click();
  await page.getByRole("option", { name: /APAC/ }).click();
  const filterBar = page.getByRole("region", { name: "Active filters" });
  await expect(filterBar.getByRole("button", { name: "Clear all" })).toBeVisible();
  await assertChromeControls(filterBar, 390, 844, "view filter bar active 390");

  const pager = page.locator("[data-table-pager=true]");
  await pager.scrollIntoViewIfNeeded();
  await assertInViewport(pager, 390, 844, "table pager 390");
  await assertChromeControls(pager, 390, 844, "table pager controls 390");
  const nextPage = pager.getByRole("button", { name: "Next page" });
  if (await nextPage.isEnabled()) await nextPage.click();

  await page.setViewportSize({ width: 360, height: 800 });
  await pager.scrollIntoViewIfNeeded();
  await assertInViewport(pager, 360, 800, "table pager 360");
  await assertChromeControls(pager, 360, 800, "table pager controls 360");
});

test("mobile phone: dialogs and modals — DataSourceEditor, CalculatedFieldDialog, Add Google Sheet", async ({ page }, info) => {
  const csv = info.outputPath("modal-sales.csv");
  await mkdir(dirname(csv), { recursive: true });
  await writeFile(
    csv,
    [
      "region,category,revenue,units,ordered",
      "APAC,Hardware,1200,10,2024-01-15",
      "EMEA,Software,2400,20,2024-02-20",
      "Americas,Services,3600,30,2024-03-25",
    ].join("\n"),
  );

  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__qcGoogleConfig = {
      clientId: "123456789012-responsive.apps.googleusercontent.com",
      apiKey: "fake-responsive-key",
    };
  });
  for (const [vw, vh] of [[390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width: vw, height: vh });
    await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
    await page.getByRole("button", { name: "Google Sheets", exact: true }).click();
    const sheetDialog = page.getByRole("dialog", { name: "Add Google Sheet" });
    await assertInViewport(sheetDialog, vw, vh, `add-sheet dialog ${vw}`);
    await assertChromeControls(sheetDialog, vw, vh, `add-sheet dialog controls ${vw}`);
    const pickDrive = sheetDialog.getByRole("button", { name: "Pick from Google Drive" });
    await pickDrive.scrollIntoViewIfNeeded();
    await assertInViewport(pickDrive, vw, vh, `add-sheet drive button ${vw}`);
    await assertNoPageScroll(page);
    await page.keyboard.press("Escape");
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("Choose CSV files").setInputFiles(csv);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByText("APAC")).toBeVisible();

  for (const [vw, vh] of [[390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width: vw, height: vh });
    await assertNoPageScroll(page);
    await assertInViewport(dialog, vw, vh, `datasource editor dialog ${vw}`);
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Done", exact: true })).toBeVisible();
    await assertChromeControls(dialog, vw, vh, `datasource editor controls ${vw}`);
  }
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toBeHidden();

  for (const [vw, vh] of [[390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width: vw, height: vh });
    await page.locator("[data-data-menu]").click();
    await page.getByTestId("data-panel").getByRole("button", { name: "New calculated field" }).click();
    const calcDialog = page.getByRole("dialog", { name: "New calculated field" });
    await assertInViewport(calcDialog, vw, vh, `calculated field dialog ${vw}`);
    await calcDialog.getByLabel("Field name").fill("Avg price");
    const formula = calcDialog.getByLabel("Formula");
    await formula.click();
    await formula.pressSequentially("[");
    const suggestions = page.getByRole("listbox", { name: "Formula suggestions" });
    await assertInViewport(suggestions, vw, vh, `formula suggestions ${vw}`);
    await assertNoPageScroll(page);
    await suggestions.getByRole("option", { name: "[Region]" }).click();
    await expect(suggestions).toBeHidden();
    await expect(calcDialog.getByRole("button", { name: "Cancel" })).toBeVisible();
    await expect(calcDialog.getByRole("button", { name: "Add field" })).toBeVisible();
    await assertChromeControls(calcDialog, vw, vh, `calculated field controls ${vw}`);
    await calcDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(calcDialog).toBeHidden();
    if (await page.getByTestId("data-panel").isVisible()) {
      await page.locator("[data-data-menu]").click();
    }
  }
});

test("mobile phone: popovers and menus clamp inside viewport", async ({ page }, info) => {
  await page.setViewportSize({ width: 1480, height: 1100 });
  await buildDashboard(page, info);
  await addWidgetFromMenu(page, /Date range/);
  await expect.poll(() => state(page, (s) => s.report.pages[0]!.widgets.length)).toBe(9);
  await page.keyboard.press("Escape");

  const barId = await state(page, (s) => s.report.pages[0]!.widgets.find((w) => w.type === "bar")!.id);

  for (const [vw, vh] of [[390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width: vw, height: vh });
    await assertNoPageScroll(page);

    await page.getByRole("button", { name: "More actions" }).click();
    const moreMenu = page.getByRole("menu");
    await assertInViewport(moreMenu, vw, vh, `more menu ${vw}`);
    await assertChromeControls(moreMenu, vw, vh, `more menu controls ${vw}`);
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Add", exact: true }).first().click();
    const addList = page.getByRole("listbox");
    await assertInViewport(addList, vw, vh, `add widget menu ${vw}`);
    await page.keyboard.press("Escape");

    await page.evaluate(() => (window as unknown as { __qc: { ui: { getState(): { setRightPanelTab(t: string): void } } } }).__qc.ui.getState().setRightPanelTab("setup"));
    await page.evaluate((id) => (window as unknown as { __qc: { ui: { getState(): { selectWidget(id: string | null): void } } } }).__qc.ui.getState().selectWidget(id), barId);
    const properties = page.getByRole("complementary", { name: "Properties" });
    await expect(properties).toBeVisible();

    await properties.getByRole("combobox", { name: "Dimension 1" }).click();
    const fieldList = page.getByRole("listbox").last();
    await assertInViewport(fieldList, vw, vh, `field picker ${vw}`);
    await page.keyboard.press("Escape");

    await properties.getByRole("combobox", { name: "Aggregation" }).click();
    const aggList = page.getByRole("listbox").last();
    await assertInViewport(aggList, vw, vh, `select popover ${vw}`);
    await page.keyboard.press("Escape");
    await page.locator("[data-panel-toggle=right]").click();
  }

  await enterViewMode(page);
  for (const [vw, vh] of [[390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width: vw, height: vh });
    await settle(page);

    const dropdownBtn = page.locator("[data-control=dropdown] button.qc-control-trigger");
    await dropdownBtn.scrollIntoViewIfNeeded();
    await dropdownBtn.click();
    const optionsBox = page.getByRole("listbox", { name: "Values" });
    await assertInViewport(optionsBox, vw, vh, `options popover ${vw}`);
    await page.keyboard.press("Escape");

    const dateBtn = page.locator("[data-control=daterange] button.qc-control-trigger");
    await dateBtn.scrollIntoViewIfNeeded();
    await dateBtn.click();
    const presetsBox = page.getByRole("listbox", { name: "Presets" });
    const datePopover = presetsBox.locator("../..");
    await assertInViewport(datePopover, vw, vh, `date range popover ${vw}`);
    const calendar = page.getByRole("grid");
    await expect(calendar).toHaveCount(1);
    await calendar.scrollIntoViewIfNeeded();
    await assertInViewport(calendar, vw, vh, `date calendar ${vw}`);
    await assertInViewport(page.getByRole("button", { name: "Apply" }), vw, vh, `date apply ${vw}`);
    await assertChromeControls(datePopover, vw, vh, `date range popover controls ${vw}`);
    await page.keyboard.press("Escape");
  }
});
