/**
 * A bound source spends its credential owner's Google access, so it stops once that user could no longer edit the
 * report: a grant that expired, or removal from the sign-in allow-list.
 */
import { isRemoved, isSuspended } from "../abuse";
import { allows, createAuthorise } from "../access";
import type { Db } from "../db/schema";
import { SERVER_CREDENTIAL_OWNER } from "../google/credentials";
import { hasGrant } from "../links/grants";
import type { AuthMode } from "../settings";

export type EditAccessDeps = {
  auth: AuthMode;
  /** Someone it no longer admits keeps edit access only through an in-force grant; their membership row no longer counts. */
  admits?: (email: string) => boolean;
  now: () => Date;
};

/** A member taken off the allow-list keeps a membership row until their next sign-in removes it, so `admits` is checked too. */
export async function credentialStillEdits(
  db: Db,
  deps: EditAccessDeps,
  target: { credentialOwner: string; reportId: string; workspaceId: string },
): Promise<boolean> {
  if (target.credentialOwner === SERVER_CREDENTIAL_OWNER) {
    if (deps.auth !== "none") return false;
    const access = await createAuthorise(db, deps.now)(
      { kind: "implicit" },
      { kind: "report", workspaceId: target.workspaceId, reportId: target.reportId },
    );
    return allows(access, "edit");
  }
  const row = await db
    .selectFrom("users")
    .leftJoin("memberships", (join) =>
      join.onRef("memberships.user_id", "=", "users.id").on("memberships.workspace_id", "=", target.workspaceId),
    )
    .select(["users.id", "users.email", "memberships.role as member_role"])
    .where("users.id", "=", target.credentialOwner)
    .executeTakeFirst();
  if (!row) return false;
  if (await isSuspended(db, row.id)) return false;
  if (deps.admits && !deps.admits(row.email)) {
    if (await isRemoved(db, target.workspaceId, target.reportId)) return false;
    return hasGrant(db, row.id, target.reportId, deps.now());
  }
  if (row.member_role) return true;
  const access = await createAuthorise(db, deps.now)(
    { kind: "user", userId: row.id, email: row.email },
    { kind: "report", workspaceId: target.workspaceId, reportId: target.reportId },
  );
  return allows(access, "edit");
}
