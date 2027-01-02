import type { Access } from "../access";
import type { Db } from "../db/schema";

/**
 * Why a change waits for the person to apply it, or `null` when a tool may save it itself: only someone's own report that
 * nobody else reaches by link. Asked again inside the save, under the workspace lock a new share link also takes.
 */
export async function approvalReason(db: Db, reportId: string, access: Access, now: Date): Promise<string | null> {
  if (!access.manage) return "this report belongs to someone else";
  const link = await db
    .selectFrom("share_links")
    .select("id")
    .where("report_id", "=", reportId)
    .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now.toISOString())]))
    .executeTakeFirst();
  return link ? "this report is shared by link, so other people would see the change at once" : null;
}
