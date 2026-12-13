import { Hono } from "hono";
import { join, normalize, sep } from "node:path";
import type { AppDeps } from "../app";

export type ContentEncoding = "br" | "gzip" | "identity";

export type AssetFile = {
  body: Blob | Uint8Array;
  type: string;
  size: number;
  encoding: ContentEncoding;
};

/** A folder, or the files the compiled binary embeds. */
export interface AssetSource {
  /** `path` has no leading slash. */
  read(path: string, accepted?: readonly ContentEncoding[]): Promise<AssetFile | null>;
}

const MIME_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  json: "application/json",
  wasm: "application/wasm",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  map: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  ico: "image/x-icon",
  woff2: "font/woff2",
  parquet: "application/vnd.apache.parquet",
};

const COMPRESSIBLE_EXTENSIONS = new Set([
  "html",
  "js",
  "mjs",
  "css",
  "svg",
  "json",
  "wasm",
  "txt",
  "xml",
  "map",
]);

function extensionOf(path: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  if (dot <= slash) return "";
  return path.slice(dot + 1).toLowerCase();
}

export function mimeTypeFor(path: string, fallback?: string): string {
  return MIME_TYPES[extensionOf(path)] ?? (fallback || "application/octet-stream");
}

export function isCompressiblePath(path: string): boolean {
  return COMPRESSIBLE_EXTENSIONS.has(extensionOf(path));
}

/** Prefers `br` over `gzip` on equal weights; `identity` is always the fallback. */
export function parseAcceptEncoding(header: string | undefined): ContentEncoding[] {
  if (!header || !header.trim()) return ["identity"];

  let brQ: number | undefined;
  let gzipQ: number | undefined;
  let identityQ: number | undefined;
  let starQ: number | undefined;

  for (const part of header.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [rawName, ...params] = trimmed.split(";");
    const name = (rawName ?? "").trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    let valid = true;
    for (const param of params) {
      const [k, v] = param.split("=").map((s) => s.trim());
      if (k?.toLowerCase() === "q") {
        if (!v || !/^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/.test(v)) {
          valid = false;
        } else {
          q = Number(v);
        }
      }
    }
    if (!valid) continue;
    if (name === "br") brQ = Math.max(brQ ?? -1, q);
    else if (name === "gzip" || name === "x-gzip") gzipQ = Math.max(gzipQ ?? -1, q);
    else if (name === "identity") identityQ = Math.max(identityQ ?? -1, q);
    else if (name === "*") starQ = Math.max(starQ ?? -1, q);
  }

  const resolvedBr = brQ ?? starQ ?? 0;
  const resolvedGzip = gzipQ ?? starQ ?? 0;
  const explicitIdentity = identityQ !== undefined;
  const resolvedIdentity = identityQ ?? 0;

  const candidates: Array<{ enc: ContentEncoding; q: number; rank: number }> = [];
  if (resolvedBr > 0) candidates.push({ enc: "br", q: resolvedBr, rank: 0 });
  if (resolvedGzip > 0) candidates.push({ enc: "gzip", q: resolvedGzip, rank: 1 });
  if (explicitIdentity && resolvedIdentity > 0) {
    candidates.push({ enc: "identity", q: resolvedIdentity, rank: 2 });
  }

  candidates.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.rank - b.rank));
  const order = candidates.map((c) => c.enc);
  if (!order.includes("identity")) order.push("identity");
  return order;
}

const SIDECAR_SUFFIX: Record<Exclude<ContentEncoding, "identity">, string> = {
  br: ".br",
  gzip: ".gz",
};

export function folderAssets(dir: string): AssetSource {
  const root = normalize(dir);
  return {
    async read(path, accepted = ["identity"]) {
      const target = normalize(join(root, path));
      if (target !== root && !target.startsWith(root + sep)) return null;
      const file = Bun.file(target);
      if (!(await file.exists()) || (await file.stat()).isDirectory()) return null;
      const type = mimeTypeFor(path, file.type);

      if (isCompressiblePath(path)) {
        for (const enc of accepted) {
          if (enc === "identity") {
            return { body: file, type, size: file.size, encoding: "identity" };
          }
          const sidecar = Bun.file(target + SIDECAR_SUFFIX[enc]);
          if ((await sidecar.exists()) && !(await sidecar.stat()).isDirectory()) {
            return { body: sidecar, type, size: sidecar.size, encoding: enc };
          }
        }
      }

      return { body: file, type, size: file.size, encoding: "identity" };
    },
  };
}

function assetResponse(asset: AssetFile, cacheControl: string): Response {
  const headers: Record<string, string> = {
    "content-type": asset.type,
    "content-length": String(asset.size),
    "cache-control": cacheControl,
    vary: "Accept-Encoding",
  };
  if (asset.encoding !== "identity") {
    headers["content-encoding"] = asset.encoding;
  }
  return new Response(asset.body as BodyInit, { headers });
}

/** Any extensionless path serves `index.html`, but an unclaimed `/api/` path is a 404, never the app. */
export function assetRoutes({ assets }: AppDeps): Hono {
  const app = new Hono();
  app.get("*", async (c) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(c.req.path);
    } catch {
      return c.text("Bad request: malformed percent-encoding in the path", 400);
    }
    const path = decoded.replace(/^\/+/, "");
    if (path === "api" || path.startsWith("api/")) return c.json({ error: "Not found" }, 404);
    if (!assets) return c.text("QueryCast server is running, but the app has not been built here. Run `bun run build`.", 503);
    const accepted = parseAcceptEncoding(c.req.header("accept-encoding"));
    const hasExtension = /\.[A-Za-z0-9]+$/.test(path);
    const found = await assets.read(path === "" ? "index.html" : path, accepted);
    if (found) {
      const immutable = path.startsWith("assets/");
      return assetResponse(found, immutable ? "public, max-age=31536000, immutable" : "no-cache");
    }
    if (hasExtension) return c.text("Not found", 404);
    const index = await assets.read("index.html", accepted);
    if (!index) return c.text("The app has not been built here. Run `bun run build`.", 503);
    return assetResponse(index, "no-cache");
  });
  return app;
}
