import { mkdtempSync, rmSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpFileRepository, createHttpReportRepository } from "../src/persistence/httpRepositories";
import { createEmptyReport } from "../src/document/factory";
import { runUserCommand } from "./accounts";
import { migrateDatabase } from "./db";
import { silentLogger } from "./log";
import { resolveSettings } from "./settings";
import { SERVER_IDLE_TIMEOUT_SECONDS, startServer, type RunningServer } from "./start";
import { DEFAULT_QUERY_TIMEOUT_MS } from "./bigquery/client";
import { DEFAULT_IN_FLIGHT_WAIT_MS } from "./bigquery/rateLimit";
import { testDatabaseUrl } from "./test/harness";

const running: RunningServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.stop()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function settingsFor(dataDir: string, extra: string[] = []) {
  const result = resolveSettings(["--data-dir", dataDir, ...extra], {});
  if (!result.ok) throw new Error(result.errors.join());
  return { ...result.settings, port: 0 };

}

describe("starting the server", () => {
  it("keeps a quiet connection open well past the longest BigQuery request (slot wait + jobs.query wait)", () => {
    const longestQuietMs = DEFAULT_IN_FLIGHT_WAIT_MS + DEFAULT_QUERY_TIMEOUT_MS;
    expect(SERVER_IDLE_TIMEOUT_SECONDS * 1000).toBeGreaterThanOrEqual(2 * longestQuietMs);
    expect(SERVER_IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(255); // Bun's maximum
  });

  it("stops, saying why, when the S3 bucket it is set to use cannot be reached", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "querycast-start-")), "data");
    dirs.push(join(dir, ".."));
    const result = resolveSettings(["--data-dir", dir], {
      QUERYCAST_BLOB_STORE: "s3",
      QUERYCAST_S3_ENDPOINT: "http://127.0.0.1:1",
      QUERYCAST_S3_BUCKET: "querycast-blobs",
      QUERYCAST_S3_ACCESS_KEY_ID: "id",
      QUERYCAST_S3_SECRET_ACCESS_KEY: "secret",
    });
    if (!result.ok) throw new Error(result.errors.join());
    await expect(startServer({ ...result.settings, port: 0 }, silentLogger, null)).rejects.toThrow(/S3 blob store: could not reach http:\/\/127\.0\.0\.1:1/);
  });

  it("listens on localhost, creates the data dir and serves /healthz and /api/config", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "querycast-start-")), "data");
    dirs.push(join(dir, ".."));
    const server = await startServer(settingsFor(dir), silentLogger, null);
    running.push(server);
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(existsSync(join(dir, "querycast.db"))).toBe(true);

    expect(await (await fetch(`${server.url}/healthz`)).json()).toEqual({ ok: true });
    expect(await (await fetch(`${server.url}/api/config`)).json()).toEqual({ server: true, auth: "none", maxSnapshotMb: 500, liveConnectors: [] });
  });

  it("exposes configured Google settings on /api/config over a real socket", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "querycast-start-google-")), "data");
    dirs.push(join(dir, ".."));
    const server = await startServer(
      settingsFor(dir, ["--google-client-id", "12345-test.apps.googleusercontent.com", "--google-api-key", "test-key"]),
      silentLogger,
      null,
    );
    running.push(server);
    expect(await (await fetch(`${server.url}/api/config`)).json()).toEqual({
      server: true,
      auth: "none",
      maxSnapshotMb: 500,
      liveConnectors: [],
      google: { clientId: "12345-test.apps.googleusercontent.com", apiKey: "test-key" },
    });
  });

  it("stores reports created over a real socket, and still has them after a restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "querycast-start-"));
    dirs.push(root);
    const settings = settingsFor(join(root, "data"));
    const first = await startServer(settings, silentLogger, null);
    const created = await createHttpReportRepository({ baseUrl: first.url }).create(createEmptyReport("Persistent"));
    await first.stop();

    const second = await startServer(settings, silentLogger, null);
    running.push(second);
    const loaded = await createHttpReportRepository({ baseUrl: second.url }).get(created.id);
    expect(loaded?.name).toBe("Persistent");
  });

  it("accepts a data snapshot above Bun's default 128 MB request limit when the configured limit allows it", async () => {
    const root = mkdtempSync(join(tmpdir(), "querycast-start-"));
    dirs.push(root);
    const server = await startServer(settingsFor(join(root, "data"), ["--max-snapshot-mb", "200"]), silentLogger, null);
    running.push(server);
    const files = createHttpFileRepository({ baseUrl: server.url });
    const reports = createHttpReportRepository({ baseUrl: server.url });
    const report = await reports.create(createEmptyReport("Big"));
    const big = new File([new Uint8Array(130 * 1024 * 1024)], "big.parquet", { type: "application/vnd.apache.parquet" });
    await files.put(report.id, "ds_1", big);
    expect((await files.get(report.id, "ds_1"))?.size).toBe(big.size);
  });

  it("keeps sessions across restarts with the secret it keeps in the data dir, and ends them when the secret changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "querycast-auth-"));
    dirs.push(root);
    const origin = "http://querycast.test";
    const settings = settingsFor(join(root, "data"), ["--host", "127.0.0.1", "--auth", "accounts", "--base-url", origin]);
    const link = (await runUserCommand(settings, { action: "add", email: "ada@example.com" })).split("\n").at(-1)!;
    const first = await startServer(settings, silentLogger, null);
    const post = (path: string, body: unknown) =>
      fetch(`${first.url}/api/auth/${path}`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });
    expect((await post("reset-password", { token: new URL(link).hash.slice(1), newPassword: "correct horse battery" })).status).toBe(200);
    const signedIn = await post("sign-in/email", { email: "ada@example.com", password: "correct horse battery" });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");
    await first.stop();
    expect(statSync(join(settings.dataDir, "auth-secret")).mode & 0o777).toBe(0o600);
    const second = await startServer(settings, silentLogger, null);
    expect((await fetch(`${second.url}/api/reports`, { headers: { cookie } })).status).toBe(200);
    await second.stop();
    const changed = await startServer({ ...settings, authSecret: "another-secret-0123456789abcdef-0123" }, silentLogger, null);
    running.push(changed);
    expect((await fetch(`${changed.url}/api/reports`, { headers: { cookie } })).status).toBe(401);
  });

  const postgresUrl = testDatabaseUrl();
  it.skipIf(!postgresUrl)("stores reports in Postgres when QUERYCAST_DATABASE_URL is a postgres:// URL", async () => {
    await migrateDatabase({ kind: "postgres", url: postgresUrl! });
    const resolved = resolveSettings([], { QUERYCAST_DATABASE_URL: postgresUrl! });
    if (!resolved.ok) throw new Error(resolved.errors.join());
    const settings = { ...resolved.settings, port: 0 };

    const first = await startServer(settings, silentLogger, null);
    const created = await createHttpReportRepository({ baseUrl: first.url }).create(createEmptyReport("Postgres Persistent"));
    await first.stop();

    const second = await startServer(settings, silentLogger, null);
    running.push(second);
    const loaded = await createHttpReportRepository({ baseUrl: second.url }).get(created.id);
    expect(loaded?.name).toBe("Postgres Persistent");
  });
});
