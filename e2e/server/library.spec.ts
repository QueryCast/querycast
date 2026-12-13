import { expect, test } from "@playwright/test";

test("a report created in the app is stored on the server and reopens from it", async ({ page, request }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  const url = page.url();
  const id = decodeURIComponent(new URL(url).pathname.slice(3));

  const name = `Server report ${Date.now()}`;
  await page.getByLabel("Report name").fill(name);
  await page.getByLabel("Report name").blur();

  await expect
    .poll(async () => {
      const stored = await (await request.get(`/api/reports/${encodeURIComponent(id)}`)).json();
      return stored.name;
    })
    .toBe(name);

  const local = await page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    if (!dbs.some((db) => db.name === "querycast")) return [];
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("querycast");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains("reports")) return [];
      return await new Promise<unknown[]>((resolve, reject) => {
        const req = db.transaction("reports", "readonly").objectStore("reports").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  });
  expect(local).toEqual([]);

  await page.goto("/");
  await expect(page.getByText(name)).toBeVisible();
  // Not `.first()`: other specs run in parallel against this server and put their reports at the top of the library.
  await page.locator(`a[href="/r/${encodeURIComponent(id)}"]`).click();
  await expect(page).toHaveURL(url);
  await expect(page.getByLabel("Report name")).toHaveValue(name);
  await page.reload();
  await expect(page.getByLabel("Report name")).toHaveValue(name);
});

test("a missing report shows the not-found page", async ({ page }) => {
  await page.goto("/r/does-not-exist");
  await expect(page.getByRole("heading", { name: "Report not found" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to library" })).toBeVisible();
});

test("library error state lets the user retry and load reports", async ({ page }) => {
  let fail = true;
  await page.route("**/api/reports", (route) => {
    if (fail && route.request().method() === "GET") {
      fail = false;
      return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"boom"}' });
    }
    return route.fallback();
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Could not load reports" })).toBeVisible();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible();
});

test("rename, duplicate and delete in the library change what the server stores", async ({ page, request }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  const id = decodeURIComponent(new URL(page.url()).pathname.slice(3));
  await page.goto("/");

  const title = `Library actions ${Date.now()}`;
  const row = (name: string) => page.getByRole("listitem").filter({ hasText: name });
  const createdRow = page.getByRole("listitem").filter({ has: page.locator(`a[href="/r/${encodeURIComponent(id)}"]`) });
  await createdRow.getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const renameInput = page.getByRole("textbox", { name: "Report name" });
  await renameInput.fill(title);
  await renameInput.press("Enter");
  await expect(row(title)).toBeVisible();
  expect((await (await request.get(`/api/reports/${encodeURIComponent(id)}`)).json()).name).toBe(title);

  await row(title).getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(row(`${title} (copy)`)).toBeVisible();
  expect((await (await request.get("/api/reports")).json()).filter((r: { name: string }) => r.name === `${title} (copy)`)).toHaveLength(1);

  await row(`${title} (copy)`).getByRole("button", { name: /Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("dialog", { name: "Delete report" }).getByRole("button", { name: "Delete" }).click();
  await expect(row(`${title} (copy)`)).toHaveCount(0);
  expect((await request.get(`/api/reports/${encodeURIComponent(id)}`)).status()).toBe(200);
  expect((await (await request.get("/api/reports")).json()).some((r: { name: string }) => r.name === `${title} (copy)`)).toBe(false);
});

test("double-clicking New report sends only one create request and shows Creating… feedback", async ({ page }) => {
  let creates = 0;
  let releaseCreate: (() => void) | null = null;
  await page.route("**/api/reports", async (route) => {
    if (route.request().method() === "POST") {
      creates += 1;
      if (creates === 1 && !releaseCreate) {
        await new Promise<void>((resolve) => {
          releaseCreate = resolve;
        });
      }
    }
    await route.fallback();
  });

  await page.goto("/");
  await expect(page.getByRole("button", { name: "New report" })).toBeVisible();
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("New report"));
    btn?.click();
    btn?.click();
  });

  await expect(page.getByRole("button", { name: /Creating/ })).toBeDisabled();
  expect(creates).toBe(1);
  releaseCreate!();
  await expect(page).toHaveURL(/\/r\//);
  expect(creates).toBe(1);
});
