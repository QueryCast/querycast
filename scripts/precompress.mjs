import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

export const COMPRESSIBLE_EXTENSIONS = new Set([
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

export function isCompressiblePath(filePath) {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return false;
  return COMPRESSIBLE_EXTENSIONS.has(filePath.slice(dot + 1).toLowerCase());
}

export async function precompressDir(dir) {
  const targets = [];
  async function collect(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await collect(full);
      } else if (entry.isFile() && isCompressiblePath(entry.name)) {
        targets.push(full);
      }
    }
  }
  await collect(dir);

  await Promise.all(
    targets.map(async (filePath) => {
      const raw = await readFile(filePath);
      const [br, gz] = await Promise.all([
        brotliAsync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }),
        gzipAsync(raw, { level: 9 }),
      ]);
      const writes = [];
      if (br.byteLength < raw.byteLength) writes.push(writeFile(`${filePath}.br`, br));
      if (gz.byteLength < raw.byteLength) writes.push(writeFile(`${filePath}.gz`, gz));
      await Promise.all(writes);
    }),
  );
}
