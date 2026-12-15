import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";
import { appPort as port, appServerPort, googleControlPort, googleIssuerPort, googleServerPort, serverPort } from "./e2e/ports";

const appData = join(tmpdir(), `querycast-e2e-app-${appServerPort}`);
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
const needsApp = !serverScope || serverScope.has("app");
const needsServer = !serverScope || serverScope.has("server");
const needsGoogle = !serverScope || serverScope.has("google");

let built = Boolean(process.env.PW_SKIP_BUILD);
const withBuild = (command: string) => {
  if (built) return command;
  built = true;
  return `bun run build && ${command}`;
};

const webServer: NonNullable<PlaywrightTestConfig["webServer"]> = [];
if (needsApp) {
  // These specs read the dev-only `window.__qc`, so the app comes from Vite, in front of a server that needs no build.
  webServer.push(
    {
      command: `rm -rf "${appData}" && bun server/main.ts --port ${appServerPort} --data-dir "${appData}"`,
      url: `http://127.0.0.1:${appServerPort}/healthz`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `bun run dev --port ${port} --strictPort`,
      env: { QUERYCAST_DEV_SERVER: `http://127.0.0.1:${appServerPort}` },
      url: `http://localhost:${port}`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  );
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
