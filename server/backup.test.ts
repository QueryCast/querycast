import { Database as BunDatabase } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../src/document/factory";
import { createHttpFileRepository, createHttpReportRepository, SNAPSHOT_TYPE } from "../src/persistence/httpRepositories";
import { sql } from "kysely";
import { runBackup } from "./backup";
import { openDatabase } from "./db";
import { migrateToLatest } from "./db/migrations";
import { DEFAULT_WORKSPACE_ID } from "./db/schema";
import { TABLE_NAMES } from "./db/transfer";
import type { ExtensionsFactory } from "./extensions";
import { createShareLinkStore, lookupToken } from "./links/store";
import { silentLogger } from "./log";
import { runMigrate } from "./migrate";
import { runRestore } from "./restore";
import { resolveSettings } from "./settings";
import { startServer, type RunningServer } from "./start";
import { openTestDatabase, testDatabaseUrl } from "./test/harness";

const running: RunningServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.stop()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function settingsFor(dataDir: string, extra: string[] = []) {
  const result = resolveSettings(["--data-dir", dataDir, ...extra], {});
  if (!result.ok) throw new Error(result.errors.join("; "));
  return { ...result.settings, port: 0 };
}

async function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

type Seeded = { reportIds: string[]; snapshotBytes: Uint8Array; imageBytes: Uint8Array; shareToken: string };

const ACCOUNTS_ENV = { QUERYCAST_AUTH: "accounts", QUERYCAST_BASE_URL: "https://studio.example.com" };

/** A running server's data: two reports, a snapshot and an image, a share link and an account. */
async function seed(dataDir: string, extra: string[] = []): Promise<Seeded> {
  const live = await startServer(settingsFor(dataDir, extra), silentLogger, null);
  running.push(live);
  const reports = createHttpReportRepository({ baseUrl: live.url });
  const files = createHttpFileRepository({ baseUrl: live.url });
  const created = await reports.create(createEmptyReport("Quarterly Sales"));
  const second = await reports.create(createEmptyReport("Marketing Overview"));
  const snapshotBytes = new Uint8Array([0x50, 0x41, 0x52, 0x31, 1, 2, 3, 4, 5, 6]);
  const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42]);
  await files.put(created.id, "ds_sales", new File([snapshotBytes], "sales.parquet", { type: SNAPSHOT_TYPE }));
  await files.put(created.id, "img_logo", new File([imageBytes], "logo.png", { type: "image/png" }));
  const link = await createShareLinkStore(live.db).create(created.id, { label: "Board", role: "view" });
  if (!link.ok) throw new Error("could not make a share link");
  const user = await runCli(["user", "add", "ada@example.com", "--data-dir", dataDir, ...extra], ACCOUNTS_ENV);
  expect(user.exitCode).toBe(0);
  return { reportIds: [created.id, second.id], snapshotBytes, imageBytes, shareToken: link.token };
}

async function expectRestored(dataDir: string, seeded: Seeded, extra: string[] = []) {
  const restored = await startServer(settingsFor(dataDir, extra), silentLogger, null);
  running.push(restored);
  const reports = createHttpReportRepository({ baseUrl: restored.url });
  const files = createHttpFileRepository({ baseUrl: restored.url });
  const [first, second] = seeded.reportIds;
  expect((await reports.list()).map((r) => r.id).sort()).toEqual([...seeded.reportIds].sort());
  expect((await reports.get(first!))?.name).toBe("Quarterly Sales");
  expect((await reports.get(second!))?.name).toBe("Marketing Overview");
  expect(new Uint8Array(await (await files.get(first!, "ds_sales"))!.arrayBuffer())).toEqual(seeded.snapshotBytes);
  expect(new Uint8Array(await (await files.get(first!, "img_logo"))!.arrayBuffer())).toEqual(seeded.imageBytes);
  const link = await lookupToken(restored.db, seeded.shareToken, new Date());
  expect(link.kind === "active" && link.link.reportId).toBe(first);
  const reset = await runCli(["user", "reset-password", "ada@example.com", "--data-dir", dataDir, ...extra], ACCOUNTS_ENV);
  expect(reset.exitCode).toBe(0);
  await restored.stop();
  running.splice(running.indexOf(restored), 1);
}

describe("querycast backup and restore", () => {
  it("restores a backup taken while the server runs, and refuses to overwrite data unless told to", async () => {
    const root = mkdtempSync(join(tmpdir(), "querycast-backup-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    const backupDir = join(root, "backup");
    const restoredDir = join(root, "restored");

    const seeded = await seed(dataDir);
    const res = await runCli(["backup", backupDir, "--data-dir", dataDir]);
    expect(res.exitCode).toBe(0);
    await Promise.all(running.splice(0).map((s) => s.stop()));

    const restore = await runCli(["restore", backupDir, "--data-dir", restoredDir]);
    expect(restore.exitCode).toBe(0);
    expect(restore.stdout).toContain("2 reports");
    expect(restore.stdout).toContain("2 files");
    await expectRestored(restoredDir, seeded);

    const again = await runCli(["restore", backupDir, "--data-dir", restoredDir]);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toMatch(/already holds data.*--overwrite/);
    const overwrite = await runCli(["restore", backupDir, "--data-dir", restoredDir, "--overwrite"]);
    expect(overwrite.exitCode).toBe(0);
    await expectRestored(restoredDir, seeded);

    const [workspace] = readdirSync(join(backupDir, "blobs"));
    const [damagedBlob, lostBlob] = readdirSync(join(backupDir, "blobs", workspace!));
    writeFileSync(join(backupDir, "blobs", workspace!, damagedBlob!), new Uint8Array([0]));
    const damaged = await runCli(["restore", backupDir, "--data-dir", join(root, "damaged")]);
    expect(damaged.exitCode).toBe(1);
    expect(damaged.stderr).toMatch(/do not match the sha256/);

    rmSync(join(backupDir, "blobs", workspace!, lostBlob!));
    rmSync(join(restoredDir, "blobs", workspace!, lostBlob!));
    const target = new BunDatabase(join(restoredDir, "querycast.db"));
    target.run("PRAGMA foreign_keys = ON");
    target.prepare("DELETE FROM reports WHERE id = ?").run(seeded.reportIds[1]!);
    target.close();
    const incomplete = await runCli(["restore", backupDir, "--data-dir", restoredDir, "--overwrite"]);
    expect(incomplete.exitCode).toBe(1);
    expect(incomplete.stderr).toMatch(/Nothing was restored: the backup is missing 1 file/);
    const kept = await startServer(settingsFor(restoredDir), silentLogger, null);
    running.push(kept);
    expect(await createHttpReportRepository({ baseUrl: kept.url }).list()).toHaveLength(1);
  });

  it("upgrades a backup from an older version as it restores it", async () => {
    const root = mkdtempSync(join(tmpdir(), "querycast-restore-old-"));
    dirs.push(root);
    const backupDir = join(root, "backup");
    const old = await openDatabase({ kind: "sqlite", path: join(backupDir, "querycast.db") }, { migrate: false });
    const report = createEmptyReport("From 2025");
    const at = new Date().toISOString();
    try {
      await migrateToLatest(old.db, "006_share_links");
      await old.db
        .insertInto("reports")
        .values({ id: report.id, workspace_id: DEFAULT_WORKSPACE_ID, name: report.name, owner: null, rev: 1, created_at: at, updated_at: at, json: JSON.stringify(report) })
        .execute();
    } finally {
      await old.close();
    }

    const res = await runCli(["restore", backupDir, "--data-dir", join(root, "data")]);
    expect(res.exitCode).toBe(0);
    const restored = await startServer(settingsFor(join(root, "data")), silentLogger, null);
    running.push(restored);
    expect((await createHttpReportRepository({ baseUrl: restored.url }).get(report.id))?.name).toBe("From 2025");
  });

  it("copies every table", async () => {
    const database = await openDatabase({ kind: "sqlite", path: ":memory:" });
    try {
      const tables = (await database.db.introspection.getTables()).map((t) => t.name).filter((name) => !name.startsWith("kysely_"));
      expect([...TABLE_NAMES].sort()).toEqual(tables.sort());
    } finally {
      await database.close();
    }
  });

  const postgresUrl = testDatabaseUrl();
  it.skipIf(!postgresUrl)("restores a SQLite backup into Postgres, and a Postgres backup into SQLite", async () => {
    const root = mkdtempSync(join(tmpdir(), "querycast-restore-pg-"));
    dirs.push(root);
    await (await openTestDatabase(postgresUrl)).close();
    const pg = ["--database-url", postgresUrl!];

    const seeded = await seed(join(root, "data"));
    expect((await runCli(["backup", join(root, "from-sqlite"), "--data-dir", join(root, "data")])).exitCode).toBe(0);
    await Promise.all(running.splice(0).map((s) => s.stop()));

    const intoPostgres = await runCli(["restore", join(root, "from-sqlite"), "--data-dir", join(root, "pg-data"), ...pg]);
    expect(intoPostgres.exitCode).toBe(0);
    await expectRestored(join(root, "pg-data"), seeded, pg);

    const fromPostgres = await runCli(["backup", join(root, "from-postgres"), "--data-dir", join(root, "pg-data"), ...pg]);
    expect(fromPostgres.exitCode).toBe(0);
    const intoSqlite = await runCli(["restore", join(root, "from-postgres"), "--data-dir", join(root, "sqlite-data")]);
    expect(intoSqlite.exitCode).toBe(0);
    await expectRestored(join(root, "sqlite-data"), seeded);
  });

  it("takes a consistent WAL snapshot while writes are active and skips in-flight .partial blobs", async () => {
    const root = mkdtempSync(join(tmpdir(), "querycast-backup-wal-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    const backupDir = join(root, "backup");

    const live = await startServer(settingsFor(dataDir), silentLogger, null);
    running.push(live);

    const reports = createHttpReportRepository({ baseUrl: live.url });
    const files = createHttpFileRepository({ baseUrl: live.url });
    const created = await reports.create(createEmptyReport("WAL Report"));
    const payload = new Uint8Array([10, 20, 30, 40]);
    await files.put(created.id, "ds_1", new File([payload], "data.parquet", { type: SNAPSHOT_TYPE }));

    // Simulate an in-flight upload partial file beside the committed blob.
    const wsBlobs = join(dataDir, "blobs", DEFAULT_WORKSPACE_ID);
    const partialName = `${"a".repeat(64)}.deadbeef1234.partial`;
    writeFileSync(join(wsBlobs, partialName), new Uint8Array([1, 2, 3]));

    // Hold an uncommitted write transaction open on the live SQLite file to verify WAL consistency.
    const writer = new BunDatabase(join(dataDir, "querycast.db"));
    writer.run("BEGIN IMMEDIATE");
    writer.run("INSERT INTO workspaces (id, name, created_at) VALUES ('uncommitted', 'Temp', '2026-01-01T00:00:00Z')");
    try {
      const res = await runCli(["backup", "--data-dir", dataDir, backupDir]);
      expect(res.exitCode).toBe(0);
    } finally {
      writer.run("ROLLBACK");
      writer.close();
    }

    // Backup DB is valid, standalone (no WAL sidecar), and excludes uncommitted changes.
    expect(existsSync(join(backupDir, "querycast.db-wal"))).toBe(false);
    const check = new BunDatabase(join(backupDir, "querycast.db"), { readonly: true });
    try {
      expect(check.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(check.query("SELECT id FROM workspaces WHERE id = 'uncommitted'").get()).toBeNull();
    } finally {
      check.close();
    }

    // Committed blob was copied, .partial file was skipped.
    const copiedBlobs = readdirSync(join(backupDir, "blobs", DEFAULT_WORKSPACE_ID));
    expect(copiedBlobs).toHaveLength(1);
    expect(copiedBlobs.some((name) => name.endsWith(".partial"))).toBe(false);
  });

  it("succeeds when no blobs directory exists yet and allows backing up inside dataDir/backups", async () => {
    const root = mkdtempSync(join(tmpdir(), "querycast-backup-noblobs-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    const backupDir = join(dataDir, "backups", "snap1");

    const live = await startServer(settingsFor(dataDir), silentLogger, null);
    running.push(live);

    const reports = createHttpReportRepository({ baseUrl: live.url });
    const created = await reports.create(createEmptyReport("Text Only"));
    expect(existsSync(join(dataDir, "blobs"))).toBe(false);

    const res = await runCli(["backup", backupDir, "--data-dir", dataDir]);
    expect(res.exitCode).toBe(0);
    expect(existsSync(join(backupDir, "querycast.db"))).toBe(true);
    expect(existsSync(join(backupDir, "blobs"))).toBe(true);

    // Re-running into the same backup directory cleanly replaces querycast.db.
    const rerun = await runCli(["backup", backupDir, "--data-dir", dataDir]);
    expect(rerun.exitCode).toBe(0);

    await live.stop();
    running.pop();

    const restoredDir = join(root, "restored");
    expect((await runCli(["restore", backupDir, "--data-dir", restoredDir])).exitCode).toBe(0);
    const restored = await startServer(settingsFor(restoredDir), silentLogger, null);
    running.push(restored);
    expect((await createHttpReportRepository({ baseUrl: restored.url }).get(created.id))?.name).toBe("Text Only");
  });

  it("handles --help, bad arguments, missing database, and overlapping destinations cleanly", async () => {
    const root = mkdtempSync(join(tmpdir(), "querycast-backup-cli-"));
    dirs.push(root);

    const help = await runCli(["backup", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("backup <dir>");

    const missingArg = await runCli(["backup"]);
    expect(missingArg.exitCode).toBe(2);
    expect(missingArg.stderr).toMatch(/destination directory/i);

    const notABackup = await runCli(["restore", root, "--data-dir", join(root, "restored")]);
    expect(notABackup.exitCode).toBe(1);
    expect(notABackup.stderr).toMatch(/not a QueryCast backup/);

    const extraArg = await runCli(["backup", join(root, "a"), join(root, "b")]);
    expect(extraArg.exitCode).toBe(2);

    const badFlag = await runCli(["backup", join(root, "out"), "--nope"]);
    expect(badFlag.exitCode).toBe(2);
    expect(badFlag.stderr).toContain("--nope");

    const missingDbDir = join(root, "empty-data");
    const missingDbOut = join(root, "missing-out");
    const missingDb = await runCli(["backup", missingDbOut, "--data-dir", missingDbDir]);
    expect(missingDb.exitCode).toBe(1);
    expect(missingDb.stderr).toMatch(/not found/i);
    expect(existsSync(join(missingDbDir, "querycast.db"))).toBe(false);
    expect(existsSync(missingDbOut)).toBe(false);

    const dataDir = join(root, "data");
    const live = await startServer(settingsFor(dataDir), silentLogger, null);
    running.push(live);

    const selfOverlap = await runCli(["backup", dataDir, "--data-dir", dataDir]);
    expect(selfOverlap.exitCode).toBe(1);
    expect(selfOverlap.stderr).toMatch(/data directory/i);

    const blobOverlap = await runCli(["backup", join(dataDir, "blobs", "sub"), "--data-dir", dataDir]);
    expect(blobOverlap.exitCode).toBe(1);
    expect(blobOverlap.stderr).toMatch(/blobs/i);

    // Works with sign-in turned on in the environment.
    const withAccounts = await runCli(["backup", join(root, "accounts-backup"), "--data-dir", dataDir], {
      QUERYCAST_AUTH: "accounts",
      QUERYCAST_BASE_URL: "https://studio.example.com",
    });
    expect(withAccounts.exitCode).toBe(0);
  });

  it("migrates, backs up, and restores extension-registered tables, and refuses backups missing them", async () => {
    const root = mkdtempSync(join(tmpdir(), "querycast-backup-ext-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    const backupDir = join(root, "backup");
    const restoredDir = join(root, "restored");
    const seenCalls: { migrate?: string | false; purpose?: string }[] = [];

    const ext: ExtensionsFactory = async ({ db, migrate, purpose }) => {
      seenCalls.push({ ...(migrate !== undefined && { migrate }), ...(purpose !== undefined && { purpose }) });
      const appliedMigrations: string[] = [];
      if (migrate === "latest") {
        const present = (await db.introspection.getTables()).some((t) => t.name === "ext_items");
        await sql`create table if not exists ext_items (id text primary key, val text not null)`.execute(db);
        if (!present) appliedMigrations.push("001_ext_items");
      }
      return { tables: [["ext_items", ["id"]]], appliedMigrations };
    };

    const settings = settingsFor(dataDir);
    const migrateLines: string[] = [];
    await runMigrate(settings, silentLogger, (line) => migrateLines.push(line), { extensions: ext });
    expect(migrateLines).toContain("Applied migration 001_ext_items");

    const srcDb = await openDatabase({ kind: "sqlite", path: join(dataDir, "querycast.db") }, { migrate: false });
    try {
      await sql`insert into ext_items (id, val) values ('k1', 'pro')`.execute(srcDb.db);
    } finally {
      await srcDb.close();
    }

    await runBackup(settings, backupDir, silentLogger, () => {}, { extensions: ext });
    expect(seenCalls.some((c) => c.migrate === "check" && c.purpose === "backup")).toBe(true);
    await runRestore(settingsFor(restoredDir), backupDir, { overwrite: false, extensions: ext }, silentLogger, () => {});

    const dstDb = await openDatabase({ kind: "sqlite", path: join(restoredDir, "querycast.db") }, { migrate: false });
    try {
      const rows = await sql<{ id: string; val: string }>`select id, val from ext_items`.execute(dstDb.db);
      expect(rows.rows).toEqual([{ id: "k1", val: "pro" }]);
    } finally {
      await dstDb.close();
    }

    // A backup taken without the extension's tables must never wipe existing extension rows, even with --overwrite.
    const coreOnlyDir = join(root, "core-only");
    const coreOnlyBackup = join(root, "core-only-backup");
    await runMigrate(settingsFor(coreOnlyDir), silentLogger, () => {});
    await runBackup(settingsFor(coreOnlyDir), coreOnlyBackup, silentLogger, () => {});
    await expect(
      runRestore(settingsFor(restoredDir), coreOnlyBackup, { overwrite: true, extensions: ext }, silentLogger, () => {}),
    ).rejects.toThrow(/extension tables \(ext_items\)/);
    const afterRefused = await openDatabase({ kind: "sqlite", path: join(restoredDir, "querycast.db") }, { migrate: false });
    try {
      const rows = await sql<{ id: string; val: string }>`select id, val from ext_items`.execute(afterRefused.db);
      expect(rows.rows).toEqual([{ id: "k1", val: "pro" }]);
    } finally {
      await afterRefused.close();
    }
  });
});
