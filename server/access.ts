/**
 * `authorise` is the one function that decides what a principal may do with a resource; every report, file and blob
 * route asks it and nothing else decides. See docs/internals/05_auth-and-sharing.md.
 */

import { isRemoved } from "./abuse";
import { reportShowsImage } from "./blobs/refs";
import { grantReferencesBlob, hasGrant } from "./links/grants";
import type { Db, ShareLinkRole } from "./db/schema";
import { DEFAULT_WORKSPACE_ID } from "./db/schema";
import type { WorkspaceMode } from "./settings";
import { membershipRole, personalWorkspaceId } from "./users";

export type Principal =
  | { kind: "implicit" }
  | { kind: "user"; userId: string; email: string }
  | { kind: "share-link"; linkId: string; workspaceId: string; reportId: string; role: ShareLinkRole };

export type Role = "none" | "view" | "edit";

/** `manage`: rename, delete, duplicate in place and share links. An edit-link grantee has `edit` without it. */
export type Access = { role: Role; manage: boolean };

export const NO_ACCESS: Access = { role: "none", manage: false };
const FULL_ACCESS: Access = { role: "edit", manage: true };
const GRANTED: Access = { role: "edit", manage: false };
const VIEW_ONLY: Access = { role: "view", manage: false };

export type Resource =
  | { kind: "workspace"; workspaceId: string }
  | { kind: "report"; workspaceId: string; reportId: string }
  /** `reportId`: only the report the bytes are read through is asked. */
  | { kind: "blob"; workspaceId: string; sha256: string; reportId?: string };

export type Authorise = (principal: Principal, resource: Resource) => Promise<Access>;

export function workspaceOf(principal: Principal, workspaces: WorkspaceMode = "shared"): string {
  if (principal.kind === "share-link") return principal.workspaceId;
  return principal.kind === "user" && workspaces === "personal" ? personalWorkspaceId(principal.userId) : DEFAULT_WORKSPACE_ID;
}

const verifiedMemberWorkspace = new WeakMap<Principal, string>();

/** Records a membership verified earlier in this same HTTP request so `createAuthorise` avoids re-querying it. */
export function markRequestMember(principal: Principal, workspaceId: string): void {
  verifiedMemberWorkspace.set(principal, workspaceId);
}

async function memberRole(db: Db, principal: Principal, workspaceId: string): Promise<Role> {
  switch (principal.kind) {
    case "implicit":
      return workspaceId === DEFAULT_WORKSPACE_ID ? "edit" : "none";
    case "user":
      if (verifiedMemberWorkspace.get(principal) === workspaceId) return "edit";
      return (await membershipRole(db, principal.userId, workspaceId)) ? "edit" : "none";
    case "share-link":
      return "none";
  }
}

export function createAuthorise(db: Db, now: () => Date = () => new Date()): Authorise {
  return async (principal, resource) => {
    if (principal.kind === "share-link") {
      // An edit link's token alone opens nothing: the person signs in to join, and their grant opens the report.
      if (principal.role !== "view" || resource.workspaceId !== principal.workspaceId) return NO_ACCESS;
      switch (resource.kind) {
        case "workspace":
          return NO_ACCESS;
        case "report":
          return resource.reportId === principal.reportId ? VIEW_ONLY : NO_ACCESS;
        case "blob":
          // Never a source's rows, which hold more than the report shows: their queries run on the server.
          return (await reportShowsImage(db, principal.workspaceId, principal.reportId, resource.sha256)) ? VIEW_ONLY : NO_ACCESS;
      }
    }
    if ((await memberRole(db, principal, resource.workspaceId)) === "edit") return FULL_ACCESS;
    if (principal.kind !== "user") return NO_ACCESS;
    switch (resource.kind) {
      case "workspace":
        return NO_ACCESS;
      case "report":
        if (await isRemoved(db, resource.workspaceId, resource.reportId)) return NO_ACCESS;
        return (await hasGrant(db, principal.userId, resource.reportId, now())) ? GRANTED : NO_ACCESS;
      case "blob":
        if (resource.reportId !== undefined && (await isRemoved(db, resource.workspaceId, resource.reportId))) return NO_ACCESS;
        return (await grantReferencesBlob(db, principal.userId, resource.workspaceId, resource.sha256, now(), resource.reportId)) ? VIEW_ONLY : NO_ACCESS;
    }
  };
}

export type Need = "view" | "edit" | "manage";

export function allows(access: Access, need: Need): boolean {
  switch (need) {
    case "view":
      return access.role === "view" || access.role === "edit";
    case "edit":
      return access.role === "edit";
    case "manage":
      return access.role === "edit" && access.manage;
  }
}
