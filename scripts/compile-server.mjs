/**
 * Compiles a server entry point into one binary for `target`, with DuckDB's native library inside it.
 * `bun build --compile` alone cannot: the addon loads a shared library from its own folder, so the binary unpacks both
 * into `nativeDir.path` (server/duckdb/nativeDir.ts) on first use.
 *
 * Usage: bun scripts/compile-server.mjs <bun target> <entry point> <output file>
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIBRARY = { linux: "libduckdb.so", darwin: "libduckdb.dylib", win32: "duckdb.dll" };

const [target, entry, outfile] = process.argv.slice(2);
const match = /^bun-(linux|darwin|windows)-(x64|arm64)$/.exec(target ?? "");
if (!match || !entry || !outfile) {
  console.error("Usage: bun scripts/compile-server.mjs bun-<linux|darwin|windows>-<x64|arm64> <entry point> <output file>");
  process.exit(1);
}
const platform = match[1] === "windows" ? "win32" : match[1];
const arch = match[2];
const packageDir = `node_modules/@duckdb/node-bindings-${platform}-${arch}`;

let installed = null;
/** `bun install` adds only this machine's library; another platform's is installed aside, from the same lockfile. */
function bindingsDir() {
  if (existsSync(join(root, packageDir))) return join(root, packageDir);
  installed = mkdtempSync(join(tmpdir(), "querycast-bindings-"));
  for (const file of ["package.json", "bun.lock"]) cpSync(join(root, file), join(installed, file));
  const args = ["install", "--frozen-lockfile", "--production", "--ignore-scripts", `--os=${platform}`, `--cpu=${arch}`];
  const { status } = spawnSync(process.execPath, args, { cwd: installed, stdio: "inherit" });
  if (status !== 0 || !existsSync(join(installed, packageDir))) throw new Error(`Could not install DuckDB for ${platform}-${arch}`);
  return join(installed, packageDir);
}

const loader = (dir) => `
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import library from ${JSON.stringify(join(dir, LIBRARY[platform]))} with { type: "file" };
import addon from ${JSON.stringify(join(dir, "duckdb.node"))} with { type: "file" };
import { nativeDir } from ${JSON.stringify(join(root, "server/duckdb/nativeDir.ts"))};

const unpack = (from, name) => {
  const to = join(nativeDir.path, name);
  if (existsSync(to)) return to;
  writeFileSync(to + ".partial", readFileSync(from), { mode: 0o700 });
  renameSync(to + ".partial", to);
  return to;
};
unpack(library, ${JSON.stringify(LIBRARY[platform])});
const path = unpack(addon, "duckdb.node");
export default createRequire(path)(path);
`;

try {
  const dir = bindingsDir();
  const result = await Bun.build({
    entrypoints: [resolve(entry)],
    compile: { target, outfile: resolve(outfile) },
    plugins: [
      {
        name: "duckdb-native",
        setup(build) {
          build.onResolve({ filter: /^@duckdb\/node-bindings$/ }, () => ({ path: "duckdb-native", namespace: "duckdb-native" }));
          build.onLoad({ filter: /.*/, namespace: "duckdb-native" }, () => ({ contents: loader(dir), loader: "js" }));
        },
      },
    ],
  });
  for (const log of result.logs) console.error(log);
  if (!result.success) process.exitCode = 1;
} finally {
  if (installed) rmSync(installed, { recursive: true, force: true });
}
