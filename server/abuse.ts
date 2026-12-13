/**
 * Suspended accounts and taken-down reports. A personal workspace's id is its owner's user id, so a suspended owner's
 * workspace is closed too. The operator's commands are in `abuseCommands.ts`.
 */

import type { Db } from "./db/schema";

export async function isSuspended(db: Db, userId: string): Promise<boolean> {
  return Boolean(await db.selectFrom("suspensions").select("user_id").where("user_id", "=", userId).executeTakeFirst());
}

/** Taken down, or in a suspended owner's workspace: no link or grant opens it. */
export async function isRemoved(db: Db, workspaceId: string, reportId: string): Promise<boolean> {
  const report = await db.selectFrom("reports").select("taken_down_at").where("id", "=", reportId).executeTakeFirst();
  return Boolean(report?.taken_down_at) || (await isSuspended(db, workspaceId));
}
