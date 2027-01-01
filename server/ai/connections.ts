/**
 * How an AI tool is let in: by signing in, which leaves a consent (Better Auth's tables), or with a token made here. Both
 * are looked up on every call, so revoking one stops the tool at once. `owner` is the person's id, or the shared `server`
 * one on a server without sign-in.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db/schema";
import { uuidv7 } from "../ids";

const TOKEN_PREFIX = "qc_";
export const MAX_TOKENS = 20;
export const TOKEN_DAYS = [30, 90, 365] as const;
const DAY_MS = 86_400_000;
/** Precise enough for "last used", without a write on every call. */
const USED_EVERY_MS = 60_000;

export type AiConnection = {
  id: string;
  kind: "sign-in" | "token";
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
};

/** Who is calling, and what the report's people see as having made the change. */
export type ToolIdentity = { owner: string; tool: string };

const hashOf = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
const usedLately = (lastUsedAt: string | null, now: Date) => lastUsedAt !== null && now.getTime() - Date.parse(lastUsedAt) < USED_EVERY_MS;
/** A tool names itself, so it is kept to one short line. */
const toolName = (name: string | null | undefined) => (name ?? "").replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 60) || "An AI tool";

export async function listConnections(db: Db, owner: string): Promise<AiConnection[]> {
  const consents = await db
    .selectFrom("oauth_consents")
    .leftJoin("oauth_clients", "oauth_clients.client_id", "oauth_consents.client_id")
    .select(["oauth_consents.id", "oauth_consents.created_at", "oauth_consents.last_used_at", "oauth_clients.name"])
    .where("oauth_consents.user_id", "=", owner)
    .execute();
  const tokens = await db.selectFrom("ai_tokens").select(["id", "name", "created_at", "last_used_at", "expires_at"]).where("owner", "=", owner).execute();
  return [
    ...consents.map((row): AiConnection => ({ id: row.id, kind: "sign-in", name: toolName(row.name), createdAt: new Date(row.created_at).toISOString(), lastUsedAt: row.last_used_at, expiresAt: null })),
    ...tokens.map((row): AiConnection => ({ id: row.id, kind: "token", name: row.name, createdAt: row.created_at, lastUsedAt: row.last_used_at, expiresAt: row.expires_at })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The token is shown once and only its hash is kept. `null` when the person has too many. */
export async function createToken(db: Db, owner: string, input: { name: string; days: number }, now: Date): Promise<{ connection: AiConnection; token: string } | null> {
  const held = await db.selectFrom("ai_tokens").select("id").where("owner", "=", owner).execute();
  if (held.length >= MAX_TOKENS) return null;
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = {
    id: uuidv7(),
    owner,
    name: toolName(input.name),
    token_hash: hashOf(token),
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + input.days * DAY_MS).toISOString(),
    last_used_at: null,
  };
  await db.insertInto("ai_tokens").values(row).execute();
  return { connection: { id: row.id, kind: "token", name: row.name, createdAt: row.created_at, lastUsedAt: null, expiresAt: row.expires_at }, token };
}

export async function revokeConnection(db: Db, owner: string, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom("ai_tokens").where("owner", "=", owner).where("id", "=", id).execute();
    const consent = await trx.selectFrom("oauth_consents").select("client_id").where("user_id", "=", owner).where("id", "=", id).executeTakeFirst();
    if (!consent) return;
    for (const table of ["oauth_access_tokens", "oauth_refresh_tokens", "oauth_consents"] as const) {
      await trx.deleteFrom(table).where("user_id", "=", owner).where("client_id", "=", consent.client_id).execute();
    }
  });
}

export const isAccessToken = (credential: string) => credential.startsWith(TOKEN_PREFIX);

export async function identityOfToken(db: Db, token: string, now: Date): Promise<ToolIdentity | null> {
  const row = await db.selectFrom("ai_tokens").select(["id", "owner", "name", "expires_at", "last_used_at"]).where("token_hash", "=", hashOf(token)).executeTakeFirst();
  if (!row || row.expires_at <= now.toISOString()) return null;
  if (!usedLately(row.last_used_at, now)) await db.updateTable("ai_tokens").set({ last_used_at: now.toISOString() }).where("id", "=", row.id).execute();
  return { owner: row.owner, tool: row.name };
}

/** For a tool that signed in: its own token proves who it is, and the consent that the person still lets it in. */
export async function identityOfConsent(db: Db, userId: string, clientId: string, now: Date): Promise<ToolIdentity | null> {
  const row = await db
    .selectFrom("oauth_consents")
    .leftJoin("oauth_clients", "oauth_clients.client_id", "oauth_consents.client_id")
    .select(["oauth_consents.id", "oauth_consents.last_used_at", "oauth_clients.name"])
    .where("oauth_consents.user_id", "=", userId)
    .where("oauth_consents.client_id", "=", clientId)
    .executeTakeFirst();
  if (!row) return null;
  if (!usedLately(row.last_used_at, now)) await db.updateTable("oauth_consents").set({ last_used_at: now.toISOString() }).where("id", "=", row.id).execute();
  return { owner: userId, tool: toolName(row.name) };
}
