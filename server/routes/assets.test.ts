import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createEmbeddedAssets } from "../embedded-assets";
import { startTestServer, type TestServer } from "../test/harness";
import { folderAssets, isCompressiblePath, parseAcceptEncoding } from "./assets";

const servers: TestServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const start = async (options?: Parameters<typeof startTestServer>[0]) => {
  const server = await startTestServer(options);
  servers.push(server);
  return server;
};

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "querycast-assets-test-"));
  dirs.push(dir);
  return dir;
};

describe("parseAcceptEncoding", () => {
  it("handles absent, standard, weighted, disabled, wildcard, and alias encodings", () => {
    expect(parseAcceptEncoding(undefined)).toEqual(["identity"]);
    expect(parseAcceptEncoding("")).toEqual(["identity"]);
    expect(parseAcceptEncoding("gzip, deflate, br")).toEqual(["br", "gzip", "identity"]);
    expect(parseAcceptEncoding("gzip, deflate")).toEqual(["gzip", "identity"]);
    expect(parseAcceptEncoding("x-gzip")).toEqual(["gzip", "identity"]);
    expect(parseAcceptEncoding("BR, GZIP")).toEqual(["br", "gzip", "identity"]);
    expect(parseAcceptEncoding("br;q=0.5, gzip;q=1.0")).toEqual(["gzip", "br", "identity"]);
    expect(parseAcceptEncoding("br;q=0, gzip")).toEqual(["gzip", "identity"]);
    expect(parseAcceptEncoding("br;q=0, gzip;q=0")).toEqual(["identity"]);
    expect(parseAcceptEncoding("identity;q=1, gzip;q=0.5")).toEqual(["identity", "gzip"]);
    expect(parseAcceptEncoding("*")).toEqual(["br", "gzip", "identity"]);
    expect(parseAcceptEncoding("br;q=invalid, gzip")).toEqual(["gzip", "identity"]);
  });
});

describe("isCompressiblePath", () => {
  it("marks text/code/wasm as compressible and already-compressed formats as not", () => {
    for (const p of ["index.html", "assets/app.js", "assets/duckdb.wasm", "assets/style.css", "icon.svg", "data.json"]) {
      expect(isCompressiblePath(p)).toBe(true);
    }
    for (const p of ["logo.png", "photo.jpg", "pic.webp", "favicon.ico", "data.parquet", "bundle.zip", "font.woff2"]) {
      expect(isCompressiblePath(p)).toBe(false);
    }
  });
});

describe("static asset content negotiation (disk)", () => {
  const htmlRaw = Buffer.from("<!doctype html><title>QueryCast</title>".repeat(20));
  const wasmRaw = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...Buffer.from("wasm-payload-".repeat(200))]);
  const jsRaw = Buffer.from("export const answer = 42;\n".repeat(100));
  const pngRaw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const parquetRaw = Buffer.from("PAR1some-parquet-dataPAR1");

  function makeDiskAssets() {
    const dir = tempDir();
    mkdirSync(join(dir, "assets"));

    const writeWithSidecars = (rel: string, raw: Buffer, withBr = true) => {
      const full = join(dir, rel);
      writeFileSync(full, raw);
      writeFileSync(`${full}.gz`, gzipSync(raw));
      if (withBr) writeFileSync(`${full}.br`, brotliCompressSync(raw));
    };

    writeWithSidecars("index.html", htmlRaw, true);
    writeWithSidecars("assets/duckdb-eh.wasm", wasmRaw, true);
    writeWithSidecars("assets/app-gzonly.js", jsRaw, false);
    // Even if sidecars exist next to incompressible files, they must never be served encoded.
    writeWithSidecars("assets/logo.png", pngRaw, true);
    writeWithSidecars("assets/data.parquet", parquetRaw, true);
    return folderAssets(dir);
  }

  it("negotiates br, gzip, and identity with matching Content-Length, Content-Type, Cache-Control, and Vary", async () => {
    const server = await start({ assets: makeDiskAssets() });

    const brRes = await server.request("/assets/duckdb-eh.wasm", { headers: { "accept-encoding": "gzip, deflate, br" } });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(brRes.headers.get("content-type")).toBe("application/wasm");
    expect(brRes.headers.get("vary")).toBe("Accept-Encoding");
    expect(brRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const brBody = Buffer.from(await brRes.arrayBuffer());
    expect(brRes.headers.get("content-length")).toBe(String(brBody.byteLength));
    expect(brotliDecompressSync(brBody)).toEqual(wasmRaw);

    const headRes = await server.request("/assets/duckdb-eh.wasm", { method: "HEAD", headers: { "accept-encoding": "br, gzip" } });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-encoding")).toBe("br");
    expect(headRes.headers.get("content-type")).toBe("application/wasm");
    expect(headRes.headers.get("content-length")).toBe(String(brBody.byteLength));
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    const gzRes = await server.request("/assets/duckdb-eh.wasm", { headers: { "accept-encoding": "gzip, deflate" } });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(gzRes.headers.get("content-type")).toBe("application/wasm");
    expect(gzRes.headers.get("vary")).toBe("Accept-Encoding");
    const gzBody = Buffer.from(await gzRes.arrayBuffer());
    expect(gzRes.headers.get("content-length")).toBe(String(gzBody.byteLength));
    expect(gunzipSync(gzBody)).toEqual(wasmRaw);

    const idRes = await server.request("/assets/duckdb-eh.wasm", { headers: { "accept-encoding": "identity" } });
    expect(idRes.status).toBe(200);
    expect(idRes.headers.get("content-encoding")).toBeNull();
    expect(idRes.headers.get("content-type")).toBe("application/wasm");
    expect(idRes.headers.get("vary")).toBe("Accept-Encoding");
    const idBody = Buffer.from(await idRes.arrayBuffer());
    expect(idRes.headers.get("content-length")).toBe(String(wasmRaw.byteLength));
    expect(idBody).toEqual(wasmRaw);
  });

  it("falls back to gzip when client accepts br+gzip but only .gz exists", async () => {
    const server = await start({ assets: makeDiskAssets() });
    const res = await server.request("/assets/app-gzonly.js", { headers: { "accept-encoding": "br, gzip" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    const body = Buffer.from(await res.arrayBuffer());
    expect(res.headers.get("content-length")).toBe(String(body.byteLength));
    expect(gunzipSync(body)).toEqual(jsRaw);
  });

  it("negotiates compression on SPA fallback routes with no-cache", async () => {
    const server = await start({ assets: makeDiskAssets() });
    const res = await server.request("/r/report-123", { headers: { "accept-encoding": "br, gzip" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("br");
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("vary")).toBe("Accept-Encoding");
    expect(brotliDecompressSync(Buffer.from(await res.arrayBuffer()))).toEqual(htmlRaw);
  });

  it("never compresses already-compressed image or parquet assets", async () => {
    const server = await start({ assets: makeDiskAssets() });
    for (const [path, expected, expectedType] of [
      ["/assets/logo.png", pngRaw, "image/png"],
      ["/assets/data.parquet", parquetRaw, "application/vnd.apache.parquet"],
    ] as const) {
      const res = await server.request(path, { headers: { "accept-encoding": "br, gzip" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(res.headers.get("content-type")).toBe(expectedType);
      const body = Buffer.from(await res.arrayBuffer());
      expect(res.headers.get("content-length")).toBe(String(expected.byteLength));
      expect(body).toEqual(expected);
    }
  });
});

describe("static asset content negotiation (embedded)", () => {
  const wasmRaw = Buffer.from([0x00, 0x61, 0x73, 0x6d, ...Buffer.from("embedded-wasm-".repeat(150))]);
  const jsRaw = Buffer.from("console.log('embedded');\n".repeat(80));
  const pngRaw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);

  it("returns null for an empty embedded map", () => {
    expect(createEmbeddedAssets({})).toBeNull();
  });

  it("serves stored br/gzip directly without decompressing, and decompresses only for identity", async () => {
    const wasmBr = brotliCompressSync(wasmRaw);
    const wasmGz = gzipSync(wasmRaw);
    const jsGz = gzipSync(jsRaw);
    const assets = createEmbeddedAssets({
      "assets/duckdb-eh.wasm": { br: wasmBr.toString("base64"), gz: wasmGz.toString("base64") },
      "assets/gz-only.js": { gz: jsGz.toString("base64") },
      "assets/icon.png": { raw: pngRaw.toString("base64") },
    });
    const server = await start({ assets });

    const brRes = await server.request("/assets/duckdb-eh.wasm", { headers: { "accept-encoding": "gzip, br" } });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(brRes.headers.get("content-type")).toBe("application/wasm");
    expect(brRes.headers.get("vary")).toBe("Accept-Encoding");
    expect(brRes.headers.get("content-length")).toBe(String(wasmBr.byteLength));
    expect(Buffer.from(await brRes.arrayBuffer())).toEqual(wasmBr);

    const gzRes = await server.request("/assets/duckdb-eh.wasm", { headers: { "accept-encoding": "gzip" } });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(gzRes.headers.get("content-length")).toBe(String(wasmGz.byteLength));
    expect(Buffer.from(await gzRes.arrayBuffer())).toEqual(wasmGz);

    const idRes = await server.request("/assets/duckdb-eh.wasm");
    expect(idRes.status).toBe(200);
    expect(idRes.headers.get("content-encoding")).toBeNull();
    expect(idRes.headers.get("content-length")).toBe(String(wasmRaw.byteLength));
    expect(Buffer.from(await idRes.arrayBuffer())).toEqual(wasmRaw);

    // Gzip-only embedded entry falls back to gzip even when client accepts br.
    const fallbackRes = await server.request("/assets/gz-only.js", { headers: { "accept-encoding": "br, gzip" } });
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("content-encoding")).toBe("gzip");
    expect(fallbackRes.headers.get("content-length")).toBe(String(jsGz.byteLength));
    expect(Buffer.from(await fallbackRes.arrayBuffer())).toEqual(jsGz);

    // Incompressible asset stays identity.
    const pngRes = await server.request("/assets/icon.png", { headers: { "accept-encoding": "br, gzip" } });
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-encoding")).toBeNull();
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect(pngRes.headers.get("content-length")).toBe(String(pngRaw.byteLength));
    expect(Buffer.from(await pngRes.arrayBuffer())).toEqual(pngRaw);
  });
});
