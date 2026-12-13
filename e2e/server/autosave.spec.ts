import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const serverPort = Number(process.env.PW_SERVER_PORT ?? 8099);
const dbFile = join(tmpdir(), `querycast-e2e-${serverPort}`, "querycast.db");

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

async function stopSaves(page: Page) {
  await page.route(
    (url) => /^\/api\/reports\/[^/]+$/.test(url.pathname),
    (route) => (route.request().method() === "PUT" ? route.abort("connectionrefused") : route.fallback()),
  );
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

test("edits save by themselves after about a second, with autosizing name box, status indicator, and Export menu", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const id = await newReport(page);
  await expect(status(page)).toHaveText("Saved");
  await expect(page.getByRole("button", { name: /^save$/i })).toHaveCount(0);

  await expect(page.getByRole("button", { name: "Export with data" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "More actions" })).toBeHidden();
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await expect(page.getByRole("menuitem")).toHaveCount(3);
  await expect(page.getByRole("menuitem", { name: /Report file/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Report with data/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Print or save as PDF/ })).toBeVisible();
  await page.keyboard.press("Escape");

  const nameBox = page.getByLabel("Report name");
  const gap = async () => {
    const name = (await nameBox.boundingBox())!;
    const saved = (await status(page).boundingBox())!;
    return saved.x - (name.x + name.width);
  };
  const short = (await nameBox.boundingBox())!.width;
  expect(await gap()).toBeLessThan(16);

  const name = `Autosaved ${Date.now()} quarterly revenue`;
  const before = Date.now();
  await rename(page, name);
  await expect.poll(() => serverName(page, id), { timeout: 8000 }).toBe(name);
  expect(Date.now() - before).toBeGreaterThan(900); // debounced about 1 s, not on every keystroke
  await expect(status(page)).toHaveText("Saved");
  expect((await nameBox.boundingBox())!.width).toBeGreaterThan(short);
  expect(await gap()).toBeLessThan(16);

  await rename(page, "A very long report name that goes on and on well past anything that fits in the top bar");
  await expect(status(page)).toHaveText("Saved");
  expect((await nameBox.boundingBox())!.width).toBeLessThanOrEqual(360);
  expect(await gap()).toBeLessThan(16);
});

test("the indicator says Saving… while a save is in flight", async ({ page }) => {
  const id = await newReport(page);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => /^\/api\/reports\/[^/]+$/.test(url.pathname),
    async (route) => {
      if (route.request().method() === "PUT") await gate;
      await route.fallback();
    },
  );
  const name = `Slow ${Date.now()}`;
  await rename(page, name);
  await expect(status(page)).toHaveText("Saving…");
  release();
  await expect(status(page)).toHaveText("Saved");
  expect(await serverName(page, id)).toBe(name);
});

test("changes made while the server is unreachable are kept on this device and replayed when it is back", async ({ page }) => {
  const id = await newReport(page);
  const original = await serverName(page, id);
  await stopSaves(page);

  const name = `Written offline ${Date.now()}`;
  await rename(page, name);
  await expect(status(page)).toHaveText("Offline: changes kept on this device");
  expect(await serverName(page, id)).toBe(original);
  expect(await unsavedIds(page)).toEqual([id]);

  const later = `${name} (again)`;
  await rename(page, later);
  await expect(status(page)).toHaveText("Offline: changes kept on this device");

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await expect(status(page)).toHaveText("Saved", { timeout: 20_000 });
  expect(await serverName(page, id)).toBe(later);
  expect(await unsavedIds(page)).toEqual([]);
});

test("closing and reopening during an outage shows the buffered copy (even when reads fail) and replays once back online", async ({ page }) => {
  const id = await newReport(page);
  await stopSaves(page);
  const name = `Survives a reload ${Date.now()}`;
  await rename(page, name);
  await expect(status(page)).toHaveText("Offline: changes kept on this device");
  expect(await serverName(page, id)).not.toBe(name);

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

test("report versions: one while editing, then one when the editor closes", async ({ page }) => {
  const id = await newReport(page);
  const versions = () => {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      return db.prepare("select kind, rev from report_versions where report_id = ? order by created_at, rev").all(id) as { kind: string; rev: number }[];
    } finally {
      db.close();
    }
  };

  for (const n of [1, 2, 3]) {
    await rename(page, `Versioned ${n} ${Date.now()}`);
    await expect(status(page)).toHaveText("Saved");
    await expect.poll(async () => (await (await page.request.get(`/api/reports/${encodeURIComponent(id)}`)).json()).rev).toBe(n + 1);
  }
  expect(versions()).toEqual([{ kind: "edit", rev: 2 }]);

  await page.goto("/");
  await expect.poll(versions).toEqual([
    { kind: "edit", rev: 2 },
    { kind: "close", rev: 4 },
  ]);
});
