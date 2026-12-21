/**
 * Every report, file and blob route goes through one of these; `server/access.test.ts` fails for a route that does not.
 * A report the principal cannot see is answered exactly as a missing one, so access never reveals that it exists.
 */

import type { Context } from "hono";
import { NO_ACCESS, allows, type Access, type Resource } from "../access";
import type { AppBindings, AppDeps } from "../app";

export type Scope = { workspaceId: string; access: Access };

export const FORBIDDEN = { error: "You don't have permission to do that" } as const;

export function createGuard({ db, authorise }: Pick<AppDeps, "db" | "authorise">) {
  async function ask(c: Context<AppBindings>, resource: Resource): Promise<Access> {
    const principal = c.get("principal");
    return principal ? authorise(principal, resource) : NO_ACCESS;
  }

  return {
    async workspace(c: Context<AppBindings>): Promise<Scope | null> {
      const workspaceId = c.get("workspaceId");
      if (!workspaceId) return null;
      const access = await ask(c, { kind: "workspace", workspaceId });
      return allows(access, "view") ? { workspaceId, access } : null;
    },

    /** `null` both when the report does not exist and when the principal has no access. */
    async report(c: Context<AppBindings>, reportId: string): Promise<Scope | null> {
      const found = await db.selectFrom("reports").select("workspace_id").where("id", "=", reportId).executeTakeFirst();
      if (!found) return null;
      const access = await ask(c, { kind: "report", workspaceId: found.workspace_id, reportId });
      return allows(access, "view") ? { workspaceId: found.workspace_id, access } : null;
    },

    /** Same gate as `report`, returning the stored JSON in the same round trip once access is granted. */
    async reportDocument(c: Context<AppBindings>, reportId: string): Promise<(Scope & { json: string }) | null> {
      const found = await db.selectFrom("reports").select(["workspace_id", "json"]).where("id", "=", reportId).executeTakeFirst();
      if (!found) return null;
      const access = await ask(c, { kind: "report", workspaceId: found.workspace_id, reportId });
      return allows(access, "view") ? { workspaceId: found.workspace_id, access, json: found.json } : null;
    },

    /** Through `report`, the bytes are read in that report's workspace rather than the request's. */
    async blob(c: Context<AppBindings>, sha256: string, report?: { reportId: string; workspaceId: string }): Promise<Scope | null> {
      const workspaceId = report?.workspaceId ?? c.get("workspaceId");
      if (!workspaceId) return null;
      const access = await ask(c, { kind: "blob", workspaceId, sha256, ...(report && { reportId: report.reportId }) });
      return allows(access, "view") ? { workspaceId, access } : null;
    },
  };
}
