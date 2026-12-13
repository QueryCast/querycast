import { PostgresAdapter } from "kysely";
import { deleteBindingsForCredential } from "./bindings/store";
import { deletePostgresSourcesOf } from "./postgres/store";
import type { Db, MembershipRole } from "./db/schema";

/** Safe to call on every request and from concurrent first requests. */
export async function ensureMember(db: Db, userId: string, workspaceId: string, role: MembershipRole): Promise<void> {
  if (await membershipRole(db, userId, workspaceId)) return;
  await addMembership(db, workspaceId, userId, role);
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

async function addMembership(db: Db, workspaceId: string, userId: string, role: MembershipRole): Promise<void> {
  await db
    .insertInto("memberships")
    .values({ workspace_id: workspaceId, user_id: userId, role, created_at: new Date().toISOString() })
    .onConflict((oc) => oc.columns(["workspace_id", "user_id"]).doNothing())
    .execute();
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
    await trx.deleteFrom("memberships").where("workspace_id", "=", workspaceId).where("user_id", "=", userId).execute();
    await deleteBindingsForCredential(trx, userId, { workspaceId });
    await deletePostgresSourcesOf(trx, userId, { workspaceId });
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
    if (workspaceIds.length > 0) {
      // Locked first, as report writes lock them before touching reports: the other order deadlocks on Postgres.
      if (trx.getExecutor().adapter instanceof PostgresAdapter) {
        await trx.selectFrom("workspaces").select("id").where("id", "in", workspaceIds).forUpdate().execute();
      }
      await trx.deleteFrom("blob_refs").where("workspace_id", "in", workspaceIds).execute();
      await trx.deleteFrom("reports").where("workspace_id", "in", workspaceIds).execute();
      await trx.deleteFrom("blobs").where("workspace_id", "in", workspaceIds).execute();
      await trx.deleteFrom("memberships").where("workspace_id", "in", workspaceIds).execute();
      await trx.deleteFrom("workspaces").where("id", "in", workspaceIds).execute();
    }
    await deleteBindingsForCredential(trx, userId);
    await deletePostgresSourcesOf(trx, userId);
    // No foreign key, since the shared `server` credential has no user.
    await trx.deleteFrom("google_credentials").where("user_id", "=", userId).execute();
    await trx.deleteFrom("google_pending_credentials").where("user_id", "=", userId).execute();
    // Its sessions and sign-in accounts go with it, through their foreign keys.
    await trx.deleteFrom("users").where("id", "=", userId).execute();
  });
}
