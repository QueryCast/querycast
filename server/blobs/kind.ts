import type { BlobKind } from "../db/schema";

export const PARQUET_TYPE = "application/vnd.apache.parquet";

// Raster images only: SVG can carry scripts and is rasterised on the client before storage.
const RASTER_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function blobKindOf(type: string): BlobKind {
  if (type === PARQUET_TYPE) return "snapshot";
  if (RASTER_IMAGE_TYPES.has(type.toLowerCase())) return "image";
  return "file";
}
