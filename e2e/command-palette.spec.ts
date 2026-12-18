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
  const before = await historyLen(page);
  const palette = page.getByRole("dialog", { name: "Command palette" });

  // The palette keeps the keyboard when it opens over a menu that closes as it loses focus.
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await expect(page.getByRole("option", { name: /^Scorecard\b/ })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("bar chart");
  await expect(palette.getByRole("option").first()).toHaveAccessibleName(/^Add bar chart/);
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add", exact: true }).first()).toBeFocused();

  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("bar chart");
  await page.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect.poll(() => widgetTypes(page)).toEqual(["bar"]);
  expect(await historyLen(page)).toBe(before + 1);
});
