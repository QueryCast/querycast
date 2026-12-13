import { brotliDecompressSync, gunzipSync } from "node:zlib";
import data, { type EmbeddedAssetEntry } from "./embedded-data";
import { isCompressiblePath, mimeTypeFor, type AssetSource, type ContentEncoding } from "./routes/assets";

export function createEmbeddedAssets(entries: Record<string, EmbeddedAssetEntry>): AssetSource | null {
  if (!Object.keys(entries).length) return null;
  const decodedCache = new Map<string, Uint8Array>();

  function getDecoded(path: string, key: "raw" | "gz" | "br", b64: string): Uint8Array {
    const cacheKey = `${path}\0${key}`;
    let buf = decodedCache.get(cacheKey);
    if (!buf) {
      buf = new Uint8Array(Buffer.from(b64, "base64"));
      decodedCache.set(cacheKey, buf);
    }
    return buf;
  }

  function getIdentity(path: string, entry: EmbeddedAssetEntry): Uint8Array {
    const cacheKey = `${path}\0identity`;
    let buf = decodedCache.get(cacheKey);
    if (!buf) {
      if (entry.raw) {
        buf = new Uint8Array(Buffer.from(entry.raw, "base64"));
      } else if (entry.gz) {
        buf = new Uint8Array(gunzipSync(getDecoded(path, "gz", entry.gz)));
      } else if (entry.br) {
        buf = new Uint8Array(brotliDecompressSync(getDecoded(path, "br", entry.br)));
      } else {
        buf = new Uint8Array(0);
      }
      decodedCache.set(cacheKey, buf);
    }
    return buf;
  }

  return {
    async read(path, accepted: readonly ContentEncoding[] = ["identity"]) {
      const entry = entries[path];
      if (!entry) return null;
      const type = mimeTypeFor(path);

      if (isCompressiblePath(path)) {
        for (const enc of accepted) {
          if (enc === "br" && entry.br) {
            const body = getDecoded(path, "br", entry.br);
            return { body, type, size: body.byteLength, encoding: "br" };
          }
          if (enc === "gzip" && entry.gz) {
            const body = getDecoded(path, "gz", entry.gz);
            return { body, type, size: body.byteLength, encoding: "gzip" };
          }
          if (enc === "identity") {
            const body = getIdentity(path, entry);
            return { body, type, size: body.byteLength, encoding: "identity" };
          }
        }
      }

      const body = getIdentity(path, entry);
      return { body, type, size: body.byteLength, encoding: "identity" };
    },
  };
}

export const embeddedAssets: AssetSource | null = createEmbeddedAssets(data);
