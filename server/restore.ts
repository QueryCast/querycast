/**
 * Restores what `querycast backup` wrote into the database and blob store the settings name. Blobs go first, so the
 * restored rows never point at a file that isn't there yet. The backup itself is only read: its database is upgraded
 * on a temporary copy, so a backup from an older version restores into this one.
 */

import { Database as BunDatabase } from "bun:sqlite";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Kysely } from "kysely";
import { isBlobKey, type BlobKey, type BlobStore } from "./blobs/blobStore";
import { isReferenced } from "./blobs/refs";
import { createBlobStore, localBlobDir, type BlobStoreSettings } from "./blobs/selectBlobStore";
import { openDatabase, selectDatabase, SQLITE_FILE_NAME, type DatabaseTarget } from "./db";
import { lastMigration, migrateToLatest } from "./db/migrations";
import { DEFAULT_WORKSPACE_ID } from "./db/schema";
import { copyAllRows, TABLE_NAMES, type RowCounts, type TableSpec } from "./db/transfer";
import type { ExtensionsFactory } from "./extensions";
import type { Logger } from "./log";
import type { Settings } from "./settings";

export type RestoreOptions = { overwrite: boolean; extensions?: ExtensionsFactory };

export type RestoreResult = {
  rows: RowCounts;
  blobCount: number;
  upgradedWith: string[];
};

async function backupBlobs(blobsDir: string): Promise<BlobKey[]> {
  const keys: BlobKey[] = [];
  for (const workspaceId of await readdir(blobsDir).catch(() => [] as string[])) {
    for (const sha256 of await readdir(join(blobsDir, workspaceId)).catch(() => [] as string[])) {
      const key = { workspaceId, sha256 };
      if (isBlobKey(key)) keys.push(key);
    }
  }
  return keys;
}

async function existingData(db: Kysely<any>, extraTables: readonly TableSpec[] = []): Promise<string[]> {
  const present = new Set((await db.introspection.getTables()).map((table) => table.name));
  const found: string[] = [];
  for (const table of [...TABLE_NAMES, ...extraTables.map(([name]) => name)]) {
    if (table === "gc_schedule" || !present.has(table)) continue;
    let query = db.selectFrom(table).select((eb) => eb.fn.countAll().as("n"));
    if (table === "workspaces") query = query.where("id", "!=", DEFAULT_WORKSPACE_ID);
    const n = Number((await query.executeTakeFirstOrThrow()).n);
    if (n > 0) found.push(`${table} (${n})`);
  }
  return found;
}

async function restoreBlobs(store: BlobStore, blobsDir: string, keys: BlobKey[]): Promise<void> {
  for (const key of keys) {
    const path = join(blobsDir, key.workspaceId, key.sha256);
    try {
      await store.put(key, new Uint8Array(await readFile(path)));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not restore ${path}: ${reason}`);
    }
  }
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const describeTarget = (target: DatabaseTarget) => (target.kind === "sqlite" ? `SQLite at ${target.path}` : "Postgres");

export async function runRestore(
  settings: Pick<Settings, "databaseUrl"> & BlobStoreSettings,
  backupDir: string,
  options: RestoreOptions,
  log: Logger,
  write: (line: string) => void = (line) => console.log(line),
): Promise<RestoreResult> {
  const sourceDir = resolve(backupDir);
  const sourcePath = join(sourceDir, SQLITE_FILE_NAME);
  const sourceBlobsDir = join(sourceDir, "blobs");
  const target = selectDatabase(settings);
  if (target.kind === "sqlite" && resolve(target.path) === sourcePath) {
    throw new Error("Restore into another data directory: this one holds the backup itself.");
  }
  if (settings.blobStore !== "s3" && resolve(localBlobDir(settings)) === sourceBlobsDir) {
    throw new Error("Restore into another data directory: this one holds the backup's files.");
  }
  if (!(await Bun.file(sourcePath).exists())) {
    throw new Error(`${sourceDir} is not a QueryCast backup: it has no ${SQLITE_FILE_NAME}.`);
  }

  const scratch = await mkdtemp(join(tmpdir(), "querycast-restore-"));
  try {
    const copyPath = join(scratch, SQLITE_FILE_NAME);
    // VACUUM INTO reads a write-ahead log left beside the file too, and never writes to the backup.
    const backup = new BunDatabase(sourcePath, { readonly: true });
    try {
      backup.run("VACUUM INTO ?", [copyPath]);
    } finally {
      backup.close();
    }
    const source = await openDatabase({ kind: "sqlite", path: copyPath }, { migrate: false });
    try {
      await lastMigration(source.db);
      const upgradedWith = await migrateToLatest(source.db);
      if (upgradedWith.length > 0) log.info(`Upgraded the backup's database with ${upgradedWith.join(", ")}`);
      const backupTables = new Set((await source.db.introspection.getTables()).map((table) => table.name));
      const sourceExt = options.extensions
        ? await options.extensions({ db: source.db, settings: settings as Settings, log, migrate: "latest", purpose: "restore" })
        : undefined;
      const extraTables = sourceExt?.tables ?? [];
      if (extraTables.length > 0 && extraTables.every(([name]) => !backupTables.has(name))) {
        throw new Error(
          `Nothing was restored: the backup does not contain this server's extension tables (${extraTables.map(([name]) => name).join(", ")}), so restoring it would drop or overwrite their data.`,
        );
      }

      const destination = await openDatabase(target, { migrate: false });
      try {
        const found = await existingData(destination.db, extraTables);
        if (found.length > 0 && !options.overwrite) {
          throw new Error(
            `${describeTarget(target)} already holds data: ${found.join(", ")}. Restore into an empty database, or pass --overwrite to replace everything in it.`,
          );
        }
        const blobs = createBlobStore(settings);
        const keys = await backupBlobs(sourceBlobsDir);
        const inBackup = new Set(keys.map((key) => `${key.workspaceId}/${key.sha256}`));
        const missing: string[] = [];
        for (const blob of await source.db.selectFrom("blobs").select(["workspace_id", "sha256"]).execute()) {
          const key = { workspaceId: blob.workspace_id, sha256: blob.sha256 };
          if (inBackup.has(`${key.workspaceId}/${key.sha256}`) || !(await isReferenced(source.db, key.workspaceId, key.sha256))) continue;
          if (!(await blobs.store.head(key))) missing.push(`${key.workspaceId}/${key.sha256}`);
        }
        if (missing.length > 0) {
          throw new Error(`Nothing was restored: the backup is missing ${count(missing.length, "file")} its reports use: ${missing.join(", ")}`);
        }

        log.info(`Restoring ${count(keys.length, "file")} to ${blobs.description.replace(/^Blob store: /, "")}`);
        await restoreBlobs(blobs.store, sourceBlobsDir, keys);

        await migrateToLatest(destination.db);
        if (options.extensions) await options.extensions({ db: destination.db, settings: settings as Settings, log, migrate: "latest", purpose: "restore" });

        log.info(`Restoring the database into ${describeTarget(target)}`);
        const rows = await destination.db.transaction().execute((trx) => copyAllRows(source.db, trx, extraTables));

        write(
          `Restored ${describeTarget(target)}: ${count(rows.reports!, "report")}, ${count(rows.report_versions!, "saved version")}, ${count(rows.share_links!, "share link")}, ${count(rows.users!, "account")}.`,
        );
        write(`Restored ${count(keys.length, "file")}; each matched its SHA-256.`);
        return { rows, blobCount: keys.length, upgradedWith };
      } finally {
        await destination.close();
      }
    } finally {
      await source.close();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
