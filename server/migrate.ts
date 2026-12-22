import { openDatabase, selectDatabase } from "./db";
import { migrateToLatest } from "./db/migrations";
import type { ExtensionsFactory } from "./extensions";
import type { Logger } from "./log";
import type { Settings } from "./settings";

export async function runMigrate(
  settings: Pick<Settings, "databaseUrl" | "dataDir">,
  log: Logger,
  write: (line: string) => void = (line) => console.log(line),
  options: { extensions?: ExtensionsFactory } = {},
): Promise<string[]> {
  const target = selectDatabase(settings);
  log.info(target.kind === "sqlite" ? `Migrating SQLite at ${target.path}` : "Migrating Postgres");
  const database = await openDatabase(target, { migrate: false });
  try {
    const applied = await migrateToLatest(database.db);
    const ext = options.extensions
      ? await options.extensions({ db: database.db, settings: settings as Settings, log, migrate: "latest", purpose: "migrate" })
      : undefined;
    const allApplied = [...applied, ...(ext?.appliedMigrations ?? [])];
    if (allApplied.length === 0) {
      write(ext && ext.appliedMigrations === undefined ? "Core migrations are up to date (extension did not report applied migrations)." : "Database is already up to date.");
    } else {
      for (const name of allApplied) write(`Applied migration ${name}`);
    }
    return allApplied;
  } finally {
    await database.close();
  }
}
