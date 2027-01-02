/**
 * A grant reaches one report and the bytes it references, nothing else in its workspace. Resetting a link keeps its row,
 * so `removeLinkGrants` clears its grants then.
 */

import { reportReferencesBlob, versionReferencesBlob } from "../blobs/refs";
import { deleteBindingsForReportUser, dropDetachedBindings } from "../bindings/store";
import type { Db } from "../db/schema";
import { holdWorkspace } from "../db/workspaceLock";

export type GrantMember = { userId: string; email: string; joinedAt: string };

/** A grant lasts only while its edit link has not expired; an expired link keeps its rows but they open nothing. */
function liveGrants(db: Db, now: Date) {
  const at = now.toISOString();
  return db
    .selectFrom("report_grants")
    .innerJoin("share_links", "share_links.id", "report_grants.link_id")
    .where((eb) => eb.or([eb("share_links.expires_at", "is", null), eb("share_links.expires_at", ">", at)]));
}

export async function hasGrant(db: Db, userId: string, reportId: string, now: Date): Promise<boolean> {
  const row = await liveGrants(db, now)
    .select("report_grants.report_id")
    .where("report_grants.user_id", "=", userId)
    .where("report_grants.report_id", "=", reportId)
    .executeTakeFirst();
  return Boolean(row);
}

/** What lets someone outside the allow-list sign in at all. */
export async function hasAnyGrant(db: Db, userId: string, now: Date): Promise<boolean> {
  const row = await liveGrants(db, now).select("report_grants.report_id").where("report_grants.user_id", "=", userId).executeTakeFirst();
  return Boolean(row);
}

export async function grantReferencesBlob(
  db: Db,
  userId: string,
  workspaceId: string,
  sha256: string,
  now: Date,
  reportId?: string,
): Promise<boolean> {
  let query = liveGrants(db, now)
    .innerJoin("reports", "reports.id", "report_grants.report_id")
    .select("reports.id")
    .where("report_grants.user_id", "=", userId)
    .where("reports.workspace_id", "=", workspaceId);
  if (reportId !== undefined) query = query.where("reports.id", "=", reportId);
  for (const { id } of await query.execute()) {
    // A grant is edit access, so a version preview's snapshots are readable too.
    if ((await reportReferencesBlob(db, workspaceId, id, sha256)) || (await versionReferencesBlob(db, workspaceId, id, sha256))) return true;
  }
  return false;
}

/** Joining again moves the grant to the new link, so someone whose first link expired gets back in with another. */
export async function addGrant(db: Db, grant: { reportId: string; userId: string; linkId: string; now: Date }): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const report = await trx.selectFrom("reports").select("workspace_id").where("id", "=", grant.reportId).executeTakeFirst();
    if (!report || !(await holdWorkspace(trx, report.workspace_id))) return;
    if (!(await hasGrant(trx, grant.userId, grant.reportId, grant.now))) await dropDetachedBindings(trx, grant.reportId);
    await trx
      .insertInto("report_grants")
      .values({ report_id: grant.reportId, user_id: grant.userId, link_id: grant.linkId, created_at: grant.now.toISOString() })
      .onConflict((oc) =>
        oc.columns(["report_id", "user_id"]).doUpdateSet({ link_id: grant.linkId, created_at: grant.now.toISOString() }),
      )
      .execute();
  });
}

export async function removeGrant(db: Db, reportId: string, userId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await deleteBindingsForReportUser(trx, reportId, userId);
    await trx.deleteFrom("report_grants").where("report_id", "=", reportId).where("user_id", "=", userId).execute();
  });
}

export async function removeLinkGrants(db: Db, linkId: string): Promise<void> {
  const grants = await db.selectFrom("report_grants").select(["report_id", "user_id"]).where("link_id", "=", linkId).execute();
  await db.deleteFrom("report_grants").where("link_id", "=", linkId).execute();
  for (const grant of grants) {
    await deleteBindingsForReportUser(db, grant.report_id, grant.user_id);
  }
}

export async function membersByLink(db: Db, reportId: string): Promise<Map<string, GrantMember[]>> {
  const rows = await db
    .selectFrom("report_grants")
    .innerJoin("users", "users.id", "report_grants.user_id")
    .select(["report_grants.link_id", "users.id", "users.email", "report_grants.created_at"])
    .where("report_grants.report_id", "=", reportId)
    .orderBy("report_grants.created_at", "asc")
    .orderBy("users.email", "asc")
    .execute();
  const byLink = new Map<string, GrantMember[]>();
  for (const row of rows) {
    const list = byLink.get(row.link_id) ?? [];
    list.push({ userId: row.id, email: row.email, joinedAt: row.created_at });
    byLink.set(row.link_id, list);
  }
  return byLink;
}

/** `owner` is whoever made the edit link they joined through, `null` once that account is gone. */
export type SharedReport = { id: string; name: string; rev: number; createdAt: string; updatedAt: string; owner: string | null };

export async function sharedWith(db: Db, userId: string, now: Date): Promise<SharedReport[]> {
  const rows = await liveGrants(db, now)
    .innerJoin("reports", "reports.id", "report_grants.report_id")
    .leftJoin("users", "users.id", "share_links.created_by")
    .select(["reports.id", "reports.name", "reports.rev", "reports.created_at", "reports.updated_at", "users.email"])
    .where("report_grants.user_id", "=", userId)
    .where("reports.taken_down_at", "is", null)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("suspensions").select("suspensions.user_id").whereRef("suspensions.user_id", "=", "reports.workspace_id"))))
    .orderBy("reports.updated_at", "desc")
    .orderBy("reports.created_at", "desc")
    .orderBy("reports.id", "asc")
    .execute();
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    rev: Number(row.rev),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    owner: row.email ?? null,
  }));
}
