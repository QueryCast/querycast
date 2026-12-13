import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, TINY_SAMPLE_CSV } from "./sampleCsv";

const pieStyle = (page: Page) =>
  page.evaluate(() => {
    const pie = window.__qc.doc.getState().report.pages[0]!.widgets.find((w) => w.type === "pie");
    return (pie as unknown as { style: Record<string, unknown> } | undefined)?.style;
  });

test("pie legend and data label options sit under their switches and appear only while it is on", async ({ page }) => {
  await openReportWithCsv(page, TINY_SAMPLE_CSV);
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: /Pie chart/ }).click();
  await expect.poll(async () => (await pieStyle(page)) !== undefined).toBe(true);
  await page.getByRole("tab", { name: "Style" }).click();

  const legend = page.getByRole("switch", { name: "Legend", exact: true });
  const legendOptions = page.getByRole("group", { name: "Legend options" });
  if ((await legend.getAttribute("aria-checked")) !== "true") await legend.click();
  await expect(legendOptions).toBeVisible();
  await legendOptions.getByRole("switch", { name: "Show value and %" }).click();
  await expect.poll(async () => (await pieStyle(page))?.pieLegendTable).toBe(true);

  const labels = page.getByRole("switch", { name: "Data labels" });
  const labelOptions = page.getByRole("group", { name: "Data label options" });
  await expect(labelOptions).toBeHidden();
  await labels.click();
  await labelOptions.getByRole("radio", { name: "Inside" }).click();
  await expect.poll(async () => (await pieStyle(page))?.pieLabelPosition).toBe("inside");

  await legend.click();
  await expect(legendOptions).toBeHidden();
  await legend.click();
  await expect(legendOptions.getByRole("switch", { name: "Show value and %" })).toHaveAttribute("aria-checked", "true");
});
