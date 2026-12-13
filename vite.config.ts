import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// @ts-expect-error -- plain ESM build helper
import { precompressDir } from "./scripts/precompress.mjs";

function prepareAssets(): Plugin {
  let outDir = "dist";
  return {
    name: "querycast-prepare-assets",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      await copyFile(resolve(import.meta.dirname, "LICENSE"), resolve(outDir, "LICENSE.txt"));
      await copyFile(resolve(import.meta.dirname, "docs/third-party-licenses.txt"), resolve(outDir, "third-party-licenses.txt"));
      await precompressDir(outDir);
    },
  };
}

export default defineConfig({
  plugins: [
    // Components and hooks carry no hand-written memoization, so one the compiler skips would re-render and re-run
    // effects every time. Fail instead.
    react({ compiler: { panicThreshold: "all_errors" } }),
    tailwindcss(),
    prepareAssets(),
  ],
  resolve: { alias: { "@": resolve(import.meta.dirname, "src") } },
  optimizeDeps: { exclude: ["@duckdb/duckdb-wasm"] },
  worker: { format: "es" },
  // Widget-results tests start a real DuckDB-WASM instance per case (~3 s each, more when the machine is busy).
  test: { include: ["src/**/*.test.ts", "lint/**/*.test.ts"], environment: "node", testTimeout: 30_000 },
});
