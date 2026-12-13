import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { openDataPanel } from "./sampleCsv";

const chip = (page: Page) => page.locator("[data-filter-chip]");

async function buildDashboard(page: Page, info: TestInfo) {
  const csv = info.outputPath("sales.csv");
  await mkdir(dirname(csv), { recursive: true });
  await writeFile(
    csv,
    [
      "region,revenue,ordered",
      "APAC,20,01/03/2024",
      "EMEA,25,02/03/2024",
      "Americas,30,03/03/2024",
      "APAC,22,14/03/2024",
      "EMEA,28,15/03/2024",
      "Americas,35,28/03/2024",
    ].join("\n"),
  );

  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles(csv);
  const close = page.getByRole("button", { name: "Close", exact: true });
  await expect(close).toBeVisible();
  await close.click();
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: /Bar chart/ }).click();
  const bar = page.locator("[data-widget-id]").first();
  await expect(bar.locator("canvas").first()).toBeVisible();
  return { csv, bar };
}

async function clickBar(page: Page, bar: Locator) {
  await expect(bar.locator(".opacity-50")).toHaveCount(0);
  await expect(bar.locator('[data-echarts="ready"]')).toBeVisible();
  const box = await bar.boundingBox();
  if (!box) throw new Error("Chart is outside the viewport");
  await page.mouse.click(box.x + box.width * 0.53, box.y + box.height * 0.65);
}

async function readDraft(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    if (!dbs.some((db) => db.name === "querycast")) return null;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("querycast");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains("reports")) return null;
      const records = await new Promise<Array<{ updatedAt: string; json: string }>>((resolve, reject) => {
        const req = db.transaction("reports", "readonly").objectStore("reports").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return records[0]?.json ?? null;
    } finally {
      db.close();
    }
  });
}

async function clearAllIndexedDb(page: Page) {
  await page.evaluate(async () => {
    await Promise.all((await indexedDB.databases()).map(({ name }) => new Promise<void>((resolve, reject) => {
      if (!name) {
        resolve();
        return;
      }
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error(`IndexedDB deletion blocked: ${name}`));
    })));
  });
}

async function clearFileCache(page: Page) {
  await page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    if (!dbs.some((db) => db.name === "querycast")) return;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("querycast");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains("files")) return;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("files", "readwrite");
        tx.objectStore("files").clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  });
}

async function readIdb(page: Page, store: "reports" | "files" | "drafts"): Promise<Array<{ key: string; value: unknown }>> {
  return page.evaluate(async (storeName) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("querycast");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains(storeName)) return [];
      const tx = db.transaction(storeName, "readonly");
      const objectStore = tx.objectStore(storeName);
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = objectStore.getAllKeys();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const values = await new Promise<unknown[]>((resolve, reject) => {
        const req = objectStore.getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return await Promise.all(
        keys.map(async (key, i) => {
          const value = values[i] as { blob?: Blob } | undefined;
          return { key: String(key), value: value?.blob ? await value.blob.text() : value };
        }),
      );
    } finally {
      db.close();
    }
  }, store);
}

test("CSV dashboard exports and imports byte-identically after clearing browser storage", async ({ page }, info) => {
  const { csv, bar } = await buildDashboard(page, info);
  await clickBar(page, bar);
  await expect(chip(page)).toContainText("Region");
  await page.getByRole("button", { name: "Clear all" }).click();

  await page.locator(".qc-page").click({ position: { x: 5, y: 5 } });
  await page.getByRole("button", { name: "Midnight" }).click();
  await expect(page.locator(".qc-canvas")).toHaveCSS("background-color", "rgb(13, 17, 23)");
  await expect(bar.locator(".qc-card")).toHaveCSS("background-color", "rgb(22, 27, 38)");
  await expect.poll(() => bar.locator("canvas").evaluateAll((elements) => elements.some((element) => {
    if (!(element instanceof HTMLCanvasElement)) return false;
    const pixels = element.getContext("2d")?.getImageData(0, 0, element.width, element.height).data;
    if (!pixels) return false;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] === 96 && pixels[i + 1] === 165 && pixels[i + 2] === 250 && pixels[i + 3] === 255) return true;
    }
    return false;
  }))).toBe(true);

  const before = await page.evaluate(() => window.__qc.serialize());
  expect(before).toContain("%d/%m/%Y");
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export", exact: true }).click().then(() => page.getByRole("menuitem", { name: /Report file/ }).click());
  const download = await downloadPromise;
  const reportFile = info.outputPath(download.suggestedFilename());
  await download.saveAs(reportFile);
  expect(await readFile(reportFile, "utf8")).toBe(before);

  await expect.poll(() => readDraft(page)).toBe(before);
  await clearAllIndexedDb(page);
  await page.evaluate(() => localStorage.clear());
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page.getByRole("heading", { name: "Add your data" })).toBeVisible();

  const importer = page.getByLabel("Import report file");
  await importer.setInputFiles(reportFile);
  const notices = page.getByRole("region", { name: "Data source notices" });
  const reattach = notices.getByRole("button", { name: "Re-attach sales.csv" });
  await expect(reattach).toBeVisible();
  await expect((await openDataPanel(page)).getByRole("button", { name: "Re-attach sales.csv" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("data-panel")).toHaveCount(0);
  const picker = page.waitForEvent("filechooser");
  await reattach.click();
  await (await picker).setFiles(csv);
  await expect(bar.locator("canvas").first()).toBeVisible();
  await expect(notices).toHaveCount(0);
  expect(await page.evaluate(() => window.__qc.serialize())).toBe(before);

  await importer.setInputFiles({ name: "broken.json", mimeType: "application/json", buffer: Buffer.from("{") });
  const error = page.getByRole("alert");
  await expect(error).toContainText("Invalid JSON");
  await error.getByRole("button", { name: "Dismiss import error" }).click();
  await expect(error).toHaveCount(0);

  await expect.poll(() => readDraft(page)).toBe(before);
  await clearFileCache(page);
  await page.reload();
  await expect(reattach).toBeVisible();
  await notices.locator("input[type=file]").setInputFiles({
    name: "updated.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("revenue,region,extra\n30,EMEA,a\n25,Americas,b\n40,APAC,c"),
  });
  await expect(notices).toContainText("columns differ from the saved fields");
  await expect(bar.locator("canvas").first()).toBeVisible();
  expect(before).toContain('"rowCount": 6');
  expect(await page.evaluate(() => window.__qc.serialize())).toBe(before.replace('"rowCount": 6', '"rowCount": 3'));
});

test("view mode opens directly from the URL, supports filtering, and locks widgets", async ({ page }, info) => {
  const { bar } = await buildDashboard(page, info);
  const report = await page.evaluate(() => window.__qc.serialize());
  await expect.poll(() => readDraft(page)).toBe(report);
  await page.goto(`${page.url()}#view`);
  await page.reload();

  await expect(page.getByRole("heading", { name: "Untitled report" })).toBeVisible();
  await expect(page.locator("[data-data-menu]")).toHaveCount(0);
  await expect(page.locator("aside")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add", exact: true })).toHaveCount(0);
  await expect(bar.locator("canvas").first()).toBeVisible();
  await clickBar(page, bar);
  await expect(chip(page)).toContainText("Region");
  await expect(bar.locator("[data-selected]")).toHaveCount(0);

  const box = await bar.boundingBox();
  if (!box) throw new Error("Chart is outside the viewport");
  await page.mouse.move(box.x + 20, box.y + 12);
  await page.mouse.down();
  await page.mouse.move(box.x + 210, box.y + 150, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+d");
  await page.keyboard.press("Delete");
  expect(await bar.boundingBox()).toEqual(box);
  expect(await page.evaluate(() => window.__qc.serialize())).toBe(report);

  await page.getByLabel("Import report file").setInputFiles({
    name: "view.querycast.json",
    mimeType: "application/json",
    buffer: Buffer.from(report),
  });
  await expect(chip(page)).toHaveCount(0);
  await expect(page).toHaveURL(/#view$/);
  await expect(page.locator("aside")).toHaveCount(0);
  await expect(page.locator("[data-data-menu]")).toHaveCount(0);
  await expect(bar.locator("canvas").first()).toBeVisible();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.locator("aside")).toHaveCount(1);
  await expect(page.locator("[data-data-menu]")).toHaveCount(1);
  await expect(page).not.toHaveURL(/#view$/);
  const imported = await page.evaluate(() => window.__qc.serialize());
  expect(JSON.parse(imported).id).not.toBe(JSON.parse(report).id);
  expect(imported).toBe(report.replace(JSON.parse(report).id, JSON.parse(imported).id));
  await expect.poll(async () => (await readIdb(page, "reports")).length).toBe(2);

  await expect(page.getByRole("button", { name: "New report" })).toHaveCount(0);
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page.getByRole("heading", { name: "Add your data" })).toBeVisible();
  await expect.poll(async () => (await readIdb(page, "reports")).length).toBe(3);
});

test("a ~10 MB report autosaves to IndexedDB and reopens intact after reload", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page.getByRole("heading", { name: "Add your data" })).toBeVisible();

  const expectedLength = await page.evaluate(() => {
    const qc = (window as unknown as {
      __qc: {
        serialize(): string;
        doc: {
          getState(): {
            report: Record<string, unknown> & { pages: Array<Record<string, unknown> & { widgets: unknown[] }> };
            loadReport(r: unknown): void;
          };
        };
      };
    }).__qc;
    const base = structuredClone(qc.doc.getState().report);
    const chunk = "X".repeat(512 * 1024);
    base.name = "10MB Report";
    base.pages[0]!.widgets = Array.from({ length: 20 }, (_, i) => ({
      id: `w_${i}`,
      type: "scorecard",
      dataSourceId: "ds_1",
      layout: { x: 0, y: i * 4, w: 6, h: 4 },
      query: { dimensions: [], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
      style: { title: `${i}:${chunk}` },
    }));
    qc.doc.getState().loadReport(base);
    return qc.serialize().length;
  });
  expect(expectedLength).toBeGreaterThan(10 * 1024 * 1024);

  await expect.poll(async () => (await readDraft(page))?.length ?? 0).toBe(expectedLength);
  expect(await page.evaluate(() => localStorage.getItem("querycast:draft:v1"))).toBeNull();
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.reload();
  await expect(page.getByLabel("Report library")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__qc.serialize().length)).toBe(expectedLength);
  expect(await page.evaluate(() => window.__qc.doc.getState().report.pages[0]!.widgets.length)).toBe(20);
});

test("a failed autosave surfaces an alert to the user and clears on recovery", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page.getByRole("heading", { name: "Add your data" })).toBeVisible();

  await page.evaluate(() => {
    const origPut = IDBObjectStore.prototype.put;
    const w = window as unknown as { __failPut?: boolean; __restorePut?: () => void };
    w.__failPut = true;
    w.__restorePut = () => {
      IDBObjectStore.prototype.put = origPut;
    };
    IDBObjectStore.prototype.put = function (...args: Parameters<typeof origPut>) {
      if (w.__failPut) {
        throw new DOMException("Simulated storage quota exceeded", "QuotaExceededError");
      }
      return origPut.apply(this, args);
    };
    (window as unknown as { __qc: { doc: { getState(): { setReportName(name: string): void } } } }).__qc.doc
      .getState()
      .setReportName("Unsaved Edit");
  });

  const alert = page.getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("Could not save draft");
  await expect(alert).toContainText(/storage is full/i);

  await alert.getByRole("button", { name: "Dismiss save error" }).click();
  await expect(alert).toHaveCount(0);

  await page.evaluate(() => {
    (window as unknown as { __qc: { doc: { getState(): { setReportName(name: string): void } } } }).__qc.doc
      .getState()
      .setReportName("Still Unsaved");
  });
  await expect(alert).toBeVisible();

  await page.evaluate(() => {
    const w = window as unknown as { __failPut?: boolean; __restorePut?: () => void };
    w.__failPut = false;
    w.__restorePut?.();
    (window as unknown as { __qc: { doc: { getState(): { setReportName(name: string): void } } } }).__qc.doc
      .getState()
      .setReportName("Recovered Save");
  });
  await expect(alert).toHaveCount(0);
  await expect.poll(() => readDraft(page)).toContain('"name": "Recovered Save"');
});
