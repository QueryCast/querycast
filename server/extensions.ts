/**
 * How a private layer adds to this server without changing it: the hosted service starts the server with these. Every
 * hook is optional, and leaving one out is what a self-hosted server does: no limits, no badge, no extra routes.
 */

import type { Hono } from "hono";
import type { AppBindings, AppDeps } from "./app";
import type { Db } from "./db/schema";
import type { Logger } from "./log";
import type { Settings } from "./settings";

/** `null` is no limit. `upgradeUrl` is where the workspace's owner can raise them. */
export type WorkspaceLimits = { maxReports: number | null; storageBytes: number | null; maxFileBytes: number | null; upgradeUrl?: string };

export type AccountDeletionRefusal = { error: string; status?: 403 | 409 };

export type ServerExtensions = {
  limitsFor?(workspaceId: string): Promise<WorkspaceLimits>;
  /** A small "Made with QueryCast" link on the workspace's view links. */
  showBadge?(workspaceId: string): Promise<boolean>;
  /**
   * Called before an account is deleted, before any credentials are revoked or rows removed.
   * Return `{ error }` to refuse deletion with a message shown to the caller; return `null` or `void` to proceed.
   * It can run more than once for one account, and deletion can still fail after it agrees. Throwing refuses too.
   */
  beforeDeleteAccount?(account: { userId: string; email: string }): Promise<AccountDeletionRefusal | null | void>;
  /** Mounted after sign-in and before the app's own pages, so `c.get("principal")` is set. */
  routes?(app: Hono<AppBindings>, deps: AppDeps): void;
};

/** Given the opened database, so the layer can migrate its own tables before the server takes requests. */
export type ExtensionsFactory = (context: { db: Db; settings: Settings; log: Logger }) => Promise<ServerExtensions>;
