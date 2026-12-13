import { isDecoration } from "./selectors";
import type { ImageFit, Report } from "./types";

export const IMAGE_MAX_BYTES = 500 * 1024;
export const IMAGE_MAX_DIMENSION = 1600;

export const IMAGE_FITS: readonly ImageFit[] = ["fit", "fill", "stretch"];
export const DEFAULT_IMAGE_FIT: ImageFit = "fit";

// Saved reports allow raster data URLs only; SVG is rejected to avoid script injection (uploads rasterise SVG first).
const DATA_URL = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]*={0,2})$/;
const IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const FILE_ID = /^[\w-]+$/;

export const isImageDataUrl = (v: unknown): v is string => typeof v === "string" && DATA_URL.test(v);
export const isImageFileId = (v: unknown): v is string => typeof v === "string" && FILE_ID.test(v);

export type EncodeFormat = "png" | "webp" | "jpeg";
export type ImageEncoder = (size: { width: number; height: number }, format: EncodeFormat, quality: number) => Promise<string>;

const SHRINK_STEP = 0.75;
const MAX_SHRINKS = 12;

export async function encodeUnderCap(
  source: { width: number; height: number },
  encode: ImageEncoder,
  cap: number = IMAGE_MAX_BYTES,
): Promise<{ src: string; width: number; height: number }> {
  if (!(source.width > 0 && source.height > 0)) throw new Error("The image is empty.");
  let scale = Math.min(1, IMAGE_MAX_DIMENSION / Math.max(source.width, source.height));
  for (let step = 0; step <= MAX_SHRINKS; step++) {
    const width = Math.max(1, Math.round(source.width * scale));
    const height = Math.max(1, Math.round(source.height * scale));
    const attempts: [EncodeFormat, number][] = [["png", 1], ["webp", 0.85], ["jpeg", 0.8]];
    for (const [format, quality] of attempts) {
      const src = await encode({ width, height }, format, quality);
      // A browser without WebP support silently returns PNG: skip that attempt, it was already tried.
      if (!src.startsWith(`data:image/${format};`)) continue;
      if (dataUrlBytes(src) <= cap) return { src, width, height };
    }
    scale *= SHRINK_STEP;
  }
  throw new Error("The image is too large to embed, even after shrinking it.");
}

export function dataUrlBytes(src: string): number {
  const m = DATA_URL.exec(src);
  if (!m) return 0;
  const b64 = m[2]!;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

export function dataUrlToFile(src: string, fileId: string): File {
  const m = DATA_URL.exec(src);
  if (!m) throw new Error("Expected an embedded raster image data URL.");
  const subtype = m[1]!;
  const binary = atob(m[2]!);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const ext = subtype === "jpeg" ? "jpg" : subtype;
  return new File([bytes], `${fileId}.${ext}`, { type: `image/${subtype}` });
}

const B64_CHUNK = 0x8000;

export async function fileToDataUrl(file: Blob): Promise<string> {
  if (!IMAGE_MIMES.has(file.type)) {
    throw new Error("Expected a PNG, JPEG, WebP or GIF image file.");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += B64_CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + B64_CHUNK)));
  }
  return `data:${file.type};base64,${btoa(parts.join(""))}`;
}

export const typedSnapshotFileId = (dataSourceId: string): string => `${dataSourceId}.typed`;

export function referencedFileIds(report: Report): Set<string> {
  const ids = new Set<string>(report.dataSources.map((source) => source.id));
  for (const source of report.dataSources) if (source.snapshot?.typed) ids.add(typedSnapshotFileId(source.id));
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (isDecoration(widget) && widget.kind === "image" && widget.image?.fileId) {
        ids.add(widget.image.fileId);
      }
    }
  }
  return ids;
}
