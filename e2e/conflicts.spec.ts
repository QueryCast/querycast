import { expect, test, type Page } from "@playwright/test";
import { savedReport } from "./saved";

const dialog = (page: Page) => page.getByRole("dialog", { name: "Changed elsewhere" });

async function rename(page: Page, name: string) {
  await page.getByLabel("Report name").fill(name);
  await page.getByLabel("Report name").blur();
}

const waitForSavedName = (page: Page, expected: string) => expect.poll(async () => (await savedReport(page))?.name).toBe(expected);

test("two tabs detect conflicts: Reload shows the other tab's change and Save as copy keeps both", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  await expect(page.getByLabel("Report name")).toBeVisible();
  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(other.getByLabel("Report name")).toBeVisible();

  const theirs1 = `Theirs ${Date.now()}`;
  await rename(page, theirs1);
  await waitForSavedName(page, theirs1);

  await rename(other, `Mine ${Date.now()}`);
  await expect(dialog(other)).toBeVisible({ timeout: 10_000 });
  await dialog(other).getByRole("button", { name: "Reload" }).click();
  await expect(dialog(other)).toHaveCount(0);
  await expect(other.getByLabel("Report name")).toHaveValue(theirs1);

  const theirs2 = `Theirs2 ${Date.now()}`;
  await rename(page, theirs2);
  await waitForSavedName(page, theirs2);

  const mine2 = `Mine2 ${Date.now()}`;
  await rename(other, mine2);
  await expect(dialog(other)).toBeVisible({ timeout: 10_000 });
  await dialog(other).getByRole("button", { name: "Save as copy" }).click();
  await expect(other.getByLabel("Report name")).toHaveValue(`${mine2} (copy)`);

  await page.goto("/");
  await expect(page.getByText(theirs2)).toBeVisible();
  await expect(page.getByText(`${mine2} (copy)`)).toBeVisible();
});
