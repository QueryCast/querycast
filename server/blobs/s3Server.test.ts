/**
 * The server, gc and backup with `QUERYCAST_BLOB_STORE=s3`, against a real bucket (MinIO in CI). Skipped unless the
 * `TEST_S3_*` variables are set (server/test/s3Bucket.ts). **A scratch bucket: each test empties it.**
 */

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { createHttpFileRepository, createHttpReportRepository, SNAPSHOT_TYPE } from "../../src/persistence/httpRepositories";
import { DEFAULT_WORKSPACE_ID } from "../db/schema";
import { GC_GRACE_MS, runGc } from "../jobs/gc";
import { silentLogger } from "../log";
import { resolveSettings } from "../settings";
import { startServer, type RunningServer } from "../start";
import { emptyBucket, testS3Options } from "../test/s3Bucket";
import { createS3BlobStore } from "./s3BlobStore";

const options = testS3Options();
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const running: RunningServer[] = [];
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "querycast-s3-server-"));
  dirs.push(dir);
  return dir;
}

async function runCli(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "main.ts"), ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

describe.skipIf(!options)("the server with an S3 blob store (set the TEST_S3_* variables)", () => {
  const s3Env = (overrides: Record<string, string> = {}): Record<string, string> => {
    const s3 = options!;
    return {
      QUERYCAST_BLOB_STORE: "s3",
      QUERYCAST_S3_ENDPOINT: s3.endpoint,
      QUERYCAST_S3_REGION: s3.region,
      QUERYCAST_S3_BUCKET: s3.bucket,
      QUERYCAST_S3_ACCESS_KEY_ID: s3.accessKeyId,
      QUERYCAST_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
      ...overrides,
    };
  };
  const settingsFor = (dataDir: string, env = s3Env()) => {
    const result = resolveSettings(["--data-dir", dataDir], env);
    if (!result.ok) throw new Error(result.errors.join("; "));
    return { ...result.settings, port: 0 };
  };
  const bucket = () => createS3BlobStore(options!);

  beforeEach(() => emptyBucket(options!));
  afterEach(async () => {
    await Promise.all(running.splice(0).map((server) => server.stop()));
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    await emptyBucket(options!);
  });

  describe("the server with an S3 blob store", () => {
    it("keeps files in the bucket, not the data dir, and the client moves the bytes straight to and from the bucket", async () => {
      const dataDir = join(tempDir(), "data");
      const server = await startServer(settingsFor(dataDir), silentLogger, null);
      running.push(server);
      const seen: { method: string; origin: string; bytes: boolean }[] = [];
      const recording = (url: string, init?: RequestInit) => {
        seen.push({ method: init?.method ?? "GET", origin: new URL(url).origin, bytes: init?.body instanceof Uint8Array });
        return fetch(url, init);
      };
      const reports = createHttpReportRepository({ baseUrl: server.url });
      const files = createHttpFileRepository({ baseUrl: server.url, fetch: recording });

      const report = await reports.create(createEmptyReport("Sales"));
      const snapshot = new Uint8Array([0x50, 0x41, 0x52, 0x31, 9, 8, 7, 6, 5]);
      await files.put(report.id, "ds_sales", new File([snapshot], "sales.parquet", { type: SNAPSHOT_TYPE }));
      expect(await bucket().head({ workspaceId: DEFAULT_WORKSPACE_ID, sha256: sha256(snapshot) })).toMatchObject({ size: snapshot.byteLength });
      expect(existsSync(join(dataDir, "blobs"))).toBe(false);

      const back = await files.get(report.id, "ds_sales");
      expect(new Uint8Array(await back!.arrayBuffer())).toEqual(snapshot);

      const bucketOrigin = new URL(options!.endpoint).origin;
      // The bytes went to the bucket and came from it; the server only ever saw JSON.
      expect(seen.filter((call) => call.bytes).map((call) => [call.method, call.origin])).toEqual([["PUT", bucketOrigin]]);
      expect(seen.some((call) => call.method === "GET" && call.origin === bucketOrigin)).toBe(true);
      expect(seen.filter((call) => call.origin === server.url).every((call) => !call.bytes)).toBe(true);
    });

    it("refuses to start, with the bucket's reason, when the bucket refuses the key", async () => {
      const settings = settingsFor(join(tempDir(), "data"), s3Env({ QUERYCAST_S3_SECRET_ACCESS_KEY: "not-the-secret" }));
      await expect(startServer(settings, silentLogger, null)).rejects.toThrow(/S3 blob store: listing the blobs .* failed \(403/);
    });
  });

  describe("gc with an S3 blob store", () => {
    it("deletes unreferenced blobs past the grace period from the bucket and keeps referenced and recently used ones", async () => {
      const dataDir = join(tempDir(), "data");
      const server = await startServer(settingsFor(dataDir), silentLogger, null);
      running.push(server);
      const report = await createHttpReportRepository({ baseUrl: server.url }).create(createEmptyReport("Kept"));
      const kept = new Uint8Array([1, 2, 3, 4]);
      await createHttpFileRepository({ baseUrl: server.url }).put(report.id, "img_kept", new File([kept], "kept.png", { type: "image/png" }));
      await server.stop();
      running.pop();

      const orphan = new TextEncoder().encode("nothing uses this");
      const recent = new TextEncoder().encode("used a moment ago");
      const key = (bytes: Uint8Array) => ({ workspaceId: DEFAULT_WORKSPACE_ID, sha256: sha256(bytes) });
      const s3Bucket = bucket();
      await s3Bucket.put(key(orphan), orphan);
      await s3Bucket.put(key(recent), recent);
      // S3 cannot backdate an object, so gc runs as if 8 days had passed; `recent` was used "just before" that.
      const later = Date.now() + GC_GRACE_MS + 86400_000;
      await s3Bucket.touch(key(recent), new Date(later - 3600_000));

      expect(await runGc(settingsFor(dataDir), later)).toBe(1);
      expect(await s3Bucket.head(key(orphan))).toBeNull();
      expect(await s3Bucket.head(key(recent))).not.toBeNull();
      expect(await s3Bucket.head(key(kept))).not.toBeNull();
    });

    it("`querycast job gc` works on the bucket, and stops with the bucket's reason when it refuses the key", async () => {
      const dataDir = join(tempDir(), "data");
      const ok = await runCli(["job", "gc", "--data-dir", dataDir], s3Env());
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout + ok.stderr).toContain("GC deleted 0 blobs");
      const refused = await runCli(["job", "gc", "--data-dir", dataDir], s3Env({ QUERYCAST_S3_SECRET_ACCESS_KEY: "not-the-secret" }));
      expect(refused.exitCode).toBe(1);
      expect(refused.stdout + refused.stderr).toMatch(/S3 blob store: listing the blobs in bucket "[^"]+" at \S+ failed \(403/);
    });
  });

  describe("backup with an S3 blob store", () => {
    it("copies the database and every blob in the bucket, in a layout that restores into a data dir", async () => {
      const root = tempDir();
      const dataDir = join(root, "data");
      const backupDir = join(root, "backup");
      const server = await startServer(settingsFor(dataDir), silentLogger, null);
      running.push(server);
      const reports = createHttpReportRepository({ baseUrl: server.url });
      const files = createHttpFileRepository({ baseUrl: server.url });
      const report = await reports.create(createEmptyReport("Backed up"));
      const snapshot = new Uint8Array([0x50, 0x41, 0x52, 0x31, 1, 1, 2, 3, 5, 8]);
      const image = new Uint8Array(2 * 1024 * 1024).map((_, i) => i % 199);
      await files.put(report.id, "ds_1", new File([snapshot], "s.parquet", { type: SNAPSHOT_TYPE }));
      await files.put(report.id, "img_1", new File([image], "big.png", { type: "image/png" }));

      const res = await runCli(["backup", backupDir, "--data-dir", dataDir], s3Env());
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("Copied 2 blobs");
      expect(new Uint8Array(readFileSync(join(backupDir, "blobs", DEFAULT_WORKSPACE_ID, sha256(snapshot))))).toEqual(snapshot);
      expect(sha256(new Uint8Array(readFileSync(join(backupDir, "blobs", DEFAULT_WORKSPACE_ID, sha256(image)))))).toBe(sha256(image));
      await server.stop();
      running.pop();

      // Restored into a data dir on local disk, the report opens with its files.
      const restoredDir = join(root, "restored");
      mkdirSync(restoredDir, { recursive: true });
      cpSync(backupDir, restoredDir, { recursive: true });
      const restored = await startServer(settingsFor(restoredDir, {}), silentLogger, null);
      running.push(restored);
      const restoredFiles = createHttpFileRepository({ baseUrl: restored.url });
      expect(new Uint8Array(await (await restoredFiles.get(report.id, "ds_1"))!.arrayBuffer())).toEqual(snapshot);
    });
  });
});
