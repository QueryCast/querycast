import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";

const serverPort = Number(process.env.PW_SERVER_PORT ?? 8099);
const blobDir = join(tmpdir(), `querycast-e2e-${serverPort}`, "blobs");
const smallCsv = { name: "sales.csv", mimeType: "text/csv", buffer: Buffer.from("region,revenue\nAPAC,10\nEMEA,20\n") };

type ImageWidget = {
  id: string;
  kind: "image";
  image?: { fileId?: string; src?: string; fit: string; alt: string };
};
type StoredReport = {
  id: string;
  rev: number;
  report: {
    id: string;
    pages: { id: string; widgets: Array<{ id: string; kind?: string; image?: ImageWidget["image"] }> }[];
  };
};

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowSize] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * rowSize + 1 + x * 4;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = 255;
    }
  }
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

async function newReportWithData(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page).toHaveURL(/\/r\//);
  const id = decodeURIComponent(new URL(page.url()).pathname.slice(3));
  await page.getByLabel("Choose CSV files").setInputFiles(smallCsv);
  await expect(page.getByRole("button", { name: "Close", exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Close", exact: true }).click();
  return id;
}

async function addImage(page: Page, name: string, buffer: Buffer) {
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("option", { name: /Image/ }).click(),
  ]);
  await chooser.setFiles({ name, mimeType: "image/png", buffer });
}

const storedReport = async (request: APIRequestContext, id: string) =>
  (await (await request.get(`/api/reports/${encodeURIComponent(id)}`)).json()) as StoredReport;

function imageWidgetsOf(doc: StoredReport): ImageWidget[] {
  return doc.report.pages
    .flatMap((p) => p.widgets)
    .filter((w): w is ImageWidget => w.kind === "image");
}

async function waitForSavedImages(request: APIRequestContext, id: string, count: number): Promise<ImageWidget[]> {
  let found: ImageWidget[] = [];
  await expect
    .poll(async () => {
      found = imageWidgetsOf(await storedReport(request, id));
      return found.length;
    }, { timeout: 15_000 })
    .toBe(count);
  return found;
}

async function freshPage(browser: Browser, baseURL: string) {
  const context = await browser.newContext({ baseURL });
  return { page: await context.newPage(), close: () => context.close() };
}

function countBlobFiles(sha256: string): number {
  return readdirSync(blobDir)
    .map((workspace) => readdirSync(join(blobDir, workspace)).filter((name) => name === sha256).length)
    .reduce((sum, n) => sum + n, 0);
}

test("adding an image on a server uploads it to the blob store and opens in a fresh browser context", async ({
  page,
  browser,
  request,
}, info) => {
  const id = await newReportWithData(page);
  const logoPng = makeSolidPng(8, 6, 37, 99, 235);
  await addImage(page, "logo.png", logoPng);

  await expect(page.getByLabel("Alt text")).toBeVisible();
  await page.getByLabel("Alt text").fill("Acme server logo");
  await page.getByRole("radiogroup", { name: "Fit" }).getByRole("radio", { name: "Fill" }).click();

  let savedWidget: ImageWidget | undefined;
  await expect
    .poll(async () => {
      const doc = await storedReport(request, id);
      savedWidget = imageWidgetsOf(doc)[0];
      return savedWidget?.image;
    }, { timeout: 15_000 })
    .toMatchObject({ fit: "fill", alt: "Acme server logo" });

  expect(savedWidget!.image!.fileId).toMatch(/^img_/);
  expect(savedWidget!.image!.src).toBeUndefined();
  const fileId = savedWidget!.image!.fileId!;

  const rawReport = await (await request.get(`/api/reports/${encodeURIComponent(id)}`)).text();
  expect(rawReport).not.toContain("data:image/");

  const meta = (await (await request.get(`/api/reports/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}`)).json()) as {
    name: string;
    type: string;
    sha256: string;
    download: { url: string };
  };
  expect(meta.type).toBe("image/png");
  expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(meta.download.url).toMatch(/^\/blobs\/.+\?.*sig=/);
  const bytes = Buffer.from(await (await request.get(meta.download.url)).body());
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(existsSync(join(blobDir, readdirSync(blobDir)[0]!, meta.sha256))).toBe(true);

  const other = await freshPage(browser, info.project.use.baseURL!);
  const blobDownloads: string[] = [];
  other.page.on("request", (req) => {
    if (req.method() === "GET" && req.url().includes(`/blobs/`) && req.url().includes(meta.sha256)) {
      blobDownloads.push(req.url());
    }
  });

  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  const editImg = other.page.locator(`[data-widget-id="${savedWidget!.id}"] img`);
  await expect(editImg).toBeVisible({ timeout: 15_000 });
  await expect(editImg).toHaveAttribute("alt", "Acme server logo");
  await expect(editImg).toHaveAttribute("data-image-fit", "fill");
  await expect.poll(() => editImg.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight }))).toEqual({
    w: 8,
    h: 6,
  });
  expect(blobDownloads.length).toBeGreaterThanOrEqual(1);

  const [download] = await Promise.all([
    other.page.waitForEvent("download"),
    other.page.getByRole("button", { name: "Export", exact: true }).click().then(() => other.page.getByRole("menuitem", { name: /Report file/ }).click()),
  ]);
  const exportedJson = readFileSync((await download.path())!, "utf8");
  expect(exportedJson).toContain("data:image/png;base64,");
  expect(exportedJson).not.toContain('"fileId"');

  const viewer = await freshPage(browser, info.project.use.baseURL!);
  await viewer.page.goto(`/r/${encodeURIComponent(id)}#view`);
  const viewImg = viewer.page.locator(`[data-widget-id="${savedWidget!.id}"] img`);
  await expect(viewImg).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => viewImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(8);

  await viewer.close();
  await other.close();
});

test("identical images across reports are stored once in the blob store", async ({ page, browser, request }, info) => {
  // Unique dimensions + colour so no other test's blob can collide.
  const sharedPng = makeSolidPng(7, 5, 16, 185, 129);

  const firstId = await newReportWithData(page);
  await addImage(page, "shared.png", sharedPng);
  const [firstImg] = await waitForSavedImages(request, firstId, 1);
  const firstMeta = (await (await request.get(`/api/reports/${encodeURIComponent(firstId)}/files/${firstImg!.image!.fileId!}`)).json()) as {
    sha256: string;
    type: string;
  };
  expect(firstMeta.type).toBe("image/png");

  const secondId = await newReportWithData(page);
  const blobPuts: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "PUT" && req.url().includes("/blobs/")) blobPuts.push(req.url());
  });
  await addImage(page, "shared-again.png", sharedPng);
  const [secondImg] = await waitForSavedImages(request, secondId, 1);
  const secondMeta = (await (await request.get(`/api/reports/${encodeURIComponent(secondId)}/files/${secondImg!.image!.fileId!}`)).json()) as {
    sha256: string;
    type: string;
  };

  expect(secondMeta.sha256).toBe(firstMeta.sha256);
  expect(blobPuts).toEqual([]);
  expect(countBlobFiles(firstMeta.sha256)).toBe(1);

  expect((await request.delete(`/api/reports/${encodeURIComponent(firstId)}`)).status()).toBe(204);
  const other = await freshPage(browser, info.project.use.baseURL!);
  await other.page.goto(`/r/${encodeURIComponent(secondId)}`);
  const img = other.page.locator(`[data-widget-id="${secondImg!.id}"] img`);
  await expect(img).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight }))).toEqual({
    w: 7,
    h: 5,
  });
  await other.close();
});

test("replacing an image and importing an exported report both use the blob store cleanly", async ({
  page,
  browser,
  request,
}, info) => {
  const id = await newReportWithData(page);
  await addImage(page, "v1.png", makeSolidPng(4, 4, 239, 68, 68));
  const [v1] = await waitForSavedImages(request, id, 1);
  const v1FileId = v1!.image!.fileId!;

  await page.locator(`[data-widget-id="${v1!.id}"]`).click();
  await page.getByLabel("Replace image file").setInputFiles({
    name: "v2.png",
    mimeType: "image/png",
    buffer: makeSolidPng(10, 6, 168, 85, 247),
  });

  let v2FileId = v1FileId;
  await expect
    .poll(async () => {
      v2FileId = imageWidgetsOf(await storedReport(request, id))[0]?.image?.fileId ?? v1FileId;
      return v2FileId;
    }, { timeout: 15_000 })
    .not.toBe(v1FileId);

  const v2Meta = (await (await request.get(`/api/reports/${encodeURIComponent(id)}/files/${v2FileId}`)).json()) as {
    sha256: string;
    type: string;
  };
  expect(v2Meta.type).toBe("image/png");

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Export", exact: true }).click().then(() => page.getByRole("menuitem", { name: /Report file/ }).click()),
  ]);
  const exportedJson = readFileSync((await download.path())!, "utf8");

  await page.getByLabel("Import report file").setInputFiles({
    name: "reimport.querycast.json",
    mimeType: "application/json",
    buffer: Buffer.from(exportedJson, "utf8"),
  });
  await expect.poll(() => decodeURIComponent(new URL(page.url()).pathname.slice(3)), { timeout: 15_000 }).not.toBe(id);
  const importedId = decodeURIComponent(new URL(page.url()).pathname.slice(3));

  const [importedImg] = await waitForSavedImages(request, importedId, 1);
  expect(importedImg!.image!.fileId).toMatch(/^img_/);
  expect(importedImg!.image!.src).toBeUndefined();
  expect(countBlobFiles(v2Meta.sha256)).toBe(1);

  const other = await freshPage(browser, info.project.use.baseURL!);
  await other.page.goto(`/r/${encodeURIComponent(importedId)}`);
  const img = other.page.locator(`[data-widget-id="${importedImg!.id}"] img`);
  await expect(img).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight }))).toEqual({
    w: 10,
    h: 6,
  });
  await other.close();
});
