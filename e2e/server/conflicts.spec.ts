import { expect, test, type Page } from "@playwright/test";

async function newReport(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  await expect(page.getByLabel("Report name")).toBeVisible();
  return decodeURIComponent(new URL(page.url()).pathname.slice(3));
}

const status = (page: Page) => page.getByRole("status").filter({ hasText: /Saved|Saving|Offline|Not saved/ });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Changed elsewhere" });

async function serverName(page: Page, id: string): Promise<string> {
  return (await (await page.request.get(`/api/reports/${encodeURIComponent(id)}`)).json()).name;
}

async function rename(page: Page, name: string) {
  await page.getByLabel("Report name").fill(name);
  await page.getByLabel("Report name").blur();
}

async function twoTabs(page: Page) {
  const id = await newReport(page);
  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(other.getByLabel("Report name")).toBeVisible();
  const theirs = `Theirs ${Date.now()}`;
  await rename(page, theirs);
  await expect(status(page)).toHaveText("Saved");
  await expect.poll(() => serverName(page, id)).toBe(theirs);
  return { id, other, theirs };
}

async function conflict(other: Page): Promise<string> {
  const mine = `Mine ${Date.now()}`;
  await rename(other, mine);
  await expect(dialog(other)).toBeVisible({ timeout: 10_000 });
  return mine;
}

test("two tabs editing one report get the conflict dialog (no Overwrite, Escape blocked), and Reload drops this tab's change", async ({ page }) => {
  const { id, other, theirs } = await twoTabs(page);
  await conflict(other);
  await expect(dialog(other).getByRole("button", { name: "Reload" })).toBeVisible();
  await expect(dialog(other).getByRole("button", { name: "Overwrite" })).toHaveCount(0);
  await expect(dialog(other).getByRole("button", { name: "Save as copy" })).toBeVisible();
  await expect(other.getByText("Could not save draft")).toHaveCount(0);
  await expect(status(other)).toHaveText("Not saved");
  expect(await serverName(page, id)).toBe(theirs);
  await other.keyboard.press("Escape");
  await expect(dialog(other)).toBeVisible();

  await dialog(other).getByRole("button", { name: "Reload" }).click();
  await expect(dialog(other)).toHaveCount(0);
  await expect(other.getByLabel("Report name")).toHaveValue(theirs);
  await expect(status(other)).toHaveText("Saved");
  expect(await serverName(page, id)).toBe(theirs);

  const next = `After reload ${Date.now()}`;
  await rename(other, next);
  await expect.poll(() => serverName(page, id)).toBe(next);
  await expect(dialog(other)).toHaveCount(0);
  await other.reload();
  await expect(other.getByLabel("Report name")).toHaveValue(next);
});

test("Save as copy keeps both: the other change stays, this tab's version opens as a new report", async ({ page }) => {
  const { id, other, theirs } = await twoTabs(page);
  const mine = await conflict(other);
  await dialog(other).getByRole("button", { name: "Save as copy" }).click();
  await expect(other).toHaveURL((url) => url.pathname.startsWith("/r/") && decodeURIComponent(url.pathname.slice(3)) !== id);
  await expect(other.getByLabel("Report name")).toHaveValue(`${mine} (copy)`);
  await expect(dialog(other)).toHaveCount(0);
  expect(await serverName(page, id)).toBe(theirs);

  const copyId = decodeURIComponent(new URL(other.url()).pathname.slice(3));
  expect(await serverName(page, copyId)).toBe(`${mine} (copy)`);
  await page.reload();
  await expect(page.getByLabel("Report name")).toHaveValue(theirs);
});
