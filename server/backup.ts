/**
 * The database is copied before the blobs: blobs are stored before their rows are registered, so every blob the
 * snapshot references already exists when blobs are copied. A backup is the same whatever the server runs on: a SQLite
 * database (Postgres is copied into one) and blobs in the local disk layout. `querycast restore` reads it back.
 */

import { Database as BunDatabase } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { sql } from "kysely";
import type { BlobStore } from "./blobs/blobStore";
import { createBlobStore, localBlobDir, type BlobStoreSettings } from "./blobs/selectBlobStore";
import { BUSY_TIMEOUT_MS } from "./db/bunSqliteDialect";
import { openDatabase, selectDatabase, SQLITE_FILE_NAME } from "./db";
import { lastMigration, migrateToLatest, migrationStatus } from "./db/migrations";
import { copyAllRows } from "./db/transfer";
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
      await mkdir(dir, { recursive: true });
      return;
    }
    throw err;
  }
}

async function backupSqliteDatabase(sourcePath: string, destPath: string): Promise<void> {
  if (sourcePath === ":memory:") {
    throw new Error("Cannot back up an in-memory SQLite database.");
  }
  if (!existsSync(sourcePath)) {
    throw new Error(`SQLite database not found at ${sourcePath}. Check --data-dir or QUERYCAST_DATABASE_URL.`);
  }
  const tempPath = `${destPath}.${randomBytes(6).toString("hex")}.tmp`;
  const db = new BunDatabase(sourcePath, { readwrite: true, create: false });
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.prepare("VACUUM INTO ?").run(tempPath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  } finally {
    db.close();
  }
  try {
    await rename(tempPath, destPath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function backupPostgresDatabase(url: string, destPath: string): Promise<void> {
  const tempPath = `${destPath}.${randomBytes(6).toString("hex")}.tmp`;
  const source = await openDatabase({ kind: "postgres", url }, { migrate: false });
  try {
    await lastMigration(source.db);
    const { pending } = await migrationStatus(source.db);
    if (pending.length > 0) {
      throw new Error(`The database is missing migrations (${pending.join(", ")}). Back up with the version the server runs, or start the server or run \`querycast migrate\` first.`);
    }
    const dump = await openDatabase({ kind: "sqlite", path: tempPath }, { migrate: false });
    try {
      await migrateToLatest(dump.db);
      await source.db
        .transaction()
        .setIsolationLevel("repeatable read")
        .setAccessMode("read only")
        .execute((snapshot) => dump.db.transaction().execute((trx) => copyAllRows(snapshot, trx)));
      // Closing can leave rows in the write-ahead log, which the rename below would leave behind.
      await sql`pragma journal_mode = delete`.execute(dump.db);
    } finally {
      await dump.close();
    }
    await rename(tempPath, destPath);
  } catch (err) {
    for (const path of [tempPath, `${tempPath}-wal`, `${tempPath}-shm`]) await rm(path, { force: true }).catch(() => undefined);
    throw err;
  } finally {
    await source.close();
  }
}

async function copyBlobs(store: BlobStore, destBlobsDir: string): Promise<number> {
  await mkdir(destBlobsDir, { recursive: true });
  let count = 0;
  for (const blob of await store.list()) {
    const bytes = await store.stream(blob);
    if (!bytes) continue; // gc removed it since it was listed: nothing references it
    const dir = join(destBlobsDir, blob.workspaceId);
    await mkdir(dir, { recursive: true });
    const final = join(dir, blob.sha256);
    const partial = `${final}.${randomBytes(6).toString("hex")}.partial`;
    try {
      await pipeline(Readable.fromWeb(bytes as unknown as import("node:stream/web").ReadableStream<Uint8Array>), createWriteStream(partial));
      await rename(partial, final);
    } catch (err) {
      await rm(partial, { force: true }).catch(() => undefined);
      throw err;
    }
    count++;
  }
  return count;
}

export async function runBackup(
  settings: Pick<Settings, "databaseUrl"> & BlobStoreSettings,
  targetDir: string,
  log: Logger,
  write: (line: string) => void = (line) => console.log(line),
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

  const blobSource = blobs.description.replace(/^Blob store: /, "");
  const destDbPath = join(resolvedTargetDir, SQLITE_FILE_NAME);
  if (target.kind === "postgres") {
    log.info(`Backing up Postgres to ${destDbPath}`);
    await backupPostgresDatabase(target.url, destDbPath);
  } else {
    log.info(`Backing up SQLite from ${target.path} to ${destDbPath}`);
    await backupSqliteDatabase(target.path, destDbPath);
  }

  log.info(`Backing up blobs from ${blobSource} to ${destBlobsDir}`);
  const blobCount = await copyBlobs(blobs.store, destBlobsDir);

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
