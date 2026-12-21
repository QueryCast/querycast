import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// @ts-expect-error -- plain ESM build helper
import { precompressDir } from "./scripts/precompress.mjs";
import { EARLY_BOOT_SCRIPT } from "./src/persistence/earlyBootScript.ts";

const devServer = process.env.QUERYCAST_DEV_SERVER ?? "http://127.0.0.1:8080";

function inlineEarlyBoot(): Plugin {
  return {
    name: "querycast-inline-early-boot",
    transformIndexHtml() {
      return [{ tag: "script", children: EARLY_BOOT_SCRIPT, injectTo: "head" }];
    },
  };
}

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
    inlineEarlyBoot(),
    prepareAssets(),
  ],
  // The API comes from a QueryCast server running alongside (`bun run server`). It refuses a change whose Host isn't the
  // page's own, so the proxy leaves Host alone.
  server: { proxy: Object.fromEntries(["/api", "/blobs"].map((path) => [path, { target: devServer, changeOrigin: false }])) },
  resolve: { alias: { "@": resolve(import.meta.dirname, "src") } },
  test: { include: ["src/**/*.test.ts", "lint/**/*.test.ts"], environment: "node" },
});
