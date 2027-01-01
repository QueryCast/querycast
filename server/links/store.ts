/**
 * Lookups go by the token's SHA-256 (`token_hash`): the database compares hashes, never the secret, so a timing
 * difference reveals nothing about a valid token. The token itself is kept only so the owner can copy the link again.
 */

import { createHash, randomBytes } from "node:crypto";
import type { Principal } from "../access";
import { dropDetachedBindings } from "../bindings/store";
import { DEFAULT_WORKSPACE_ID, type Db, type ShareLinkRole, type ShareLinksTable } from "../db/schema";
import { uuidv7 } from "../ids";
import { removeLinkGrants } from "./grants";
import { holdWorkspace } from "../db/workspaceLock";

/** A request header, never a cookie. */
export const SHARE_TOKEN_HEADER = "x-querycast-share-token";
export const DEFAULT_MAX_SHARE_LINKS = 20;
/** Authentication reads the request's sign-in here, not the share token: the route checks the token. */
export const SHARE_JOIN_PATH = "/api/share/join";

export type ShareLinkSummary = {
  id: string;
  reportId: string;
  label: string;
  role: ShareLinkRole;
  expiresAt: string | null;
  createdAt: string;
  expired: boolean;
  embed: boolean;
};

/** `token` is `null` for a link made before tokens were kept. */
export type OwnedShareLink = ShareLinkSummary & { token: string | null };

export type ShareLinkRecord = ShareLinkSummary & {
  workspaceId: string;
};

export type TokenLookup =
  | { kind: "active"; link: ShareLinkRecord }
  | { kind: "expired" }
  | { kind: "inactive" }
  | { kind: "removed" };

export type CreateShareLinkResult =
  | { ok: true; link: ShareLinkSummary; token: string }
  | { ok: false; reason: "limit"; maxLinks: number }
  | { ok: false; reason: "gone" };

export type ShareLinkStoreOptions = {
  workspaceId?: string;
  now?: () => Date;
};

export function generateShareToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashShareToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function isExpired(expiresAt: string | null, nowMs: number): boolean {
  return expiresAt !== null && Date.parse(expiresAt) <= nowMs;
}

function summaryOf(row: ShareLinksTable, nowMs: number): ShareLinkSummary {
  return {
    id: row.id,
    reportId: row.report_id,
    label: row.label,
    role: row.role,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    expired: isExpired(row.expires_at, nowMs),
    embed: row.embed === 1,
  };
}

/** Never stores or logs the plaintext token. */
export async function lookupToken(db: Db, token: string, now: Date): Promise<TokenLookup> {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 256) return { kind: "inactive" };
  const row = await db
    .selectFrom("share_links")
    .leftJoin("reports", "reports.id", "share_links.report_id")
    .leftJoin("suspensions", "suspensions.user_id", "share_links.workspace_id")
    .select([
      "share_links.id",
      "share_links.workspace_id",
      "share_links.report_id",
      "share_links.label",
      "share_links.role",
      "share_links.token_hash",
      "share_links.token",
      "share_links.expires_at",
      "share_links.created_by",
      "share_links.created_at",
      "share_links.embed",
      "reports.taken_down_at",
      "suspensions.user_id as suspended_user",
    ])
    .where("share_links.token_hash", "=", hashShareToken(trimmed))
    .executeTakeFirst();
  if (!row) return { kind: "inactive" };
  const nowMs = now.getTime();
  if (isExpired(row.expires_at, nowMs)) return { kind: "expired" };
  if (row.taken_down_at || row.suspended_user) return { kind: "removed" };
  return { kind: "active", link: { ...summaryOf(row, nowMs), workspaceId: row.workspace_id } };
}

export type SharePrincipal = Extract<Principal, { kind: "share-link" }>;

export type ShareTokenResult = { kind: "active"; principal: SharePrincipal } | { kind: "expired" } | { kind: "inactive" } | { kind: "removed" };

export async function principalFromShareToken(db: Db, token: string, now: Date): Promise<ShareTokenResult> {
  const lookup = await lookupToken(db, token, now);
  if (lookup.kind !== "active") return lookup;
  const { id: linkId, workspaceId, reportId, role } = lookup.link;
  return { kind: "active", principal: { kind: "share-link", linkId, workspaceId, reportId, role } };
}

export function createShareLinkStore(db: Db, options: ShareLinkStoreOptions = {}) {
  const workspaceId = options.workspaceId ?? DEFAULT_WORKSPACE_ID;
  const now = options.now ?? (() => new Date());

  return {
    /** Only for the report's owner: these carry tokens. */
    async listForOwner(reportId: string): Promise<OwnedShareLink[]> {
      const nowMs = now().getTime();
      const rows = await db
        .selectFrom("share_links")
        .selectAll()
        .where("workspace_id", "=", workspaceId)
        .where("report_id", "=", reportId)
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .execute();
      return rows.map((row) => ({ ...summaryOf(row, nowMs), token: row.token }));
    },

    async create(
      reportId: string,
      input: { label: string; role: ShareLinkRole; expiresAt?: string | null; createdBy?: string | null },
      maxLinks: number = DEFAULT_MAX_SHARE_LINKS,
    ): Promise<CreateShareLinkResult> {
      return db.transaction().execute(async (trx): Promise<CreateShareLinkResult> => {
        // Taken before anything that depends on whether the report is shared, such as an AI tool's edit.
        if (!(await holdWorkspace(trx, workspaceId))) return { ok: false, reason: "gone" };
        const existing = await trx
          .selectFrom("share_links")
          .select("id")
          .where("workspace_id", "=", workspaceId)
          .where("report_id", "=", reportId)
            .execute();
        if (existing.length >= maxLinks) {
          return { ok: false, reason: "limit", maxLinks };
        }
        if (input.role === "edit") await dropDetachedBindings(trx, reportId);
        const token = generateShareToken();
        const nowDate = now();
        const row: ShareLinksTable = {
          id: uuidv7(),
          workspace_id: workspaceId,
          report_id: reportId,
          label: input.label,
          role: input.role,
          token_hash: hashShareToken(token),
          token,
          expires_at: input.expiresAt ?? null,
          created_by: input.createdBy ?? null,
          created_at: nowDate.toISOString(),
          embed: 0,
        };
        await trx.insertInto("share_links").values(row).execute();
        return { ok: true, link: summaryOf(row, nowDate.getTime()), token };
      });
    },

    /** Removes the grants made through the link too. */
    async reset(reportId: string, linkId: string): Promise<{ link: ShareLinkSummary; token: string } | null> {
      return db.transaction().execute(async (trx) => {
        if (!(await holdWorkspace(trx, workspaceId))) return null;
        const existing = await trx
          .selectFrom("share_links")
          .selectAll()
          .where("workspace_id", "=", workspaceId)
          .where("report_id", "=", reportId)
          .where("id", "=", linkId)
            .executeTakeFirst();
        if (!existing) return null;
        const token = generateShareToken();
        const updated = await trx
          .updateTable("share_links")
          .set({ token_hash: hashShareToken(token), token })
          .where("workspace_id", "=", workspaceId)
          .where("report_id", "=", reportId)
          .where("id", "=", linkId)
          .returningAll()
          .executeTakeFirst();
        if (!updated) return null;
        await removeLinkGrants(trx, linkId);
        return { link: summaryOf(updated, now().getTime()), token };
      });
    },

    /** Only a view link can be embedded: an edit link opens the editor, which no other site may frame. */
    async setEmbed(reportId: string, linkId: string, embed: boolean): Promise<"ok" | "edit-link" | "expired" | null> {
      const existing = await db
        .selectFrom("share_links")
        .select(["role", "expires_at"])
        .where("workspace_id", "=", workspaceId)
        .where("report_id", "=", reportId)
        .where("id", "=", linkId)
        .executeTakeFirst();
      if (!existing) return null;
      if (existing.role !== "view") return "edit-link";
      if (embed && isExpired(existing.expires_at, now().getTime())) return "expired";
      await db.updateTable("share_links").set({ embed: embed ? 1 : 0 }).where("id", "=", linkId).execute();
      return "ok";
    },

    /** Removes its grants and the grantees' bindings too. */
    async revoke(reportId: string, linkId: string): Promise<void> {
      await db.transaction().execute(async (trx) => {
        if (!(await holdWorkspace(trx, workspaceId))) return;
        const existing = await trx
          .selectFrom("share_links")
          .select("id")
          .where("workspace_id", "=", workspaceId)
          .where("report_id", "=", reportId)
          .where("id", "=", linkId)
          .executeTakeFirst();
        if (!existing) return;
        await removeLinkGrants(trx, linkId);
        await trx
          .deleteFrom("share_links")
          .where("workspace_id", "=", workspaceId)
          .where("report_id", "=", reportId)
          .where("id", "=", linkId)
          .execute();
      });
    },
  };
}
