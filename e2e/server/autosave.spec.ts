import { expect, test, type Page } from "@playwright/test";

async function newReport(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  await expect(page.getByLabel("Report name")).toBeVisible();
  return decodeURIComponent(new URL(page.url()).pathname.slice(3));
}

const status = (page: Page) => page.getByRole("status").filter({ hasText: /Saved|Saving|Offline|Not saved/ });

async function serverName(page: Page, id: string): Promise<string> {
  return (await (await page.request.get(`/api/reports/${encodeURIComponent(id)}`)).json()).name;
}

async function rename(page: Page, name: string) {
  await page.getByLabel("Report name").fill(name);
  await page.getByLabel("Report name").blur();
}

async function unsavedIds(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open("querycast");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("unsaved")) {
            db.close();
            resolve([]);
            return;
          }
          const keys = db.transaction("unsaved", "readonly").objectStore("unsaved").getAllKeys();
          keys.onsuccess = () => {
            db.close();
            resolve(keys.result as string[]);
          };
          keys.onerror = () => reject(keys.error);
        };
      }),
  );
}

test("offline edits buffer in IndexedDB, survive reload while the server is unreachable, and replay once back online", async ({ page }) => {
  const id = await newReport(page);
  await expect(status(page)).toHaveText("Saved");
  const original = await serverName(page, id);

  await page.route(
    (url) => /^\/api\/reports\/[^/]+$/.test(url.pathname),
    (route) => (route.request().method() === "PUT" ? route.abort("connectionrefused") : route.fallback()),
  );

  const name = `Survives outage ${Date.now()}`;
  await rename(page, name);
  await expect(status(page)).toHaveText("Offline: changes kept on this device");
  expect(await serverName(page, id)).toBe(original);
  expect(await unsavedIds(page)).toEqual([id]);

  // Reload while even reads fail: the buffered IndexedDB copy must still open cleanly.
  await page.route(
    (url) => url.pathname.startsWith("/api/reports/"),
    (route) => route.abort("connectionrefused"),
  );
  await page.reload();
  await expect(page.getByLabel("Report name")).toHaveValue(name);
  await expect(status(page)).toHaveText("Offline: changes kept on this device");
  await expect(page.getByText(/Opening the report failed|Failed to fetch/)).toHaveCount(0);

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await expect(status(page)).toHaveText("Saved", { timeout: 20_000 });
  expect(await serverName(page, id)).toBe(name);
  expect(await unsavedIds(page)).toEqual([]);

  await page.reload();
  await expect(page.getByLabel("Report name")).toHaveValue(name);
});
