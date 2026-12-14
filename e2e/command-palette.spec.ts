import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv } from "./sampleCsv";

type W = {
  __qc: { doc: { getState(): { report: { pages: { widgets: { type: string }[] }[] }; history: { past: unknown[] } } } };
};

const widgetTypes = (page: Page) =>
  page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.pages[0]!.widgets.map((w) => w.type));
const historyLen = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.doc.getState().history.past.length);

test("the command palette adds a widget with the keyboard alone, in one undo step", async ({ page }) => {
  await openReportWithCsv(page);
  const addButton = page.getByRole("button", { name: "Add", exact: true }).first();
  await addButton.focus();
  const before = await historyLen(page);

  const palette = page.getByRole("dialog", { name: "Command palette" });
  await page.keyboard.press("ControlOrMeta+k");
  await expect(palette.getByRole("combobox", { name: "Search commands" })).toBeFocused();
  await page.keyboard.type("bar chart");
  await expect(palette.getByRole("option").first()).toHaveAccessibleName(/^Add bar chart/);
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(addButton).toBeFocused();

  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("bar chart");
  await page.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect.poll(() => widgetTypes(page)).toEqual(["bar"]);
  expect(await historyLen(page)).toBe(before + 1);

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => widgetTypes(page)).toEqual([]);

  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" }).getByRole("region", { name: "Selection" })).toContainText("Duplicate");
});
