/**
 * How a private layer adds to this server without changing it: the hosted service starts the server with these. Every
 * hook is optional, and leaving one out is what a self-hosted server does: no limits, no badge, no extra routes.
 */

import type { Hono } from "hono";
import type { AppBindings, AppDeps } from "./app";
import type { Db } from "./db/schema";
import type { Logger } from "./log";
import type { Settings } from "./settings";

/** `null` is no limit. `upgradeUrl` is where the workspace's owner can raise them; `manageUrl` opens plan management for any workspace. */
export type WorkspaceLimits = {
  maxReports: number | null;
  storageBytes: number | null;
  maxFileBytes: number | null;
  upgradeUrl?: string;
  manageUrl?: string;
};

export type AccountDeletionRefusal = { error: string; status?: 403 | 409 };

/** Extension table name and ordering key columns, parents before children, for backup and restore. */
export type ExtensionTableSpec = readonly [string, readonly string[]];

export type ExtensionMigrateMode = "latest" | "new-only" | "check" | false;

/** Which CLI command or lifecycle is initializing the extension, so local-only commands don't need live service secrets. */
export type ExtensionPurpose = "serve" | "migrate" | "backup" | "restore" | "user-remove" | "user-suspend";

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
  /** Called after an account is suspended. Any returned string is printed for the operator. */
  onSuspendAccount?(account: { userId: string; email: string }): Promise<string | void>;
  /** Extension tables included in `querycast backup` and `querycast restore`. */
  tables?: readonly ExtensionTableSpec[];
  /** Migration names applied during this initialization, reported by `querycast migrate`. */
  appliedMigrations?: readonly string[];
  /** Mounted after sign-in and before the app's own pages, so `c.get("principal")` is set. */
  routes?(app: Hono<AppBindings>, deps: AppDeps): void;
};

/** Given the opened database, so the layer can migrate or check its own tables before the server takes requests. */
export type ExtensionsFactory = (context: {
  db: Db;
  settings: Settings;
  log: Logger;
  migrate?: ExtensionMigrateMode;
  purpose?: ExtensionPurpose;
}) => Promise<ServerExtensions>;
