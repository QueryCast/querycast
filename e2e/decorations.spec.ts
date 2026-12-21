import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, TINY_SALES_CSV } from "./sampleCsv";

type Qc = {
  doc: {
    getState(): {
      report: { pages: { id: string; widgets: { id: string; type?: string; kind?: string }[] }[] };
    };
  };
};

const widgets = (page: Page) => page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.doc.getState().report.pages[0]!.widgets);

async function add(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
}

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

test("text box rich-text toolbar formats headings, links and lists while rejecting unsafe URLs and HTML", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);
  await add(page, /^Text\b/);
  await expect.poll(async () => (await widgets(page)).length).toBe(1);
  const textId = (await widgets(page))[0]!.id;
  const textBox = page.locator(`[data-widget-id="${textId}"]`);
  await expect(textBox).toBeVisible();

  await textBox.dblclick();
  const editor = textBox.getByRole("textbox", { name: "Text box editor" });
  await expect(editor).toBeFocused();
  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });
  await expect(toolbar).toBeVisible();

  await toolbar.getByRole("button", { name: "Heading 1" }).click();
  await page.keyboard.type("Quarterly Report");
  await expect(editor.locator("h1")).toHaveText("Quarterly Report");

  await page.keyboard.press("Enter");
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
});
