import { expect, test, type Browser, type Page } from "@playwright/test";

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

test("an offline replay that conflicts shows the same dialog", async ({ browser, page }) => {
  const id = await newReport(page);
  await page.route(
    (url) => /^\/api\/reports\/[^/]+$/.test(url.pathname),
    (route) => (route.request().method() === "PUT" ? route.abort("connectionrefused") : route.fallback()),
  );
  const mine = `Written offline ${Date.now()}`;
  await rename(page, mine);
  await expect(status(page)).toHaveText("Offline: changes kept on this device");

  const theirs = await saveFromAnotherBrowser(browser, page.url(), id);

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await expect(dialog(page)).toBeVisible({ timeout: 40_000 });
  expect(await serverName(page, id)).toBe(theirs);

  await dialog(page).getByRole("button", { name: "Save as copy" }).click();
  await expect(page).toHaveURL((url) => url.pathname.startsWith("/r/") && decodeURIComponent(url.pathname.slice(3)) !== id);
  await expect(page.getByLabel("Report name")).toHaveValue(`${mine} (copy)`);
  expect(await serverName(page, id)).toBe(theirs);
});

test("a replay on opening that conflicts shows the dialog, and Reload opens the other change", async ({ browser, page }) => {
  const id = await newReport(page);
  await page.route(
    (url) => /^\/api\/reports\/[^/]+$/.test(url.pathname),
    (route) => (route.request().method() === "PUT" ? route.abort("connectionrefused") : route.fallback()),
  );
  await rename(page, `Written offline ${Date.now()}`);
  await expect(status(page)).toHaveText("Offline: changes kept on this device");
  const theirs = await saveFromAnotherBrowser(browser, page.url(), id);
  await page.unrouteAll({ behavior: "ignoreErrors" });

  await page.reload();
  await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
  await dialog(page).getByRole("button", { name: "Reload" }).click();
  await expect(page.getByLabel("Report name")).toHaveValue(theirs);
  await expect(status(page)).toHaveText("Saved");
  await page.reload();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByLabel("Report name")).toHaveValue(theirs);
});

async function saveFromAnotherBrowser(browser: Browser, url: string, id: string): Promise<string> {
  const context = await browser.newContext({ baseURL: new URL(url).origin });
  try {
    const page = await context.newPage();
    await page.goto(url);
    await expect(page.getByLabel("Report name")).toBeVisible();
    const name = `Theirs ${Date.now()}`;
    await rename(page, name);
    await expect(status(page)).toHaveText("Saved");
    await expect.poll(() => serverName(page, id)).toBe(name);
    return name;
  } finally {
    await context.close();
  }
}
