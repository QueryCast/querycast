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

/** Both tabs change the name while `other` can't reach the server, so they meet when it can again. */
async function conflict(page: Page) {
  const id = await newReport(page);
  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(other.getByLabel("Report name")).toBeVisible();
  await other.route("**/api/reports/**", (route) => route.abort());
  const theirs = `Theirs ${Date.now()}`;
  await rename(page, theirs);
  await expect.poll(() => serverName(page, id)).toBe(theirs);
  const mine = `Mine ${Date.now()}`;
  await rename(other, mine);
  await expect(status(other)).toHaveText(/Offline/);
  await other.unroute("**/api/reports/**");
  await expect(dialog(other)).toBeVisible({ timeout: 15_000 });
  return { id, other, theirs, mine };
}

test("a change made in one tab appears in the other, which keeps saving", async ({ page }) => {
  const id = await newReport(page);
  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(other.getByLabel("Report name")).toBeVisible();
  await rename(page, "From the first tab");
  await other.bringToFront();
  await expect(other.getByLabel("Report name")).toHaveValue("From the first tab", { timeout: 15_000 });
  await rename(other, "From the second tab");
  await expect.poll(() => serverName(page, id)).toBe("From the second tab");
  await expect(dialog(other)).toHaveCount(0);
});

test("two tabs that changed the same thing ask which to keep (Escape blocked), and Use theirs drops this tab's change", async ({ page }) => {
  const { id, other, theirs } = await conflict(page);
  await expect(dialog(other)).toContainText("The report's name");
  await expect(status(other)).toHaveText("Not saved");
  expect(await serverName(page, id)).toBe(theirs);
  await other.keyboard.press("Escape");
  await expect(dialog(other)).toBeVisible();

  await dialog(other).getByRole("button", { name: "Use theirs" }).click();
  await expect(dialog(other)).toHaveCount(0);
  await expect(other.getByLabel("Report name")).toHaveValue(theirs);
  await expect(status(other)).toHaveText("Saved");
  expect(await serverName(page, id)).toBe(theirs);
});

test("Keep mine saves this tab's version", async ({ page }) => {
  const { id, other, mine } = await conflict(page);
  await dialog(other).getByRole("button", { name: "Keep mine" }).click();
  await expect(dialog(other)).toHaveCount(0);
  await expect.poll(() => serverName(page, id)).toBe(mine);
});

test("Save as copy keeps both: the other change stays, this tab's version opens as a new report", async ({ page }) => {
  const { id, other, theirs, mine } = await conflict(page);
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
