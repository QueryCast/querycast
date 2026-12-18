import { PostgresAdapter } from "kysely";
import type { Db } from "./schema";

/**
 * Writes to one workspace take turns on its row, as SQLite's single writer already makes them, and so wait for an
 * account deletion that holds it rather than deadlocking with it. `false`: the workspace is gone.
 */
export async function holdWorkspace(trx: Db, workspaceId: string): Promise<boolean> {
  const held = await trx
    .selectFrom("workspaces")
    .select("id")
    .where("id", "=", workspaceId)
    .$if(trx.getExecutor().adapter instanceof PostgresAdapter, (query) => query.forNoKeyUpdate())
    .executeTakeFirst();
  return Boolean(held);
}
