import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const WCAG_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function openSampleInViewMode(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Try a sample report" }).click();
  await expect(page.locator('[data-echarts="ready"]')).toHaveCount(4, { timeout: 60_000 });
  await page.getByRole("button", { name: "Add page" }).click();
  await page.getByRole("tab").first().click();
  await page.getByRole("button", { name: "View", exact: true }).click();
  await expect(page.locator('[data-echarts="ready"]')).toHaveCount(4);
  await expect(page.locator("[aria-busy=true]")).toHaveCount(0);
}

const violations = async (page: Page) => (await new AxeBuilder({ page }).withTags(WCAG_AA).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);

test("view mode meets WCAG 2.2 AA in axe, wide, narrow and with a chart's data open", async ({ page }) => {
  await openSampleInViewMode(page);
  expect(await violations(page)).toEqual([]);

  const chart = page.getByRole("figure", { name: "Revenue by region and channel" });
  await chart.hover();
  await chart.getByRole("button", { name: "View data" }).click();
  await expect(page.getByRole("dialog", { name: "Data for Revenue by region and channel" }).getByRole("row")).not.toHaveCount(0);
  expect(await violations(page)).toEqual([]);
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 600, height: 1000 });
  await expect(page.locator('[data-bp="narrow"]')).toBeVisible();
  await expect(page.locator("[aria-busy=true]")).toHaveCount(0);
  expect(await violations(page)).toEqual([]);
});

test("a keyboard user reads a drawn chart's data, cross-filters, drills down and switches page tabs", async ({ page }) => {
  await openSampleInViewMode(page);
  const figure = page.getByRole("figure", { name: "Revenue by region and channel" });
  const viewData = figure.getByRole("button", { name: "View data" });
  await viewData.focus();
  await page.keyboard.press("Enter");

  const dialog = page.getByRole("dialog", { name: "Data for Revenue by region and channel" });
  await expect(dialog.getByRole("columnheader")).toHaveText(["Region", "Channel", "Revenue", "Actions"]);
  const region = (await dialog.getByRole("rowheader").first().textContent())!;
  const actions = dialog.getByRole("button", { name: `Actions for ${region},` }).first();
  await actions.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: `Filter by ${region}`, exact: true })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");

  await expect(dialog).toHaveCount(0);
  await expect(viewData).toBeFocused();
  await expect(page.getByRole("region", { name: "Active filters" })).toContainText(`Region: ${region}`);

  // Drill down from View data without a mouse, then climb back up via the chart's breadcrumb.
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  const drillActions = dialog.getByRole("button", { name: `Actions for ${region},` }).first();
  await drillActions.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: `Drill into ${region}`, exact: true }).focus();
  await page.keyboard.press("Enter");

  await expect(dialog).toHaveCount(0);
  await expect(figure.getByRole("navigation", { name: "Revenue by region and channel breadcrumb" })).toContainText(region);
  await expect(viewData).toBeFocused();

  // Page tabs use roving tabindex and arrow keys inside a navigation landmark.
  const pageNav = page.getByRole("navigation", { name: "Pages" });
  const firstTab = pageNav.getByRole("tab").first();
  const secondTab = pageNav.getByRole("tab").nth(1);
  await firstTab.focus();
  await page.keyboard.press("ArrowRight");
  await expect(secondTab).toBeFocused();
  await expect(firstTab).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(secondTab).toHaveAttribute("aria-selected", "true");
});
