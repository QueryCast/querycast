import type { BlobKind } from "../db/schema";

export const PARQUET_TYPE = "application/vnd.apache.parquet";

export function blobKindOf(type: string): BlobKind {
  if (type === PARQUET_TYPE) return "snapshot";
  if (type.startsWith("image/")) return "image";
  return "file";
}
