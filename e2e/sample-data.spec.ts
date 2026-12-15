import { expect, test } from "@playwright/test";
import { expectInDataPanel } from "./sampleCsv";

test("sample data: the dialog offers four sizes, 50,000 rows by default", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page.getByText("Files are stored on this server as a data snapshot.")).toBeVisible();
  await page.getByRole("button", { name: "Sample data", exact: true }).click();
  const sizes = page.getByRole("dialog", { name: "Add sample data" }).getByRole("radiogroup", { name: "Size" });
  await expect(sizes.getByRole("radio")).toHaveText([/^10,000 rows/, /^50,000 rows/, /^250,000 rows/, /^1,000,000 rows/]);
  await expect(sizes.getByRole("radio", { name: /^50,000 rows/ })).toHaveAttribute("aria-checked", "true");
  await sizes.getByRole("radio", { name: /^10,000 rows/ }).click();
  await page.getByRole("button", { name: "Load sample" }).click();
  await expectInDataPanel(page, "10K rows", 60_000);
});
