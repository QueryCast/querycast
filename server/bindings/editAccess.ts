/**
 * A bound source spends its credential owner's Google access, so it stops once that user could no longer edit the
 * report: a grant that expired, or removal from the sign-in allow-list.
 */
import { allows, createAuthorise, type Principal } from "../access";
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
  const principal = await credentialPrincipal(db, deps, target.credentialOwner);
  if (!principal) return false;
  if (principal.kind === "user" && deps.admits && !deps.admits(principal.email)) {
    return hasGrant(db, principal.userId, target.reportId, deps.now());
  }
  const access = await createAuthorise(db, deps.now)(principal, { kind: "report", workspaceId: target.workspaceId, reportId: target.reportId });
  return allows(access, "edit");
}

async function credentialPrincipal(db: Db, deps: EditAccessDeps, owner: string): Promise<Principal | null> {
  if (owner === SERVER_CREDENTIAL_OWNER) return deps.auth === "none" ? { kind: "implicit" } : null;
  const user = await db.selectFrom("users").select(["id", "email"]).where("id", "=", owner).executeTakeFirst();
  return user ? { kind: "user", userId: user.id, email: user.email } : null;
}
