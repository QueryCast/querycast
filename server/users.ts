import { PostgresAdapter } from "kysely";
import { deleteChangesOf } from "./ai/changes";
import { deleteBindingsForCredential, dropDetachedBindingsIn } from "./bindings/store";
import { deleteLiveSourcesOf } from "./live/connections";
import { releaseSaved } from "./sources/saved";
import type { Db, MembershipRole } from "./db/schema";
import { holdWorkspace } from "./db/workspaceLock";

/** Safe to call on every request and from concurrent first requests. */
export async function ensureMember(db: Db, userId: string, workspaceId: string, role: MembershipRole): Promise<void> {
  if (await membershipRole(db, userId, workspaceId)) return;
  await db.transaction().execute(async (trx) => {
    await holdWorkspace(trx, workspaceId);
    if (await addMembership(trx, workspaceId, userId, role)) await dropDetachedBindingsIn(trx, workspaceId);
  });
}

/** The workspace's id is its owner's user id, so concurrent first requests create one workspace, not two. */
export async function ensurePersonalWorkspace(db: Db, userId: string): Promise<void> {
  const workspaceId = personalWorkspaceId(userId);
  if (await membershipRole(db, userId, workspaceId)) return;
  await db
    .insertInto("workspaces")
    .values({ id: workspaceId, name: "Personal", created_at: new Date().toISOString() })
    .onConflict((oc) => oc.column("id").doNothing())
    .execute();
  await addMembership(db, workspaceId, userId, "owner");
}

export const personalWorkspaceId = (userId: string): string => userId;

async function addMembership(db: Db, workspaceId: string, userId: string, role: MembershipRole): Promise<boolean> {
  const added = await db
    .insertInto("memberships")
    .values({ workspace_id: workspaceId, user_id: userId, role, created_at: new Date().toISOString() })
    .onConflict((oc) => oc.columns(["workspace_id", "user_id"]).doNothing())
    .executeTakeFirst();
  return Number(added.numInsertedOrUpdatedRows ?? 0) > 0;
}

export async function membershipRole(db: Db, userId: string, workspaceId: string): Promise<MembershipRole | null> {
  const row = await db
    .selectFrom("memberships")
    .select("role")
    .where("workspace_id", "=", workspaceId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return row?.role ?? null;
}

/** Leaves their Google credential and bindings in other workspaces intact, with no Google revoke. */
export async function removeMember(db: Db, workspaceId: string, userId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    if (!(await holdWorkspace(trx, workspaceId))) return;
    await trx.deleteFrom("memberships").where("workspace_id", "=", workspaceId).where("user_id", "=", userId).execute();
    await deleteBindingsForCredential(trx, userId, { workspaceId });
    await deleteLiveSourcesOf(trx, userId, { workspaceId });
    await releaseSaved(trx, userId, new Date().toISOString(), { workspaceId });
    await deleteChangesOf(trx, userId, workspaceId);
  });
}

/**
 * Anything keyed by report goes through foreign-key cascades. A table keyed by workspace alone must be cleared here
 * before its workspace is deleted.
 */
export async function deleteAccount(db: Db, userId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const owned = await trx.selectFrom("memberships").select("workspace_id").where("user_id", "=", userId).where("role", "=", "owner").execute();
    const workspaceIds = owned.map((row) => row.workspace_id);
    const ownedSet = new Set(workspaceIds);
    const bound = await trx.selectFrom("sheet_bindings").select("workspace_id").distinct().where("credential_user_id", "=", userId).execute();
    const saved = await trx.selectFrom("reports").select("workspace_id").distinct().where("owner", "=", userId).where("kind", "=", "data").execute();
    const allWorkspaceIds = [...new Set([...workspaceIds, ...[...bound, ...saved].map((row) => row.workspace_id)])].sort();
    // Locked first in id order, as report and unlink writes lock workspaces before touching child rows.
    for (const id of allWorkspaceIds) {
      if (ownedSet.has(id)) {
        if (trx.getExecutor().adapter instanceof PostgresAdapter) {
          await trx.selectFrom("workspaces").select("id").where("id", "=", id).forUpdate().execute();
        }
      } else {
        await holdWorkspace(trx, id);
      }
    }
    if (workspaceIds.length > 0) {
      await trx.deleteFrom("blob_refs").where("workspace_id", "in", workspaceIds).execute();
      await trx.deleteFrom("reports").where("workspace_id", "in", workspaceIds).execute();
      await trx.deleteFrom("blobs").where("workspace_id", "in", workspaceIds).execute();
      await trx.deleteFrom("memberships").where("workspace_id", "in", workspaceIds).execute();
      await trx.deleteFrom("workspaces").where("id", "in", workspaceIds).execute();
    }
    await deleteBindingsForCredential(trx, userId);
    await deleteLiveSourcesOf(trx, userId);
    await releaseSaved(trx, userId, new Date().toISOString());
    // No foreign key, since the shared `server` credential has no user.
    await trx.deleteFrom("google_credentials").where("user_id", "=", userId).execute();
    await trx.deleteFrom("google_pending_credentials").where("user_id", "=", userId).execute();
    await trx.deleteFrom("ai_tokens").where("owner", "=", userId).execute();
    await deleteChangesOf(trx, userId);
    // Its sessions and sign-in accounts go with it, through their foreign keys.
    await trx.deleteFrom("users").where("id", "=", userId).execute();
  });
}
