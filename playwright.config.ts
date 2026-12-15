import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";
import { appPort as port, googleControlPort, googleIssuerPort, googleServerPort, serverPort } from "./e2e/ports";

const serverData = join(tmpdir(), `querycast-e2e-${serverPort}`);
const googleData = join(tmpdir(), `querycast-e2e-google-${googleServerPort}`);

const GOOGLE_SPECS = [
  "server/bound-sheets.spec.ts",
  "server/public-sheets.spec.ts",
  "server/refresh-failures.spec.ts",
  "server/broken-sources.spec.ts",
  "server/bindings-lifecycle.spec.ts",
  "server/bigquery.spec.ts",
];

const serverScope = process.env.PW_SERVERS
  ? new Set(process.env.PW_SERVERS.split(",").map((s) => s.trim()).filter(Boolean))
  : null;
const needsStatic = !serverScope || serverScope.has("app") || serverScope.has("server"); // server/exportWithData visits static app
const needsServer = !serverScope || serverScope.has("server");
const needsGoogle = !serverScope || serverScope.has("google");

let built = Boolean(process.env.PW_SKIP_BUILD);
const withBuild = (command: string) => {
  if (built) return command;
  built = true;
  return `bun run build && ${command}`;
};

const webServer: NonNullable<PlaywrightTestConfig["webServer"]> = [];
if (needsStatic) {
  // Static-app tests use dev-only handles (`window.__qc`, `window.__qcGoogleConfig`) and skip `bun run build` in app-only runs.
  webServer.push({
    command: `bun run dev --port ${port} --strictPort`,
    url: `http://localhost:${port}`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  });
}
if (needsServer) {
  webServer.push({
    command: withBuild(`rm -rf "${serverData}" && bun server/main.ts --port ${serverPort} --data-dir "${serverData}"`),
    url: `http://127.0.0.1:${serverPort}/healthz`,
    reuseExistingServer: false,
    timeout: 240_000,
  });
}
if (needsGoogle) {
  webServer.push({
    command: withBuild(
      `rm -rf "${googleData}" && bun server/test/e2eMain.ts --port ${googleServerPort} --data-dir "${googleData}" --control-port ${googleControlPort} --issuer-port ${googleIssuerPort}`,
    ),
    url: `http://127.0.0.1:${googleServerPort}/healthz`,
    reuseExistingServer: false,
    timeout: 240_000,
  });
}

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  // Cold DuckDB-WASM boot under parallel workers can exceed Playwright's 5s default expect timeout.
  expect: { timeout: 15_000 },
  // Private GitHub runners have 2 vCPUs, where Playwright's default "50%" picks 1 worker; 2 workers overlaps browser/IO waits.
  workers: process.env.CI ? 2 : undefined,
  use: {
    launchOptions: process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {},
    viewport: { width: 1480, height: 1100 },
  },
  projects: [
    { name: "app", testIgnore: "server/**", fullyParallel: true, use: { baseURL: `http://localhost:${port}` } },
    // File-level parallelism keeps per-file `beforeAll` servers spawned once while different files run concurrently.
    { name: "server", testMatch: "server/**/*.spec.ts", testIgnore: GOOGLE_SPECS, use: { baseURL: `http://127.0.0.1:${serverPort}` } },
    { name: "google", testMatch: GOOGLE_SPECS, fullyParallel: true, use: { baseURL: `http://127.0.0.1:${googleServerPort}` } },
  ],
  webServer,
});
