import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { openReportWithCsv, TINY_SALES_CSV } from "./sampleCsv";

type ImageContent = { fileId?: string; src?: string; fit: string; alt: string };
type Widget = { id: string; kind?: string; layout: { x: number; y: number; w: number; h: number }; image?: ImageContent };
type ReportDoc = { id: string; pages: { id: string; widgets: Widget[] }[] };
type Qc = {
  serialize(): string;
  doc: { getState(): { report: ReportDoc; history: { past: unknown[] }; loadReport(report: unknown): void } };
  ui: { getState(): { selectedWidgetId: string | null } };
};
const widgets = (page: Page) => page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.doc.getState().report.pages[0]!.widgets);
const images = async (page: Page) => (await widgets(page)).filter((w) => w.kind === "image");
const history = (page: Page) => page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.doc.getState().history.past.length);
const selected = (page: Page) => page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.ui.getState().selectedWidgetId);
const reportId = (page: Page) => page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.doc.getState().report.id);

const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeSizedPng(targetBytes: number, seed: number): Buffer {
  const iendLen = 12; // 4 length + 4 "IEND" + 4 CRC
  const overhead = PIXEL_PNG.length + 12; // new chunk's length + type + crc
  const payloadLen = Math.max(8, targetBytes - overhead);
  const typeAndData = Buffer.alloc(4 + payloadLen);
  typeAndData.write("tEXt", 0, "ascii");
  typeAndData.write(`k${seed}\0`, 4, "ascii");
  for (let i = 4 + `k${seed}\0`.length; i < typeAndData.length; i++) {
    typeAndData[i] = 65 + ((i + seed * 7) % 26);
  }
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payloadLen, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([PIXEL_PNG.subarray(0, PIXEL_PNG.length - iendLen), lenBuf, typeAndData, crcBuf, PIXEL_PNG.subarray(PIXEL_PNG.length - iendLen)]);
}

async function readLatestReport(page: Page): Promise<{ id: string; json: string } | null> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("querycast");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains("reports")) return null;
      const records = await new Promise<Array<{ id: string; updatedAt: string; json: string }>>((resolve, reject) => {
        const req = db.transaction("reports", "readonly").objectStore("reports").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return records[0] ? { id: records[0].id, json: records[0].json } : null;
    } finally {
      db.close();
    }
  });
}

async function readStoredFileInfo(page: Page, scopeId: string, fileId: string): Promise<{ size: number; type: string } | null> {
  return page.evaluate(async ([rId, fId]) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("querycast");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains("files")) return null;
      const rec = await new Promise<{ blob: Blob; type: string } | undefined>((resolve, reject) => {
        const req = db.transaction("files", "readonly").objectStore("files").get(`${rId}/${fId}`);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return rec ? { size: rec.blob.size, type: rec.type || rec.blob.type } : null;
    } finally {
      db.close();
    }
  }, [scopeId, fileId] as const);
}

async function exportReportJson(page: Page): Promise<string> {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Export", exact: true }).click().then(() => page.getByRole("menuitem", { name: /Report file/ }).click()),
  ]);
  const filePath = await download.path();
  if (!filePath) throw new Error("Expected download path");
  return readFileSync(filePath, "utf8");
}

test("images: file store, undo add/replace/delete, large paste, reflow, export/import round trip, reload", async ({ page }) => {
  await openReportWithCsv(page, TINY_SALES_CSV);

  const before = await history(page);
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("option", { name: /Image/ }).click()]);
  await chooser.setFiles({ name: "logo.png", mimeType: "image/png", buffer: PIXEL_PNG });
  await expect.poll(async () => (await images(page)).length).toBe(1);
  await expect.poll(() => history(page)).toBe(before + 1);
  const logo = (await images(page))[0]!;
  expect(logo.image).toMatchObject({ fit: "fit", alt: "" });
  expect(logo.image!.fileId).toMatch(/^img_/);
  expect(logo.image!.src).toBeUndefined();
  expect(await selected(page)).toBe(logo.id);

  const logoImg = page.locator(`[data-widget-id="${logo.id}"] img`);
  await expect(logoImg).toBeVisible();
  await expect.poll(() => logoImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);

  await page.getByRole("button", { name: /^Undo/ }).click();
  await expect.poll(async () => (await images(page)).length).toBe(0);
  await page.getByRole("button", { name: /^Redo/ }).click();
  await expect.poll(async () => (await images(page)).length).toBe(1);
  await expect(logoImg).toBeVisible();

  await page.locator(`[data-widget-id="${logo.id}"]`).click();
  await expect(page.getByRole("radiogroup", { name: "Fit" })).toBeVisible();
  for (const [label, fit, css] of [["Fill", "fill", "cover"], ["Stretch", "stretch", "fill"], ["Fit", "fit", "contain"]] as const) {
    await page.getByRole("radiogroup", { name: "Fit" }).getByRole("radio", { name: label }).click();
    await expect(logoImg).toHaveAttribute("data-image-fit", fit);
    await expect(logoImg).toHaveCSS("object-fit", css);
  }
  const afterFit = await history(page);
  await page.getByLabel("Alt text").fill("Acme logo");
  await expect(logoImg).toHaveAttribute("alt", "Acme logo");
  expect(await history(page)).toBe(afterFit + 1);

  const twoByTwoPng = await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 4;
    c.height = 4;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#2563eb";
    ctx.fillRect(0, 0, 4, 4);
    const blob = await new Promise<Blob>((resolve) => c.toBlob((b) => resolve(b!), "image/png"));
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  await page.getByLabel("Replace image file").setInputFiles({
    name: "logo-v2.png",
    mimeType: "image/png",
    buffer: Buffer.from(twoByTwoPng),
  });
  await expect.poll(async () => (await images(page))[0]!.image?.fileId).not.toBe(logo.image!.fileId);
  const replacedFileId = (await images(page))[0]!.image!.fileId!;
  await expect.poll(() => logoImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(4);
  await expect(logoImg).toHaveAttribute("alt", "Acme logo");

  await page.getByRole("button", { name: /^Undo/ }).click();
  await expect.poll(async () => (await images(page))[0]!.image?.fileId).toBe(logo.image!.fileId);
  await expect.poll(() => logoImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
  await page.getByRole("button", { name: /^Redo/ }).click();
  await expect.poll(async () => (await images(page))[0]!.image?.fileId).toBe(replacedFileId);
  await expect.poll(() => logoImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(4);

  await page.getByRole("button", { name: "Delete (Del)" }).click();
  await expect.poll(async () => (await images(page)).length).toBe(0);
  await page.getByRole("button", { name: /^Undo/ }).click();
  await expect.poll(async () => (await images(page)).length).toBe(1);
  await expect(logoImg).toBeVisible();
  await expect.poll(() => logoImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(4);

  await page.locator(".qc-canvas").click({ position: { x: 5, y: 5 } });
  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 2400;
    canvas.height = 1600;
    const ctx = canvas.getContext("2d")!;
    const data = ctx.createImageData(canvas.width, canvas.height);
    for (let i = 0; i < data.data.length; i += 4) {
      data.data[i] = Math.random() * 255;
      data.data[i + 1] = Math.random() * 255;
      data.data[i + 2] = Math.random() * 255;
      data.data[i + 3] = 255;
    }
    ctx.putImageData(data, 0, 0);
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), "image/png"));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], "photo.png", { type: "image/png" }));
    document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
  });
  await expect.poll(async () => (await images(page)).length, { timeout: 30_000 }).toBe(2);
  const photo = (await images(page))[1]!;
  expect(photo.image!.fileId).toMatch(/^img_/);
  expect(photo.image!.src).toBeUndefined();
  const photoImg = page.locator(`[data-widget-id="${photo.id}"] img`);
  await expect(photoImg).toBeVisible();
  const dims = await photoImg.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight }));
  const photoStored = await readStoredFileInfo(page, await reportId(page), photo.image!.fileId!);
  expect(photoStored).toBeTruthy();
  expect(photoStored!.size).toBeLessThanOrEqual(500 * 1024);
  expect(Math.max(dims.w, dims.h)).toBeLessThanOrEqual(1600);
  expect(dims.w / dims.h).toBeCloseTo(1.5, 1);
  await expect(page.getByRole("alert")).toHaveCount(0);

  const count = (await widgets(page)).length;
  await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Choose an image"]')!;
    const transfer = new DataTransfer();
    transfer.items.add(new File(["hello"], "notes.txt", { type: "text/plain" }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(page.getByRole("alert")).toContainText("Choose a PNG, JPEG, WebP, GIF or SVG image");
  expect((await widgets(page)).length).toBe(count);
  await page.getByRole("button", { name: "Dismiss image error" }).click();

  await page.getByRole("radio", { name: "Mobile" }).click();
  await expect(page.locator(".qc-page")).toHaveAttribute("data-bp", "narrow");
  await expect(page.getByTestId("background-layer")).toHaveCount(0);
  const phoneLogo = page.locator(`[data-widget-id="${logo.id}"]`);
  const phonePhoto = page.locator(`[data-widget-id="${photo.id}"]`);
  await expect(phoneLogo.locator("img")).toBeVisible();
  const [pageBox, logoBox, photoBox] = await Promise.all([page.locator(".qc-page").boundingBox(), phoneLogo.boundingBox(), phonePhoto.boundingBox()]);
  expect(logoBox!.width).toBeGreaterThan(pageBox!.width * 0.85);
  expect(photoBox!.width).toBeGreaterThan(pageBox!.width * 0.85);
  expect(photoBox!.y).toBeGreaterThanOrEqual(logoBox!.y + logoBox!.height - 1);
  await page.getByRole("radio", { name: "Tablet" }).click();
  await expect(page.locator(".qc-page")).toHaveAttribute("data-bp", "medium");
  await expect(phonePhoto.locator("img")).toBeVisible();
  await page.getByRole("radio", { name: "Desktop" }).click();
  await expect(page.getByTestId("background-layer")).toHaveCount(1);

  const serialized = await page.evaluate(() => (window as unknown as { __qc: Qc }).__qc.serialize());
  expect(serialized).toContain('"fileId"');
  expect(serialized).not.toContain("data:image/");
  await expect.poll(async () => (await readLatestReport(page))?.json).toBe(serialized);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.reload();
  await expect(page.getByLabel("Report library")).toBeVisible();
  await expect.poll(async () => (await images(page)).length).toBe(2);
  await expect(page.locator(`[data-widget-id="${logo.id}"] img`)).toBeVisible();
  await expect(page.locator(`[data-widget-id="${logo.id}"] img`)).toHaveAttribute("alt", "Acme logo");
  await expect.poll(() => page.locator(`[data-widget-id="${logo.id}"] img`).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(4);
  await expect(page.locator(`[data-widget-id="${photo.id}"] img`)).toBeVisible();

  const firstExport = await exportReportJson(page);
  expect(firstExport).toContain("data:image/");
  expect(firstExport).not.toContain('"fileId"');
  const firstExportImages = (JSON.parse(firstExport) as ReportDoc).pages[0]!.widgets.filter((w) => w.kind === "image");
  expect(firstExportImages).toHaveLength(2);

  const beforeImportId = await reportId(page);
  await page.getByLabel("Import report file").setInputFiles({
    name: "roundtrip.querycast.json",
    mimeType: "application/json",
    buffer: Buffer.from(firstExport, "utf8"),
  });
  await expect.poll(() => reportId(page)).not.toBe(beforeImportId);
  await expect.poll(async () => (await images(page)).length).toBe(2);
  for (const w of await images(page)) {
    expect(w.image!.fileId).toMatch(/^img_/);
    expect(w.image!.src).toBeUndefined();
    await expect(page.locator(`[data-widget-id="${w.id}"] img`)).toBeVisible();
  }
  const importedSaved = await readLatestReport(page);
  expect(importedSaved!.json).not.toContain("data:image/");

  const secondExport = await exportReportJson(page);
  const secondExportImages = (JSON.parse(secondExport) as ReportDoc).pages[0]!.widgets.filter((w) => w.kind === "image");
  expect(secondExportImages.map((w) => w.image)).toStrictEqual(firstExportImages.map((w) => w.image));
});

test("images: legacy report with five 500 KB embedded images migrates on open to a report document under 50 KB", async ({ page }) => {
  const embeddedSrcs = Array.from({ length: 5 }, (_, i) => {
    const png = makeSizedPng(500 * 1024, i + 1);
    return `data:image/png;base64,${png.toString("base64")}`;
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open("querycast");
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const ready = db.objectStoreNames.contains("reports");
        db.close();
        return ready;
      }),
    )
    .toBe(true);

  await page.evaluate(async (srcs) => {
    const now = new Date().toISOString();
    const legacy = {
      version: 2,
      id: "rep_legacy_imgs",
      name: "Legacy Gallery",
      dataSources: [{ id: "ds_1", name: "Sales", kind: "csv", fileName: "sales.csv", fields: [] }],
      pages: [
        {
          id: "p1",
          name: "Page 1",
          widgets: srcs.map((src, i) => ({
            id: `w_img_${i}`,
            kind: "image",
            layout: { x: (i % 3) * 8, y: Math.floor(i / 3) * 4, w: 6, h: 4 },
            image: { src, fit: "fit", alt: `Legacy ${i}` },
          })),
        },
      ],
    };
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("querycast");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("reports", "readwrite");
        tx.objectStore("reports").clear();
        tx.objectStore("reports").put(
          {
            id: legacy.id,
            name: legacy.name,
            rev: 1,
            createdAt: now,
            updatedAt: now,
            json: JSON.stringify(legacy),
          },
          legacy.id,
        );
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, embeddedSrcs);

  await page.goto("/r/rep_legacy_imgs");
  await expect(page.getByRole("button", { name: "Export", exact: true })).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await images(page)).length, { timeout: 30_000 }).toBe(5);

  const migratedWidgets = await images(page);
  for (let i = 0; i < 5; i++) {
    const w = migratedWidgets[i]!;
    expect(w.image!.fileId).toMatch(/^img_/);
    expect(w.image!.src).toBeUndefined();
    const img = page.locator(`[data-widget-id="${w.id}"] img`);
    await expect(img).toBeVisible();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
    const fileInfo = await readStoredFileInfo(page, "rep_legacy_imgs", w.image!.fileId!);
    expect(fileInfo?.size).toBe(500 * 1024);
  }

  const saved = await readLatestReport(page);
  expect(saved?.id).toBe("rep_legacy_imgs");
  expect(saved!.json.length).toBeLessThan(50 * 1024);
  expect(saved!.json).not.toContain("data:image/");

  const exported = await exportReportJson(page);
  const exportedWidgets = (JSON.parse(exported) as ReportDoc).pages[0]!.widgets.filter((w) => w.kind === "image");
  expect(exportedWidgets.map((w) => w.image?.src)).toStrictEqual(embeddedSrcs);
});
