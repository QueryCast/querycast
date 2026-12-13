import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, TINY_SALES_CSV } from "./sampleCsv";

type Qc = {
  serialize(): string;
  doc: {
    getState(): {
      report: { theme: Record<string, unknown>; pages: { id: string; widgets: { id: string; type?: string; kind?: string }[] }[] };
      history: { past: unknown[] };
      setLayouts(pageId: string, layouts: Record<string, { x: number; y: number; w: number; h: number }>): void;
      setTheme(theme: unknown): void;
      loadReport(report: unknown): void;
    };
  };
  ui: { getState(): { selectedWidgetId: string | null } };
};
const qc = (page: Page) => page.evaluateHandle(() => (window as unknown as { __qc: Qc }).__qc);

const widgets = (page: Page) => page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.doc.getState().report.pages[0]!.widgets);
const history = (page: Page) => page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.doc.getState().history.past.length);
const selected = (page: Page) => page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.ui.getState().selectedWidgetId);

async function add(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

test("shapes and lines: background layer, hit-testing, theme tokens, phone preview, export round trip", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);
  await qc(page);

  await add(page, /Scorecard/);
  await expect.poll(async () => (await widgets(page)).length).toBe(1);
  const chartId = (await widgets(page))[0]!.id;

  const before = await history(page);
  await add(page, /Rectangle/);
  await expect.poll(() => history(page)).toBe(before + 1);
  for (const [i, name] of [/Ellipse/, /Straight line/, /Arrow/, /Divider/].entries()) {
    await add(page, name);
    await expect.poll(() => history(page)).toBe(before + 2 + i);
  }
  const list = await widgets(page);
  expect(list.map((w) => w.kind ?? w.type)).toEqual(["scorecard", "shape", "shape", "line", "line", "line"]);
  const rectId = list[1]!.id;

  await page.evaluate(
    ([pageId, rect, chart]) => {
      const store = (window as unknown as { __qc: Qc }).__qc.doc.getState();
      store.setLayouts(pageId!, { [chart!]: { x: 12, y: 9, w: 12, h: 6 }, [rect!]: { x: 4, y: 6, w: 32, h: 15 } });
    },
    [await page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.doc.getState().report.pages[0]!.id), rectId, chartId],
  );
  await expect(page.locator(`[data-widget-id="${rectId}"]`)).toBeVisible();

  const chart = page.locator(`[data-widget-id="${chartId}"]`);
  const rect = page.locator(`[data-widget-id="${rectId}"]`);
  await expect
    .poll(async () => {
      const [c, r] = [await chart.boundingBox(), await rect.boundingBox()];
      return c && r ? c.x - r.x : -1;
    })
    .toBeGreaterThan(20);
  const chartBox = (await chart.boundingBox())!;
  const rectBox = (await rect.boundingBox())!;
  expect(chartBox.x).toBeGreaterThan(rectBox.x);
  await page.mouse.click(chartBox.x + chartBox.width / 2, chartBox.y + chartBox.height / 2);
  expect(await selected(page)).toBe(chartId);
  await page.mouse.click(rectBox.x + 20, rectBox.y + rectBox.height - 20);
  expect(await selected(page)).toBe(rectId);
  await expect(page.getByRole("group", { name: "Fill" })).toBeVisible();

  await page.getByRole("button", { name: "Fill: Accent" }).click();
  const fill = () => rect.locator("[data-shape]").evaluate((el) => getComputedStyle(el).backgroundColor);
  const clean = await fill();
  await page.evaluate(() => {
    const store = (window as unknown as { __qc: Qc }).__qc.doc.getState();
    store.setTheme({ ...store.report.theme, id: "other", accent: "#ff0000" });
  });
  await expect.poll(fill).not.toBe(clean);

  await page.getByLabel("Fill: custom colour").fill("#123456");
  await expect.poll(fill).toBe("rgb(18, 52, 86)");

  const saved = await page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.serialize());
  expect(saved).toContain('"kind": "shape"');
  await page.evaluate((json) => {
    const store = (window as unknown as { __qc: Qc }).__qc.doc.getState();
    store.loadReport(JSON.parse(json));
  }, saved);
  expect(await page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.serialize())).toBe(saved);

  await page.getByRole("radio", { name: "Mobile" }).click();
  await expect(page.locator(".qc-page")).toHaveAttribute("data-bp", "narrow");
  await expect(page.getByTestId("background-layer")).toHaveCount(0);
  await page.getByRole("radio", { name: "Desktop" }).click();
  await expect(page.getByTestId("background-layer")).toHaveCount(1);
});

test("text box editor keeps the same element while an IME composition is in progress", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);
  await add(page, /^Text\b/);
  await expect.poll(async () => (await widgets(page)).length).toBe(1);
  const textId = (await widgets(page))[0]!.id;
  const textBox = page.locator(`[data-widget-id="${textId}"]`);
  await textBox.dblclick();
  const editor = textBox.getByRole("textbox", { name: "Text box editor" });
  await expect(editor).toBeFocused();
  await page.keyboard.type("ab");

  await editor.evaluate((el) => ((el as unknown as { __kept: boolean }).__kept = true));
  const kept = () => editor.evaluate((el) => (el as unknown as { __kept?: boolean }).__kept === true);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "にほ", selectionStart: 2, selectionEnd: 2 });
  expect(await kept()).toBe(true);
  await expect(editor).toContainText("abにほ");

  await cdp.send("Input.insertText", { text: "日本" });
  await expect(editor).toContainText("ab日本");
  await expect.poll(async () => JSON.stringify(await widgets(page))).toContain("ab日本");
});

test("text box decoration: rich-text editor, safe links, theme colours, reflow, export round trip", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);
  await qc(page);

  await add(page, /Scorecard/);
  await add(page, /Rectangle/);
  await expect.poll(async () => (await widgets(page)).length).toBe(2);

  const before = await history(page);
  await add(page, /^Text\b/);
  await expect.poll(() => history(page)).toBe(before + 1);
  const list = await widgets(page);
  expect(list.map((w) => w.kind ?? w.type)).toEqual(["scorecard", "shape", "text"]);
  const [chartId, rectId, textId] = list.map((w) => w.id);

  await page.evaluate(
    ([pageId, text, chart, rect]) => {
      const store = (window as unknown as { __qc: Qc }).__qc.doc.getState();
      store.setLayouts(pageId!, {
        [text!]: { x: 0, y: 0, w: 48, h: 8 },
        [chart!]: { x: 0, y: 9, w: 16, h: 6 },
        [rect!]: { x: 0, y: 8, w: 24, h: 9 },
      });
    },
    [await page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.doc.getState().report.pages[0]!.id), textId, chartId, rectId],
  );

  const textBox = page.locator(`[data-widget-id="${textId}"]`);
  await expect(textBox).toBeVisible();

  await textBox.dblclick();
  const editor = textBox.getByRole("textbox", { name: "Text box editor" });
  await expect(editor).toBeFocused();
  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });
  await expect(toolbar).toBeVisible();

  await toolbar.getByRole("button", { name: "Heading 1" }).click();
  await toolbar.getByRole("button", { name: "Align center" }).click();
  await page.keyboard.type("Quarterly Report");
  await expect(editor.locator("h1")).toHaveText("Quarterly Report");

  await page.keyboard.press("Enter");
  await toolbar.getByRole("button", { name: "Align left" }).click();
  await page.keyboard.type("Revenue ");
  await toolbar.getByRole("button", { name: "Bold" }).click();
  await page.keyboard.type("up");
  await toolbar.getByRole("button", { name: "Bold" }).click();
  await page.keyboard.type(" ");
  await toolbar.getByRole("button", { name: "Italic" }).click();
  await page.keyboard.type("docs");
  await toolbar.getByRole("button", { name: "Italic" }).click();

  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowLeft");
  await toolbar.getByRole("button", { name: "Link" }).click();
  const urlInput = toolbar.getByRole("textbox", { name: "Link URL" });
  await urlInput.fill("javascript:alert(1)");
  await toolbar.getByRole("button", { name: "Apply" }).click();
  await expect(toolbar.getByRole("alert")).toBeVisible();
  await expect(editor.locator("a")).toHaveCount(0);

  await urlInput.fill("https://example.com/docs");
  await toolbar.getByRole("button", { name: "Apply" }).click();
  await expect(editor.locator('a[href="https://example.com/docs"]')).toHaveText("docs");
  await expect(editor.locator("strong")).toHaveText("up");
  await expect(editor.locator("em")).toHaveText("docs");

  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await toolbar.getByRole("button", { name: "Bullet list" }).click();
  await page.keyboard.type("EMEA");
  await page.keyboard.press("Enter");
  await page.keyboard.type("<script>window.__xss=1</script>");
  await expect(editor.locator("ul li")).toHaveCount(2);
  await expect(editor.locator("ul li").nth(1)).toHaveText("<script>window.__xss=1</script>");
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();

  await page.keyboard.press("Escape");
  await expect(toolbar).toHaveCount(0);
  await expect(textBox.locator("h1")).toHaveText("Quarterly Report");

  const textColor = () => textBox.locator("[data-text-view]").evaluate((el) => getComputedStyle(el).color);
  const initialColor = await textColor();
  await page.evaluate(() => {
    const store = (window as unknown as { __qc: Qc }).__qc.doc.getState();
    store.setTheme({ ...store.report.theme, id: "dark-test", text: "#f1f5f9", background: "#0d1117", surface: "#161b26" });
  });
  await expect.poll(textColor).not.toBe(initialColor);

  const saved = await page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.serialize());
  expect(saved).toContain('"kind": "text"');
  expect(saved).toContain('"blocks"');
  await page.evaluate((json) => {
    const store = (window as unknown as { __qc: Qc }).__qc.doc.getState();
    store.loadReport(JSON.parse(json));
  }, saved);
  expect(await page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.serialize())).toBe(saved);

  for (const [radio, bp] of [
    ["Tablet", "medium"],
    ["Mobile", "narrow"],
  ] as const) {
    await page.getByRole("radio", { name: radio }).click();
    await expect(page.locator(".qc-page")).toHaveAttribute("data-bp", bp);
    await expect(page.getByTestId("background-layer")).toHaveCount(0);
    await expect(textBox).toBeVisible();
    const tbBox = (await textBox.boundingBox())!;
    const scBox = (await page.locator(`[data-widget-id="${chartId}"]`).boundingBox())!;
    expect(tbBox.y + tbBox.height).toBeLessThanOrEqual(scBox.y + 2);
  }
  await page.getByRole("radio", { name: "Desktop" }).click();
  await expect(page.getByTestId("background-layer")).toHaveCount(1);
});
