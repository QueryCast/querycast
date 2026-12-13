import { describe, expect, it } from "vitest";
import { createEmptyReport } from "./factory";
import {
  dataUrlBytes,
  dataUrlToFile,
  encodeUnderCap,
  fileToDataUrl,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_DIMENSION,
  isImageDataUrl,
  isImageFileId,
  referencedFileIds,
  type ImageEncoder,
} from "./images";

function dataUrl(mime: string, bytes: number): string {
  const full = Math.floor(bytes / 3);
  const rest = bytes - full * 3;
  const tail = rest === 0 ? "" : rest === 1 ? "AA==" : "AAA=";
  return `data:${mime};base64,${"A".repeat(full * 4)}${tail}`;
}

function fakeEncoder(rates: { png: number; webp: number; jpeg: number }, opts: { webp?: boolean } = {}): ImageEncoder & { calls: string[] } {
  const calls: string[] = [];
  const encode: ImageEncoder = async ({ width, height }, format) => {
    calls.push(`${format}@${width}x${height}`);
    const actual = format === "webp" && opts.webp === false ? "png" : format;
    return dataUrl(`image/${actual}`, Math.round(width * height * rates[actual]));
  };
  return Object.assign(encode, { calls });
}

describe("dataUrlBytes / isImageDataUrl", () => {
  it("measures the decoded payload", () => {
    expect(dataUrlBytes(dataUrl("image/png", 3000))).toBe(3000);
    expect(dataUrlBytes(dataUrl("image/png", 3001))).toBe(3001);
    expect(dataUrlBytes(dataUrl("image/jpeg", 3002))).toBe(3002);
    expect(dataUrlBytes("data:text/plain;base64,AAAA")).toBe(0);
  });

  it("accepts only embedded raster images", () => {
    expect(isImageDataUrl(dataUrl("image/webp", 10))).toBe(true);
    expect(isImageDataUrl("https://example.com/a.png")).toBe(false);
    expect(isImageDataUrl("data:image/svg+xml;base64,AAAA")).toBe(false);
    expect(isImageDataUrl(42)).toBe(false);
  });
});

describe("encodeUnderCap", () => {
  it("keeps a small image at its own size as a PNG", async () => {
    const encode = fakeEncoder({ png: 1, webp: 0.5, jpeg: 0.3 });
    const out = await encodeUnderCap({ width: 200, height: 100 }, encode);
    expect(out).toMatchObject({ width: 200, height: 100 });
    expect(out.src.startsWith("data:image/png;")).toBe(true);
    expect(encode.calls).toEqual(["png@200x100"]);
  });

  it("scales a large image down to the maximum dimension, keeping its aspect ratio", async () => {
    const encode = fakeEncoder({ png: 0.01, webp: 0.01, jpeg: 0.01 });
    const out = await encodeUnderCap({ width: 4000, height: 2000 }, encode);
    expect(out.width).toBe(IMAGE_MAX_DIMENSION);
    expect(out.height).toBe(IMAGE_MAX_DIMENSION / 2);
  });

  it("falls back to a lossy format when PNG is over the cap, before shrinking", async () => {
    const out = await encodeUnderCap({ width: 800, height: 600 }, fakeEncoder({ png: 2, webp: 0.8, jpeg: 0.5 }));
    expect(out).toMatchObject({ width: 800, height: 600 });
    expect(out.src.startsWith("data:image/webp;")).toBe(true);
    expect(dataUrlBytes(out.src)).toBeLessThanOrEqual(IMAGE_MAX_BYTES);
  });

  it("uses JPEG when the browser cannot encode WebP", async () => {
    const out = await encodeUnderCap({ width: 800, height: 600 }, fakeEncoder({ png: 2, webp: 0.8, jpeg: 0.5 }, { webp: false }));
    expect(out.src.startsWith("data:image/jpeg;")).toBe(true);
    expect(out).toMatchObject({ width: 800, height: 600 });
  });

  it("shrinks until the image fits the cap", async () => {
    const out = await encodeUnderCap({ width: 1600, height: 1200 }, fakeEncoder({ png: 3, webp: 1.5, jpeg: 1 }));
    expect(dataUrlBytes(out.src)).toBeLessThanOrEqual(IMAGE_MAX_BYTES);
    expect(out.width).toBeLessThan(1600);
    expect(out.width / out.height).toBeCloseTo(4 / 3, 1);
  });

  it("gives up with a clear error when nothing fits", async () => {
    const encoder = fakeEncoder({ png: 1, webp: 1, jpeg: 1 });
    await expect(encodeUnderCap({ width: 800, height: 600 }, encoder, 1)).rejects.toThrow(/too large/i);
  });

  it("rejects an image with no pixels", async () => {
    await expect(encodeUnderCap({ width: 0, height: 10 }, fakeEncoder({ png: 1, webp: 1, jpeg: 1 }))).rejects.toThrow(/empty/i);
  });
});

describe("isImageFileId", () => {
  it("accepts non-empty URL-safe file ids and rejects paths or empty strings", () => {
    expect(isImageFileId("img_abc1234567")).toBe(true);
    expect(isImageFileId("logo-1")).toBe(true);
    expect(isImageFileId("")).toBe(false);
    expect(isImageFileId("report/img_1")).toBe(false);
    expect(isImageFileId("../secret")).toBe(false);
    expect(isImageFileId("has space")).toBe(false);
    expect(isImageFileId(123)).toBe(false);
  });
});

describe("dataUrlToFile / fileToDataUrl", () => {
  it("round-trips every byte value 0..255 across all padding lengths and supported MIME types", async () => {
    const allBytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) allBytes[i] = i;

    for (const mime of ["image/png", "image/jpeg", "image/webp", "image/gif"] as const) {
      for (const length of [255, 256, 257]) {
        const bytes = new Uint8Array(length);
        bytes.set(allBytes.subarray(0, Math.min(length, 256)));
        if (length === 257) bytes[256] = 0x42;

        const originalFile = new File([bytes], "pic", { type: mime });
        const url = await fileToDataUrl(originalFile);
        expect(isImageDataUrl(url)).toBe(true);
        expect(url.startsWith(`data:${mime};base64,`)).toBe(true);
        expect(dataUrlBytes(url)).toBe(length);

        const decoded = dataUrlToFile(url, "img_test");
        expect(decoded.type).toBe(mime);
        expect(new Uint8Array(await decoded.arrayBuffer())).toStrictEqual(bytes);
        expect(await fileToDataUrl(decoded)).toBe(url);
      }
    }
  });

  it("handles a 500 KB image without overflowing the call stack", async () => {
    const bytes = new Uint8Array(IMAGE_MAX_BYTES);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
    const file = new File([bytes], "big.png", { type: "image/png" });
    const url = await fileToDataUrl(file);
    expect(dataUrlBytes(url)).toBe(IMAGE_MAX_BYTES);
    const back = dataUrlToFile(url, "img_big");
    expect(Buffer.compare(new Uint8Array(await back.arrayBuffer()), bytes)).toBe(0);
  });

  it("rejects non-image data URLs and non-image files", async () => {
    expect(() => dataUrlToFile("data:image/svg+xml;base64,AAAA", "img_x")).toThrow(/image data URL/i);
    await expect(fileToDataUrl(new File(["hi"], "a.txt", { type: "text/plain" }))).rejects.toThrow(/image/i);
  });
});

describe("referencedFileIds", () => {
  it("collects data source ids and file-backed image ids across all pages", () => {
    const report = createEmptyReport("Files");
    report.dataSources.push({ id: "ds_1", name: "Sales", kind: "csv", fileName: "sales.csv", fields: [] });
    report.pages[0]!.widgets.push(
      { id: "w1", kind: "image", layout: { x: 0, y: 0, w: 4, h: 3 }, image: { fileId: "img_1", fit: "fit", alt: "" } },
      { id: "w2", kind: "image", layout: { x: 4, y: 0, w: 4, h: 3 }, image: { src: dataUrl("image/png", 4), fit: "fit", alt: "" } },
      { id: "w3", kind: "image", layout: { x: 8, y: 0, w: 4, h: 3 } },
    );
    report.pages.push({
      id: "p2",
      name: "Page 2",
      widgets: [{ id: "w4", kind: "image", layout: { x: 0, y: 0, w: 4, h: 3 }, image: { fileId: "img_2", fit: "fill", alt: "Banner" } }],
    });

    expect([...referencedFileIds(report)].sort()).toEqual(["ds_1", "img_1", "img_2"]);
  });

  it("includes the typed snapshot file of a source that has one, so pruning keeps it", () => {
    const report = createEmptyReport("Files");
    const snapshot = { hash: "a".repeat(64), rowCount: 1, createdAt: "2026-11-25T10:00:00.000Z" };
    report.dataSources.push(
      { id: "ds_1", name: "Sales", kind: "csv", fileName: "sales.csv", fields: [], snapshot: { ...snapshot, typed: { hash: "b".repeat(64), signature: "c".repeat(64) } } },
      { id: "ds_2", name: "Costs", kind: "csv", fileName: "costs.csv", fields: [], snapshot },
    );
    expect([...referencedFileIds(report)].sort()).toEqual(["ds_1", "ds_1.typed", "ds_2"]);
  });
});
