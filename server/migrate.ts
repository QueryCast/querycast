import { migrateDatabase, selectDatabase } from "./db";
import type { Logger } from "./log";
import type { Settings } from "./settings";

export async function runMigrate(
  settings: Pick<Settings, "databaseUrl" | "dataDir">,
  log: Logger,
  write: (line: string) => void = (line) => console.log(line),
): Promise<string[]> {
  const target = selectDatabase(settings);
  log.info(target.kind === "sqlite" ? `Migrating SQLite at ${target.path}` : "Migrating Postgres");
  const applied = await migrateDatabase(target);
  if (applied.length === 0) {
    write("Database is already up to date.");
  } else {
    for (const name of applied) write(`Applied migration ${name}`);
  }
  return applied;
}
