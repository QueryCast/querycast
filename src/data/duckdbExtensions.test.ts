import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import * as duckdb from "@duckdb/duckdb-wasm/blocking";
import { describe, expect, it } from "vitest";
import { DUCKDB_EXTENSION_BASE_PATH, extensionInitSql } from "./duckdb";

const require = createRequire(import.meta.url);
const EXTENSIONS_ROOT = resolve(process.cwd(), "public/assets/duckdb-extensions");
const MANIFEST_PATH = join(EXTENSIONS_ROOT, "manifest.json");

type ExtensionManifest = {
  duckdbWasmVersion: string;
  duckdbVersion: string;
  sourceId: string;
  extensions: Record<string, Record<string, { path: string; bytes: number; sha256: string }>>;
};

describe("bundled DuckDB extension guard", () => {
  it("matches the installed @duckdb/duckdb-wasm version and engine version for both eh and mvp bundles", async () => {
    const mvpWasm = require.resolve("@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm");
    const pkg = JSON.parse(readFileSync(join(dirname(mvpWasm), "..", "package.json"), "utf8")) as { version: string };

    expect(
      existsSync(MANIFEST_PATH),
      `Missing ${MANIFEST_PATH}. Run \`node scripts/sync-duckdb-extensions.mjs\` after upgrading @duckdb/duckdb-wasm.`,
    ).toBe(true);

    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as ExtensionManifest;
    expect(
      manifest.duckdbWasmVersion,
      `@duckdb/duckdb-wasm is ${pkg.version} but bundled extensions are for ${manifest.duckdbWasmVersion}. Run \`node scripts/sync-duckdb-extensions.mjs\`.`,
    ).toBe(pkg.version);

    const db = await duckdb.createDuckDB(
      {
        mvp: {
          mainModule: mvpWasm,
          mainWorker: require.resolve("@duckdb/duckdb-wasm/dist/duckdb-node-mvp.worker.cjs"),
        },
      },
      new duckdb.VoidLogger(),
      duckdb.NODE_RUNTIME,
    );
    await db.instantiate();
    db.open({});
    const conn = db.connect();
    let liveVersion: string;
    try {
      const row = conn.query("PRAGMA version").toArray()[0]?.toJSON() as { library_version?: string } | undefined;
      liveVersion = row?.library_version ?? "";
    } finally {
      conn.close();
    }

    expect(
      manifest.duckdbVersion,
      `Installed DuckDB engine is ${liveVersion} but bundled extensions are for ${manifest.duckdbVersion}. Run \`node scripts/sync-duckdb-extensions.mjs\`.`,
    ).toBe(liveVersion);

    for (const [extension, platform] of ["parquet", "json"].flatMap((name) => (["wasm_eh", "wasm_mvp"] as const).map((p) => [name, p] as const))) {
      const expectedRel = `${liveVersion}/${platform}/${extension}.duckdb_extension.wasm`;
      const entry = manifest.extensions[extension]?.[platform];
      expect(entry, `Manifest is missing the ${extension} ${platform} entry. Run \`node scripts/sync-duckdb-extensions.mjs\`.`).toBeDefined();
      expect(entry!.path).toBe(expectedRel);

      const filePath = join(EXTENSIONS_ROOT, expectedRel);
      expect(existsSync(filePath), `Missing bundled extension file ${filePath}.`).toBe(true);

      const bytes = readFileSync(filePath);
      expect(bytes.byteLength).toBe(entry!.bytes);
      expect(bytes.subarray(0, 4).toString("binary")).toBe("\x00asm");
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(entry!.sha256);

      // DuckDB embeds the target engine version and platform in the extension's trailing metadata block.
      const tail = bytes.subarray(Math.max(0, bytes.byteLength - 512)).toString("latin1");
      expect(tail).toContain(liveVersion);
      expect(tail).toContain(platform);
    }
  });

  it("configures same-origin extension repository, disables internet autoinstall, and loads parquet eagerly", () => {
    const sql = extensionInitSql("https://reports.example.com/");
    expect(sql).toEqual([
      `SET custom_extension_repository = 'https://reports.example.com${DUCKDB_EXTENSION_BASE_PATH}'`,
      `SET autoinstall_extension_repository = 'https://reports.example.com${DUCKDB_EXTENSION_BASE_PATH}'`,
      "SET autoinstall_known_extensions = false",
      "SET autoload_known_extensions = false",
      "LOAD parquet",
    ]);
  });
});
