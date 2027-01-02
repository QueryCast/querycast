import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";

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

async function freshPage(browser: Browser, baseURL: string) {
  const context = await browser.newContext({ baseURL });
  return { page: await context.newPage(), close: () => context.close() };
}

test("adding an image uploads it to the blob store, opens in a fresh context and #view, and exports embedded", async ({
  page,
  browser,
  request,
}, info) => {
  const id = await newReportWithData(page);
  await addImage(page, "logo.png", makeSolidPng(8, 6, 37, 99, 235));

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
    type: string;
    sha256: string;
    download: { url: string };
  };
  expect(meta.type).toBe("image/png");
  expect(meta.download.url).toMatch(/^\/blobs\/.+\?.*sig=/);

  const other = await freshPage(browser, info.project.use.baseURL!);
  const blobDownloads: string[] = [];
  other.page.on("request", (req) => {
    if (req.method() === "GET" && req.url().includes(`/blobs/`) && req.url().includes(meta.sha256)) blobDownloads.push(req.url());
  });

  await other.page.goto(`/r/${encodeURIComponent(id)}`);
  const editImg = other.page.locator(`[data-widget-id="${savedWidget!.id}"] img`);
  await expect(editImg).toBeVisible({ timeout: 15_000 });
  await expect(editImg).toHaveAttribute("alt", "Acme server logo");
  await expect(editImg).toHaveAttribute("data-image-fit", "fill");
  await expect.poll(() => editImg.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight }))).toEqual({ w: 8, h: 6 });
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

test("pasting an oversized image downscales it under the size cap and stores it in the blob store", async ({ page, request }) => {
  const id = await newReportWithData(page);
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

  let pasted: ImageWidget | undefined;
  await expect
    .poll(async () => {
      pasted = imageWidgetsOf(await storedReport(request, id))[0];
      return pasted?.image?.fileId;
    }, { timeout: 30_000 })
    .toMatch(/^img_/);

  expect(pasted!.image!.src).toBeUndefined();
  const img = page.locator(`[data-widget-id="${pasted!.id}"] img`);
  await expect(img).toBeVisible();
  const dims = await img.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight }));
  expect(Math.max(dims.w, dims.h)).toBeLessThanOrEqual(1600);
  expect(dims.w / dims.h).toBeCloseTo(1.5, 1);

  const meta = (await (await request.get(`/api/reports/${encodeURIComponent(id)}/files/${encodeURIComponent(pasted!.image!.fileId!)}`)).json()) as {
    download: { url: string };
  };
  const storedBytes = await (await request.get(meta.download.url)).body();
  expect(storedBytes.byteLength).toBeLessThanOrEqual(500 * 1024);
  await expect(page.getByRole("region", { name: "Notifications" })).toHaveCount(0);
});
