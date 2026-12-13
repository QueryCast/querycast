import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { isCompressiblePath } from "./precompress.mjs";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

async function readIfExists(path) {
  try {
    return await readFile(path);
  } catch {
    return null;
  }
}

async function collectFiles(dir, prefix = "") {
  const result = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const name = prefix + item.name;
    const full = join(dir, item.name);
    if (item.isDirectory()) {
      result.push(...(await collectFiles(full, `${name}/`)));
    } else if (item.isFile() && !item.name.endsWith(".br") && !item.name.endsWith(".gz")) {
      result.push({ name, full });
    }
  }
  return result;
}

const allFiles = await collectFiles("dist");
const embedded = {};

await Promise.all(
  allFiles.map(async ({ name, full }) => {
    const raw = await readFile(full);
    if (!isCompressiblePath(name)) {
      embedded[name] = { raw: raw.toString("base64") };
      return;
    }
    const [existingBr, existingGz] = await Promise.all([readIfExists(`${full}.br`), readIfExists(`${full}.gz`)]);
    const [br, gz] = await Promise.all([
      existingBr ?? brotliAsync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }),
      existingGz ?? gzipAsync(raw, { level: 9 }),
    ]);
    const entry = {};
    if (br.byteLength < raw.byteLength) entry.br = br.toString("base64");
    if (gz.byteLength < raw.byteLength) entry.gz = gz.toString("base64");
    if (!entry.br && !entry.gz) entry.raw = raw.toString("base64");
    embedded[name] = entry;
  }),
);

await writeFile(
  "server/embedded-data.ts",
  `export type EmbeddedAssetEntry = { raw?: string; gz?: string; br?: string };\nexport default ${JSON.stringify(embedded)} as Record<string, EmbeddedAssetEntry>;\n`,
);
