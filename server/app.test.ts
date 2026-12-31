import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../src/document/factory";
import { serializeReport } from "../src/document/serialize";
import { openDatabase } from "./db";
import { folderAssets } from "./routes/assets";
import { createFakeGoogle } from "./test/fakeGoogle";
import { startTestServer, type TestServer } from "./test/harness";

const servers: TestServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const start = async (options?: Parameters<typeof startTestServer>[0]) => {
  const server = await startTestServer(options);
  servers.push(server);
  return server;
};
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "querycast-test-"));
  dirs.push(dir);
  return dir;
};

describe("GET /healthz", () => {
  it("answers ok without signing in", async () => {
    const server = await start();
    const res = await server.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("answers 503 when the database is gone", async () => {
    const server = await start();
    await server.database.close();
    expect((await server.request("/healthz")).status).toBe(503);
  });
});

describe("GET /api/config", () => {
  it("tells the app it is served by a server, and the auth mode", async () => {
    const server = await start();
    const res = await server.request("/api/config");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ server: true, auth: "none", maxSnapshotMb: 500, liveConnectors: [] });
  });

  it("includes Google config only when both client id and API key are configured", async () => {
    const configured = await start({
      settings: {
        googleClientId: "123456-abc.apps.googleusercontent.com",
        googleApiKey: "picker-key",
      },
    });
    expect(await (await configured.request("/api/config")).json()).toEqual({
      server: true,
      auth: "none",
      maxSnapshotMb: 500,
      google: {
        clientId: "123456-abc.apps.googleusercontent.com",
        apiKey: "picker-key",
      },
      liveConnectors: [],
    });

    const partial = await start({
      settings: { googleClientId: "123456-abc.apps.googleusercontent.com" },
    });
    expect(await (await partial.request("/api/config")).json()).toEqual({ server: true, auth: "none", maxSnapshotMb: 500, liveConnectors: [] });
  });

  it("exposes clientId and googleConnect without apiKey when server Google connect is enabled", async () => {
    const google = createFakeGoogle();
    const server = await start({
      google,
      settings: { googleApiKey: null },
    });
    expect(await (await server.request("/api/config")).json()).toEqual({
      server: true,
      auth: "none",
      maxSnapshotMb: 500,
      google: { clientId: google.clientId },
      googleConnect: true,
      liveConnectors: ["bigquery"],
    });
  });
});

describe("report routes", () => {
  it("rejects a body that is not a report", async () => {
    const server = await start();
    const res = await server.request("/api/reports", { method: "POST", body: "{nope" });
    expect(res.status).toBe(400);
    expect(await server.reports.list()).toEqual([]);
  });

  it("answers 404 for a report that does not exist", async () => {
    const server = await start();
    expect((await server.request("/api/reports/missing")).status).toBe(404);
  });

  it("answers 409 with the current rev for a stale save", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("A"));
    await server.reports.save(created.id, created.report, created.rev);
    const res = await server.request(`/api/reports/${created.id}?baseRev=1`, { method: "PUT", body: serializeReport(created.report) });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, reason: "conflict", currentRev: 2 });
  });

  it("assigns a UUIDv7 when the report's own id is taken", async () => {
    const server = await start();
    const report = createEmptyReport("Same");
    await server.reports.create(report);
    const second = await server.reports.create(report);
    expect(second.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("rejects a file for a report that does not exist", async () => {
    const server = await start();
    const real = await server.reports.create(createEmptyReport());
    await server.files.put(real.id, "ds_1", new File(["a,b\n"], "a.csv", { type: "text/csv" }));
    const stored = (await (await server.request(`/api/reports/${real.id}/files/ds_1`)).json()) as { sha256: string };
    const res = await server.request("/api/reports/missing/files/ds_1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sha256: stored.sha256, name: "a.csv", type: "text/csv" }),
    });
    expect(res.status).toBe(404);
  });

  it("keeps everything across a restart of the server over the same SQLite file", async () => {
    const dir = tempDir();
    const path = join(dir, "data", "querycast.db");
    const blobDir = join(dir, "blobs");
    const first = await start({ database: await openDatabase({ kind: "sqlite", path }), blobDir });
    const report = await first.reports.create(createEmptyReport("Survivor"));
    await first.files.put(report.id, "ds_1", new File(["a,b\n1,2\n"], "data.csv", { type: "text/csv" }));
    await first.close();

    const second = await start({ database: await openDatabase({ kind: "sqlite", path }), blobDir });
    expect((await second.reports.list()).map((r) => r.name)).toEqual(["Survivor"]);
    expect(await (await second.files.get(report.id, "ds_1"))?.text()).toBe("a,b\n1,2\n");
  });
});

describe("serving the app", () => {
  function builtApp() {
    const dir = tempDir();
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>QueryCast</title>");
    writeFileSync(join(dir, "assets", "app-abc123.js"), "console.log(1)");
    return folderAssets(dir);
  }

  it("serves index.html at / and for report addresses", async () => {
    const server = await start({ assets: builtApp() });
    for (const path of ["/", "/r/some-id"]) {
      const res = await server.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/text\/html/);
      expect(await res.text()).toContain("<title>QueryCast</title>");
    }
  });

  it("lets no other site frame any page while embedding is off", async () => {
    const server = await start({ assets: builtApp() });
    for (const path of ["/", "/r/some-id", "/s/some-token", "/e/some-token"]) {
      const policy = (await server.request(path)).headers.get("content-security-policy");
      expect(policy, path).toContain("script-src 'self'");
      expect(policy, path).toContain("frame-ancestors 'self'");
    }
  });

  it("serves files with long caching for hashed assets, and 404s a missing file", async () => {
    const server = await start({ assets: builtApp() });
    const res = await server.request("/assets/app-abc123.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect((await server.request("/assets/missing.js")).status).toBe(404);
  });

  it("never serves the app for an unknown API path, and ignores path traversal", async () => {
    const server = await start({ assets: builtApp() });
    expect((await server.request("/api/nope")).status).toBe(404);
    const traversal = await server.request("/..%2f..%2fpackage.json");
    expect(traversal.status).toBe(404);
  });

  it("answers 400, not 500, for a path with malformed percent-encoding", async () => {
    const server = await start({ assets: builtApp() });
    expect((await server.request("/assets/%E0%A4%A")).status).toBe(400);
    expect((await server.request("/%")).status).toBe(400);
  });

  it("says the app is not built when there is nothing to serve", async () => {
    const server = await start();
    const res = await server.request("/");
    expect(res.status).toBe(503);
    expect(await res.text()).toMatch(/bun run build/);
  });
});
