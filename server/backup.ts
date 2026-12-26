/**
 * Blobs are copied before the database, then any blob the database copy names and the first pass missed (one stored
 * since) is copied too. Gc deletes bytes only once nothing names them, so a blob gone before the first pass reached it
 * is one the database copy no longer names. A backup is the same whatever the server runs on: a SQLite
 * database (Postgres is copied into one) and blobs in the local disk layout. `querycast restore` reads it back.
 */

import { Database as BunDatabase } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { sql } from "kysely";
import type { BlobKey, BlobStore } from "./blobs/blobStore";
import { isReferenced } from "./blobs/refs";
import { createBlobStore, localBlobDir, type BlobStoreSettings } from "./blobs/selectBlobStore";
import { BUSY_TIMEOUT_MS } from "./db/bunSqliteDialect";
import { openDatabase, selectDatabase, SQLITE_FILE_NAME, type DatabaseTarget } from "./db";
import { lastMigration, migrateToLatest, migrationStatus } from "./db/migrations";
import { copyAllRows, type TableSpec } from "./db/transfer";
import type { ExtensionsFactory } from "./extensions";
import type { Logger } from "./log";
import { resolveSettings, SETTINGS, type Settings } from "./settings";

export type ParseBackupResult =
  | { ok: true; dir: string; overwrite: boolean; settings: Settings; warnings: string[] }
  | { ok: false; help: boolean; errors: string[] };

export type BackupResult = {
  dialect: "sqlite" | "postgres";
  targetDir: string;
  databasePath: string;
  blobsDir: string;
  blobCount: number;
};

/** For `backup <dir>` and `restore <dir> [--overwrite]`. */
export function parseBackupArgs(
  command: "backup" | "restore",
  argv: readonly string[],
  env: Record<string, string | undefined>,
): ParseBackupResult {
  const flagArgs: string[] = [];
  const positionals: string[] = [];
  let afterDoubleDash = false;
  let overwrite = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      return { ok: false, help: true, errors: [] };
    }
    if (command === "restore" && arg === "--overwrite") {
      overwrite = true;
      continue;
    }
    if (arg.startsWith("-")) {
      flagArgs.push(arg);
      const match = /^--([a-z0-9-]+)$/.exec(arg);
      const def = match && SETTINGS.find((setting) => setting.flag === match[1]);
      if (def) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flagArgs.push(next);
          i++;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  const resolved = resolveSettings(flagArgs, env);
  if (!resolved.ok) return resolved;

  const what = command === "backup" ? "destination directory" : "backup directory";
  if (positionals.length === 0) {
    const usage = command === "backup" ? "querycast backup <dir> [options]" : "querycast restore <dir> [--overwrite] [options]";
    return { ok: false, help: false, errors: [`${command} requires a ${what}: ${usage}`] };
  }
  if (positionals.length > 1) {
    return { ok: false, help: false, errors: [`${command} takes a single ${what}, got unexpected argument: ${positionals[1]}`] };
  }
  return { ok: true, dir: positionals[0]!, overwrite, settings: resolved.settings, warnings: resolved.warnings };
}

function isSameOrInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function ensureDirectory(dir: string): Promise<void> {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) {
      throw new Error(`Backup destination ${dir} exists and is not a directory.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return;
    }
    throw err;
  }
}

function backupSqliteDatabase(sourcePath: string, tempPath: string): void {
  const db = new BunDatabase(sourcePath, { readwrite: true, create: false });
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.run("VACUUM INTO ?", [tempPath]);
  } finally {
    db.close();
  }
}

/** Before any blob is copied, so a database this version can't read fails fast. */
async function checkMigrations(
  target: DatabaseTarget,
  settings: Pick<Settings, "databaseUrl"> & BlobStoreSettings,
  log: Logger,
  extensions?: ExtensionsFactory,
): Promise<readonly TableSpec[]> {
  const source = await openDatabase(target, { migrate: false });
  try {
    await lastMigration(source.db);
    const { pending } = await migrationStatus(source.db);
    if (pending.length > 0) {
      throw new Error(`The database is missing migrations (${pending.join(", ")}). Back up with the version the server runs, or start the server or run \`querycast migrate\` first.`);
    }
    if (!extensions) return [];
    const ext = await extensions({ db: source.db, settings: settings as Settings, log, migrate: "check", purpose: "backup" });
    return ext.tables ?? [];
  } finally {
    await source.close();
  }
}

async function backupPostgresDatabase(
  url: string,
  tempPath: string,
  settings: Pick<Settings, "databaseUrl"> & BlobStoreSettings,
  log: Logger,
  extraTables: readonly TableSpec[],
  extensions?: ExtensionsFactory,
): Promise<void> {
  const source = await openDatabase({ kind: "postgres", url }, { migrate: false });
  try {
    const dump = await openDatabase({ kind: "sqlite", path: tempPath }, { migrate: false });
    try {
      await migrateToLatest(dump.db);
      if (extensions) await extensions({ db: dump.db, settings: settings as Settings, log, migrate: "latest", purpose: "backup" });
      await source.db
        .transaction()
        .setIsolationLevel("repeatable read")
        .setAccessMode("read only")
        .execute((snapshot) => dump.db.transaction().execute((trx) => copyAllRows(snapshot, trx, extraTables)));
    } finally {
      await dump.close();
    }
  } finally {
    await source.close();
  }
}

/** `false`: the store no longer has it. */
async function copyBlob(store: BlobStore, key: BlobKey, destBlobsDir: string): Promise<boolean> {
  const bytes = await store.stream(key);
  if (!bytes) return false;
  const dir = join(destBlobsDir, key.workspaceId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const final = join(dir, key.sha256);
  const partial = `${final}.${randomBytes(6).toString("hex")}.partial`;
  try {
    await pipeline(Readable.fromWeb(bytes as unknown as import("node:stream/web").ReadableStream<Uint8Array>), createWriteStream(partial, { mode: 0o600 }));
    await rename(partial, final);
  } catch (err) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw err;
  }
  return true;
}

/** Copies what the database copy names and the first pass missed; throws if the store no longer has some of it. */
async function backfillBlobs(store: BlobStore, tempPath: string, destBlobsDir: string, copied: Set<string>): Promise<void> {
  const dump = await openDatabase({ kind: "sqlite", path: tempPath }, { migrate: false });
  try {
    const missing: string[] = [];
    for (const row of await dump.db.selectFrom("blobs").select(["workspace_id", "sha256"]).execute()) {
      const name = `${row.workspace_id}/${row.sha256}`;
      if (copied.has(name) || !(await isReferenced(dump.db, row.workspace_id, row.sha256))) continue;
      if (await copyBlob(store, { workspaceId: row.workspace_id, sha256: row.sha256 }, destBlobsDir)) copied.add(name);
      else missing.push(name);
    }
    // An upload not yet attached: its bytes may have arrived after the first pass, or never.
    for (const row of await dump.db.selectFrom("pending_uploads").select(["workspace_id", "sha256"]).distinct().execute()) {
      const name = `${row.workspace_id}/${row.sha256}`;
      if (!copied.has(name) && (await copyBlob(store, { workspaceId: row.workspace_id, sha256: row.sha256 }, destBlobsDir))) copied.add(name);
    }
    if (missing.length > 0) {
      throw new Error(`The blob store is missing ${missing.length} file${missing.length === 1 ? "" : "s"} that reports use, so this backup could not be restored: ${missing.join(", ")}`);
    }
    // Closing can leave rows in the write-ahead log, which the rename would leave behind.
    await sql`pragma journal_mode = delete`.execute(dump.db);
  } finally {
    await dump.close();
  }
}

export async function runBackup(
  settings: Pick<Settings, "databaseUrl"> & BlobStoreSettings,
  targetDir: string,
  log: Logger,
  write: (line: string) => void = (line) => console.log(line),
  options: { extensions?: ExtensionsFactory } = {},
): Promise<BackupResult> {
  const blobs = createBlobStore(settings);
  const resolvedDataDir = resolve(settings.dataDir);
  const resolvedTargetDir = resolve(targetDir);
  const sourceBlobsDir = resolve(localBlobDir(settings));
  const destBlobsDir = join(resolvedTargetDir, "blobs");
  const target = selectDatabase(settings);

  if (resolvedTargetDir === resolvedDataDir) {
    throw new Error("Backup destination cannot be the data directory itself.");
  }
  if (isSameOrInside(sourceBlobsDir, destBlobsDir) || isSameOrInside(destBlobsDir, sourceBlobsDir)) {
    throw new Error("Backup destination overlaps with the blobs directory.");
  }
  if (target.kind === "sqlite") {
    if (target.path === ":memory:") {
      throw new Error("Cannot back up an in-memory SQLite database.");
    }
    const destDbPath = join(resolvedTargetDir, SQLITE_FILE_NAME);
    if (resolve(destDbPath) === resolve(target.path)) {
      throw new Error("Backup destination database path matches the source SQLite database.");
    }
    if (!existsSync(target.path)) {
      throw new Error(`SQLite database not found at ${target.path}. Check --data-dir or QUERYCAST_DATABASE_URL.`);
    }
  }

  await ensureDirectory(resolvedTargetDir);

  const extraTables = await checkMigrations(target, settings, log, options.extensions);
  const blobSource = blobs.description.replace(/^Blob store: /, "");
  log.info(`Backing up blobs from ${blobSource} to ${destBlobsDir}`);
  await mkdir(destBlobsDir, { recursive: true, mode: 0o700 });
  const copied = new Set<string>();
  for (const blob of await blobs.store.list()) {
    if (await copyBlob(blobs.store, blob, destBlobsDir)) copied.add(`${blob.workspaceId}/${blob.sha256}`);
  }

  const destDbPath = join(resolvedTargetDir, SQLITE_FILE_NAME);
  const tempPath = `${destDbPath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    if (target.kind === "postgres") {
      log.info(`Backing up Postgres to ${destDbPath}`);
      await backupPostgresDatabase(target.url, tempPath, settings, log, extraTables, options.extensions);
    } else {
      log.info(`Backing up SQLite from ${target.path} to ${destDbPath}`);
      backupSqliteDatabase(target.path, tempPath);
    }
    await backfillBlobs(blobs.store, tempPath, destBlobsDir, copied);
    await chmod(tempPath, 0o600).catch(() => undefined);
    await rename(tempPath, destDbPath);
  } catch (err) {
    for (const path of [tempPath, `${tempPath}-wal`, `${tempPath}-shm`]) await rm(path, { force: true }).catch(() => undefined);
    throw err;
  }
  const blobCount = copied.size;

  write(`Backed up the ${target.kind === "postgres" ? "Postgres" : "SQLite"} database to ${destDbPath}.`);
  write(`Copied ${blobCount} blob${blobCount === 1 ? "" : "s"} to ${destBlobsDir}.`);
  return {
    dialect: target.kind,
    targetDir: resolvedTargetDir,
    databasePath: destDbPath,
    blobsDir: destBlobsDir,
    blobCount,
  };
}
