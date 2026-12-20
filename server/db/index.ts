import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Kysely } from "kysely";
import { Pool } from "pg";
import type { Settings } from "../settings";
import { BunSqliteDialect } from "./bunSqliteDialect";
import { migrateToLatest, MigrationSafePostgresDialect, migrationStatus } from "./migrations";
import type { Db, Schema } from "./schema";

export const SQLITE_FILE_NAME = "querycast.db";

export type DatabaseTarget = { kind: "sqlite"; path: string } | { kind: "postgres"; url: string };

export function selectDatabase(settings: Pick<Settings, "databaseUrl" | "dataDir">): DatabaseTarget {
  const url = settings.databaseUrl;
  if (url && /^postgres(ql)?:\/\//i.test(url)) return { kind: "postgres", url };
  if (url) {
    return { kind: "sqlite", path: url.replace(/^sqlite:(\/\/)?/i, "") };
  }
  return { kind: "sqlite", path: join(settings.dataDir, SQLITE_FILE_NAME) };
}

export type Database = {
  db: Db;
  dialect: DatabaseTarget["kind"];
  close(): Promise<void>;
};

export const POSTGRES_CONNECT_TIMEOUT_MS = 10_000;

export type OpenDatabaseOptions = {
  /**
   * Only the server and `querycast migrate` upgrade a database. Other commands pass `"new-only"`: they set up an empty
   * database, but a run from a newer build refuses one that older servers may still be using.
   */
  migrate?: boolean | "new-only";
  connectTimeoutMs?: number;
};

export async function openDatabase(target: DatabaseTarget, options: OpenDatabaseOptions = {}): Promise<Database> {
  const db = target.kind === "postgres" ? openPostgres(target.url, options.connectTimeoutMs) : openSqlite(target.path);
  const migrate = options.migrate ?? true;
  try {
    if (migrate === "new-only") {
      const { pending, applied } = await migrationStatus(db);
      if (applied === 0) await migrateToLatest(db);
      else if (pending.length > 0) {
        throw new Error(`The database is missing migrations (${pending.join(", ")}). Start the server or run \`querycast migrate\` with the same settings first.`);
      }
    } else if (migrate) await migrateToLatest(db);
    else if (target.kind === "postgres") await db.selectNoFrom((eb) => eb.lit(1).as("one")).execute();
  } catch (err) {
    await db.destroy().catch(() => {});
    throw err;
  }
  return { db, dialect: target.kind, close: () => db.destroy() };
}

function openPostgres(url: string, connectTimeoutMs = POSTGRES_CONNECT_TIMEOUT_MS): Db {
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: connectTimeoutMs });
  // Without a listener, an idle client's error is an unhandled EventEmitter exception; pg discards the client itself.
  pool.on("error", () => {});
  // The same for one lost in the middle of a query, whose own promise rejects.
  pool.on("connect", (client) => client.on("error", () => {}));
  return new Kysely<Schema>({ dialect: new MigrationSafePostgresDialect({ pool }) });
}

function openSqlite(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  return new Kysely<Schema>({ dialect: new BunSqliteDialect({ path }) });
}

export async function migrateDatabase(target: DatabaseTarget): Promise<string[]> {
  const database = await openDatabase(target, { migrate: false });
  try {
    return await migrateToLatest(database.db);
  } finally {
    await database.close();
  }
}
