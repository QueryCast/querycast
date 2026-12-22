/**
 * Accounts that sign in with a password are added from the command line, never by signing up: whoever runs the server
 * decides who has one. Each gets a link where its owner sets the password, through Better Auth's reset endpoint.
 */

import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { suspendAccount, unsuspendAccount } from "./abuseCommands";
import { admitsEmail, createAuth, signInMethods, type Auth } from "./auth";
import { openDatabase, selectDatabase } from "./db";
import type { Db } from "./db/schema";
import type { ExtensionsFactory, ServerExtensions } from "./extensions";
import type { Logger } from "./log";
import type { Settings } from "./settings";
import { deleteAccount } from "./users";

const ADD_LINK_DAYS = 7;
const RESET_LINK_HOURS = 24;
export const SET_PASSWORD_PATH = "/set-password";

/** One random secret per data dir, made on first use; concurrent first starts settle on the same file. */
export function authSecretFor(settings: Pick<Settings, "authSecret" | "dataDir">): string {
  if (settings.authSecret) return settings.authSecret;
  mkdirSync(settings.dataDir, { recursive: true });
  const path = join(settings.dataDir, "auth-secret");
  const temporary = join(settings.dataDir, `.auth-secret-${randomBytes(16).toString("hex")}`);
  writeFileSync(temporary, randomBytes(32), { mode: 0o600, flag: "wx" });
  try {
    try {
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    unlinkSync(temporary);
  }
  const secret = readFileSync(path);
  if (secret.length !== 32) throw new Error("Invalid authentication secret in data directory");
  return secret.toString("hex");
}

export class AccountError extends Error {}

async function passwordLink(auth: Auth, baseUrl: string, userId: string, hours: number): Promise<string> {
  const context = await auth.$context;
  const token = randomBytes(32).toString("base64url");
  await context.internalAdapter.createVerificationValue({
    identifier: `reset-password:${token}`,
    value: userId,
    expiresAt: new Date(Date.now() + hours * 60 * 60 * 1000),
  });
  // A fragment, so the token stays out of proxy and server logs.
  return `${baseUrl}${SET_PASSWORD_PATH}#${token}`;
}

export async function addPasswordAccount(auth: Auth, settings: Pick<Settings, "baseUrl" | "auth" | "allowedEmails" | "allowedDomains">, input: { email: string; name?: string }) {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new AccountError(`${input.email} is not an email address.`);
  const admits = admitsEmail(settings);
  if (admits && !admits(email)) throw new AccountError(`${email} isn't on this server's allow-list (QUERYCAST_ALLOWED_EMAILS, QUERYCAST_ALLOWED_DOMAINS), so it couldn't sign in.`);
  const context = await auth.$context;
  if (await context.internalAdapter.findUserByEmail(email)) throw new AccountError(`${email} already has an account. To send a new link, run \`querycast user reset-password ${email}\`.`);
  const user = await context.internalAdapter.createUser(
    { email, name: input.name?.trim() || email.slice(0, email.indexOf("@")), emailVerified: true },
    { method: "admin" },
  );
  return passwordLink(auth, settings.baseUrl!, user.id, ADD_LINK_DAYS * 24);
}

export async function resetPasswordLink(auth: Auth, settings: Pick<Settings, "baseUrl">, email: string) {
  const context = await auth.$context;
  const found = await context.internalAdapter.findUserByEmail(email.trim().toLowerCase());
  if (!found) throw new AccountError(`There is no account for ${email}.`);
  return passwordLink(auth, settings.baseUrl!, found.user.id, RESET_LINK_HOURS);
}

/**
 * Works for any account, however it signs in. Their stored Google token is deleted but not revoked at Google, which
 * `DELETE /api/me` does too; without the token it is useless.
 */
export async function removeAccount(
  db: Db,
  settings: Pick<Settings, "workspaces"> & Partial<Pick<Settings, "allowedEmails" | "allowedDomains" | "googleSignIn" | "microsoftClientId" | "oidcIssuer">>,
  email: string,
  beforeDeleteAccount?: ServerExtensions["beforeDeleteAccount"],
): Promise<string> {
  const address = email.trim().toLowerCase();
  const user = await db.selectFrom("users").select("id").where("email", "=", address).executeTakeFirst();
  if (!user) throw new AccountError(`There is no account for ${email}.`);
  if (beforeDeleteAccount) {
    const refused = await beforeDeleteAccount({ userId: user.id, email: address });
    if (refused) throw new AccountError(refused.error);
  }
  await deleteAccount(db, user.id);
  const removed =
    settings.workspaces === "personal"
      ? `Removed ${address}, with their workspace and its reports.`
      : `Removed ${address} and signed them out. Their reports stay in the shared workspace. Google Sheets they connected keep their last data but stop refreshing, and BigQuery or PostgreSQL sources they connected stop working, until someone reconnects them.`;
  const { google, microsoft, oidc } = signInMethods(settings);
  const canReturn = (google || microsoft || oidc) && admitsEmail({ ...settings, auth: "accounts" })?.(address);
  return canReturn
    ? `${removed}\nThe allow-list still lets them sign in again with a provider: turn them off there, or take them off QUERYCAST_ALLOWED_EMAILS / QUERYCAST_ALLOWED_DOMAINS.`
    : removed;
}

export type UserCommand =
  | { action: "add"; email: string; name?: string }
  | { action: "reset-password"; email: string }
  | { action: "remove" | "suspend" | "unsuspend"; email: string };

const EMAIL_ACTIONS: readonly string[] = ["add", "reset-password", "remove", "suspend", "unsuspend"];

/** Pulls the command's own words out of argv; whatever is left are settings. */
export function parseUserCommand(args: readonly string[]): { command: UserCommand; rest: string[] } | { error: string } {
  const [action, email, ...more] = args;
  const usage = "Usage: querycast user add <email> [--name <name>] | querycast user reset-password|remove|suspend|unsuspend <email>";
  if (!action || !EMAIL_ACTIONS.includes(action) || !email || email.startsWith("--")) return { error: usage };
  const rest: string[] = [];
  let name: string | undefined;
  for (let i = 0; i < more.length; i++) {
    const arg = more[i]!;
    if (action === "add" && (arg === "--name" || arg.startsWith("--name="))) {
      name = arg === "--name" ? more[++i] : arg.slice("--name=".length);
      if (!name) return { error: "--name needs a value." };
    } else rest.push(arg);
  }
  const command: UserCommand =
    action === "add" ? { action, email, ...(name && { name }) } : { action: action as "reset-password" | "remove" | "suspend" | "unsuspend", email };
  return { command, rest };
}

export async function runUserCommand(
  settings: Settings,
  command: UserCommand,
  options: { extensions?: ExtensionsFactory; log?: Logger } = {},
): Promise<string> {
  if (settings.auth !== "accounts") throw new AccountError("Accounts need --auth accounts: set QUERYCAST_AUTH=accounts.");
  if ((command.action === "add" || command.action === "reset-password") && !settings.passwordSignIn) {
    throw new AccountError("Password sign-in is off on this server (QUERYCAST_PASSWORD_SIGN_IN=false).");
  }
  const database = await openDatabase(selectDatabase(settings), { migrate: "new-only" });
  try {
    if (command.action === "remove") {
      const ext = options.extensions && options.log ? await options.extensions({ db: database.db, settings, log: options.log, migrate: "new-only", purpose: "user-remove" }) : undefined;
      return await removeAccount(database.db, settings, command.email, ext?.beforeDeleteAccount);
    }
    if (command.action === "suspend") {
      // Commit local containment first so extension init can never delay or block suspending an abusive account.
      const message = await suspendAccount(database.db, command.email, new Date());
      if (!options.extensions || !options.log) return message;
      try {
        const ext = await options.extensions({ db: database.db, settings, log: options.log, migrate: "check", purpose: "user-suspend" });
        if (!ext.onSuspendAccount) return message;
        const address = command.email.trim().toLowerCase();
        const user = await database.db.selectFrom("users").select("id").where("email", "=", address).executeTakeFirst();
        if (!user) return message;
        const note = await ext.onSuspendAccount({ userId: user.id, email: address });
        return note ? `${message}\n${note}` : message;
      } catch (err) {
        return `${message}\nWarning: extension suspension hook failed (${err instanceof Error ? err.message : String(err)}). Check external extensions or services manually.`;
      }
    }
    if (command.action === "unsuspend") return await unsuspendAccount(database.db, command.email);
    const auth = createAuth(database.db, settings, authSecretFor(settings));
    if (command.action === "add") {
      const link = await addPasswordAccount(auth, settings, command);
      return `Added ${command.email.trim().toLowerCase()}. Send them this link to set their password (it works once, for ${ADD_LINK_DAYS} days):\n${link}`;
    }
    const link = await resetPasswordLink(auth, settings, command.email);
    return `Send this link to set a new password (it works once, for ${RESET_LINK_HOURS} hours; their sessions end when they use it):\n${link}`;
  } finally {
    await database.close();
  }
}
