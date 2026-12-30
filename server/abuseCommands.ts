/** Operator actions against abuse. Nothing is deleted: each is undone with one command. */

import { sql } from "kysely";
import { openDatabase, selectDatabase } from "./db";
import type { Db } from "./db/schema";
import type { ServerExtensions } from "./extensions";
import { hashShareToken } from "./links/store";
import type { Settings } from "./settings";

export class AbuseCommandError extends Error {}

async function userIdFor(db: Db, email: string): Promise<{ id: string; address: string }> {
  const address = email.trim().toLowerCase();
  const user = await db.selectFrom("users").select("id").where("email", "=", address).executeTakeFirst();
  if (!user) throw new AbuseCommandError(`There is no account for ${email}.`);
  return { id: user.id, address };
}

export async function suspendAccount(
  db: Db,
  email: string,
  now: Date,
  onSuspendAccount?: ServerExtensions["onSuspendAccount"],
): Promise<string> {
  const { id, address } = await userIdFor(db, email);
  await db.transaction().execute(async (trx) => {
    await trx.insertInto("suspensions").values({ user_id: id, created_at: now.toISOString() }).onConflict((oc) => oc.column("user_id").doNothing()).execute();
    // Better Auth's table: raw SQL, since our schema doesn't type it.
    await sql`delete from auth_sessions where user_id = ${id}`.execute(trx);
  });
  const base = `Suspended ${address}: they are signed out and can't sign in, and their reports' links and grants stop working. Nothing is deleted; \`querycast user unsuspend ${address}\` undoes it.`;
  if (!onSuspendAccount) return base;
  try {
    const note = await onSuspendAccount({ userId: id, email: address });
    return note ? `${base}\n${note}` : base;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return `${base}\nWarning: extension suspension hook failed (${reason}). Check external extensions or services manually.`;
  }
}

export async function unsuspendAccount(db: Db, email: string): Promise<string> {
  const { id, address } = await userIdFor(db, email);
  const result = await db.deleteFrom("suspensions").where("user_id", "=", id).executeTakeFirst();
  return Number(result.numDeletedRows) > 0 ? `${address} can sign in again, and their links and grants work again.` : `${address} wasn't suspended.`;
}

/** A report id, a share link (`…/s/<token>`, or its embed page `…/e/<token>`) or a bare token. */
async function reportIdFor(db: Db, reference: string): Promise<{ id: string; name: string }> {
  const trimmed = reference.trim();
  const token = trimmed.match(/\/[se]\/([^/?#]+)/)?.[1] ?? trimmed;
  const link = await db.selectFrom("share_links").select("report_id").where("token_hash", "=", hashShareToken(token)).executeTakeFirst();
  const id = link?.report_id ?? trimmed;
  const report = await db.selectFrom("reports").select(["id", "name"]).where("id", "=", id).executeTakeFirst();
  if (!report) throw new AbuseCommandError(`No report matches ${reference}: give a report id or one of its share links.`);
  return report;
}

export async function takeDownReport(db: Db, reference: string, now: Date): Promise<string> {
  const report = await reportIdFor(db, reference);
  await db.updateTable("reports").set({ taken_down_at: now.toISOString() }).where("id", "=", report.id).execute();
  return `Took down "${report.name}" (${report.id}): its links and grants show it as removed. Its owner still sees it. \`querycast report restore ${report.id}\` undoes it.`;
}

export async function restoreReport(db: Db, reference: string): Promise<string> {
  const report = await reportIdFor(db, reference);
  await db.updateTable("reports").set({ taken_down_at: null }).where("id", "=", report.id).execute();
  return `Restored "${report.name}" (${report.id}): its links and grants work again.`;
}

export type ReportCommand = { action: "takedown" | "restore"; reference: string };

export function parseReportCommand(args: readonly string[]): { command: ReportCommand; rest: string[] } | { error: string } {
  const [action, reference, ...rest] = args;
  if ((action !== "takedown" && action !== "restore") || !reference || reference.startsWith("--")) {
    return { error: "Usage: querycast report takedown <report id or share link> | querycast report restore <report id or share link>" };
  }
  return { command: { action, reference }, rest };
}

export async function runReportCommand(settings: Settings, command: ReportCommand, now = new Date()): Promise<string> {
  const database = await openDatabase(selectDatabase(settings), { migrate: "new-only" });
  try {
    return command.action === "takedown" ? await takeDownReport(database.db, command.reference, now) : await restoreReport(database.db, command.reference);
  } finally {
    await database.close();
  }
}
