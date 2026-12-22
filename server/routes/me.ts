import { Hono } from "hono";
import type { AppBindings, AppDeps } from "../app";
import { allows } from "../access";
import { createCredentials } from "../google/credentials";
import { createLimits } from "../limits";
import { deleteAccount } from "../users";
import { discardPending, revokeStored } from "./google";
import { createGuard } from "./guard";

const SHARED_ACCOUNTS = "This server's administrator manages its accounts: ask them to remove yours.";

/**
 * DELETE answers 403 with `workspaces=shared`: the team's reports are shared, so whoever runs the server removes
 * accounts. `library` is `false` for someone outside a self-host allow-list who only edits
 * reports shared with them.
 */
export function meRoutes(deps: Pick<AppDeps, "db" | "authorise" | "settings" | "googleConnect" | "log" | "now" | "extensions">): Hono<AppBindings> {
  const { db, settings, googleConnect, log, now } = deps;
  const guard = createGuard(deps);
  const app = new Hono<AppBindings>();
  app.get("/api/me", async (c) => {
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Unauthorized" }, 401);
    const own = await guard.workspace(c);
    const library = Boolean(own && allows(own.access, "edit"));
    const usage = own && library && deps.extensions?.limitsFor ? await createLimits(db, settings, deps.extensions, now).usage(own.workspaceId) : null;
    return c.json({
      email: principal.kind === "user" ? principal.email : null,
      library,
      ...(usage && {
        limits: {
          reports: usage.reports,
          maxReports: usage.maxReports,
          storageUsedBytes: usage.storageUsedBytes,
          storageBytes: usage.storageBytes,
          ...(usage.upgradeUrl && { upgradeUrl: usage.upgradeUrl }),
          ...(usage.manageUrl && { manageUrl: usage.manageUrl }),
        },
      }),
    });
  });
  app.delete("/api/me", async (c) => {
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Unauthorized" }, 401);
    if (principal.kind !== "user") return c.json({ error: "There is no account to delete: this server has no user accounts." }, 403);
    if ((settings.workspaces ?? "shared") !== "personal") return c.json({ error: SHARED_ACCOUNTS }, 403);
    if (deps.extensions?.beforeDeleteAccount) {
      const refused = await deps.extensions.beforeDeleteAccount({ userId: principal.userId, email: principal.email });
      if (refused) return c.json({ error: refused.error }, refused.status ?? 409);
    }
    if (googleConnect) {
      const credentials = createCredentials(db, googleConnect.cipher, now, (owner) => googleConnect.tokenCache?.invalidate(owner));
      await discardPending(credentials, googleConnect.api, principal.userId, log);
      await revokeStored(credentials, googleConnect.api, principal.userId, log);
      googleConnect.tokenCache?.invalidate(principal.userId);
    }
    await deleteAccount(db, principal.userId);
    return c.body(null, 204);
  });
  return app;
}
