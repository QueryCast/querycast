import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import * as duckdb from "@duckdb/duckdb-wasm/blocking";

const require = createRequire(import.meta.url);
const EXTENSIONS_ROOT = "public/assets/duckdb-extensions";
const PLATFORMS = ["wasm_eh", "wasm_mvp"];
// parquet loads at startup (snapshots); json loads the first time a JSON file is read.
const EXTENSION_NAMES = ["parquet", "json"];
const UPSTREAM_BASE = "https://extensions.duckdb.org";

async function detectDuckDbVersion() {
  const mvpWasm = require.resolve("@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm");
  const pkg = JSON.parse(await readFile(join(dirname(mvpWasm), "..", "package.json"), "utf8"));
  const bundle = {
    mvp: {
      mainModule: mvpWasm,
      mainWorker: require.resolve("@duckdb/duckdb-wasm/dist/duckdb-node-mvp.worker.cjs"),
    },
  };
  const db = await duckdb.createDuckDB(bundle, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
  await db.instantiate();
  db.open({});
  const conn = db.connect();
  try {
    const row = conn.query("PRAGMA version").toArray()[0]?.toJSON();
    if (!row?.library_version) throw new Error("Could not detect DuckDB library_version via PRAGMA version");
    return {
      duckdbWasmVersion: pkg.version,
      duckdbVersion: row.library_version,
      sourceId: row.source_id ?? "",
    };
  } finally {
    conn.close();
  }
}

const info = await detectDuckDbVersion();
console.log(`Detected @duckdb/duckdb-wasm ${info.duckdbWasmVersion} (DuckDB ${info.duckdbVersion}, ${info.sourceId})`);

await rm(EXTENSIONS_ROOT, { recursive: true, force: true });

const extensions = {};
for (const name of EXTENSION_NAMES) {
  const platforms = {};
  for (const platform of PLATFORMS) {
    const relPath = `${info.duckdbVersion}/${platform}/${name}.duckdb_extension.wasm`;
    const url = `${UPSTREAM_BASE}/${relPath}`;
    console.log(`Downloading ${url}...`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.subarray(0, 4).toString("binary") !== "\x00asm") {
      throw new Error(`Downloaded ${url} is not a valid WebAssembly binary`);
    }
    const dest = join(EXTENSIONS_ROOT, relPath);
    await mkdir(join(EXTENSIONS_ROOT, info.duckdbVersion, platform), { recursive: true });
    await writeFile(dest, bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    platforms[platform] = { path: relPath, bytes: bytes.byteLength, sha256 };
    console.log(`  saved ${dest} (${bytes.byteLength} bytes, sha256=${sha256.slice(0, 12)}...)`);
  }
  extensions[name] = platforms;
}

const manifest = {
  duckdbWasmVersion: info.duckdbWasmVersion,
  duckdbVersion: info.duckdbVersion,
  sourceId: info.sourceId,
  extensions,
};
await writeFile(join(EXTENSIONS_ROOT, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${join(EXTENSIONS_ROOT, "manifest.json")}`);
