/**
 * The only module that decrypts a stored refresh token, and the token never leaves it except lent to one callback. The
 * associated data (owner, Google subject) stops a ciphertext copied to another row from opening. Changing the key means
 * users reconnect. See docs/internals/06_google-credentials.md.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Db, GoogleCredentialStatus } from "../db/schema";
import { CONNECT_SCOPES, formatScopes, mergeScopes, parseScopes } from "./google";

export interface Cipher {
  encrypt(plaintext: string, aad: string): string;
  /** Throws unless sealed with the same key and `aad`. */
  decrypt(sealed: string, aad: string): string;
}

const VERSION = "v1";

/** AES-256-GCM with a random 96-bit nonce per message. Stored as `v1.<nonce>.<ciphertext><tag>`, base64url. */
export function createAesGcmCipher(key: Uint8Array): Cipher {
  if (key.length !== 32) throw new Error("The credentials key must be 32 bytes");
  const secret = Buffer.from(key);
  return {
    encrypt(plaintext, aad) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", secret, nonce);
      cipher.setAAD(Buffer.from(aad, "utf8"));
      const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
      return `${VERSION}.${nonce.toString("base64url")}.${body.toString("base64url")}`;
    },
    decrypt(sealed, aad) {
      const [version, nonceText, bodyText, extra] = sealed.split(".");
      if (version !== VERSION || !nonceText || !bodyText || extra !== undefined) throw new Error("Unreadable credential");
      const nonce = Buffer.from(nonceText, "base64url");
      const body = Buffer.from(bodyText, "base64url");
      if (nonce.length !== 12 || body.length < 16) throw new Error("Unreadable credential");
      const decipher = createDecipheriv("aes-256-gcm", secret, nonce);
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(body.subarray(body.length - 16));
      return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString("utf8");
    },
  };
}

/** Length-prefixed, so parts can't shift. */
export const credentialAad = (owner: string, googleSub: string): string => `querycast-google:${owner.length}:${owner}:${googleSub}`;

/** A pending token never opens as a stored credential, nor the other way round. */
const pendingAad = (owner: string, googleSub: string): string => `querycast-google-pending:${owner.length}:${owner}:${googleSub}`;

export const PENDING_TTL_SECONDS = 10 * 60;

export type PendingInfo = { googleSub: string; email: string; scopes: string[]; createdAt: string };

export function parseCredentialsKey(text: string): Uint8Array {
  const value = text.trim();
  const bytes = /^[0-9a-f]{64}$/i.test(value)
    ? Buffer.from(value, "hex")
    : /^[A-Za-z0-9+/_-]+={0,2}$/.test(value)
      ? Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64")
      : Buffer.alloc(0);
  if (bytes.length !== 32) {
    throw new Error("QUERYCAST_CREDENTIALS_KEY must be 32 bytes written as base64 or hex (for example: openssl rand -base64 32)");
  }
  return new Uint8Array(bytes);
}

const looksLikePath = (value: string) => /^(\/|\.{1,2}\/|[A-Za-z]:[\\/])/.test(value);

/** A key file inside the data dir is refused: backups copy the data dir, and the key must not travel with it. */
export function loadCredentialsKey(
  settings: { credentialsKey: string | null; dataDir: string },
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): Uint8Array | null {
  const value = settings.credentialsKey?.trim();
  if (!value) return null;
  try {
    return parseCredentialsKey(value);
  } catch (error) {
    if (!looksLikePath(value)) throw error;
  }
  const inside = relative(resolve(settings.dataDir), resolve(value));
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
    throw new Error("QUERYCAST_CREDENTIALS_KEY names a key file inside the data dir: keep it outside the data dir, so backups never hold it");
  }
  return parseCredentialsKey(read(value));
}

/** With `none` everyone shares one Google connection. */
export const SERVER_CREDENTIAL_OWNER = "server";

export type CredentialInfo = {
  googleSub: string;
  email: string;
  status: GoogleCredentialStatus;
  /** Bumped each time a new token is stored or granted scopes expand, so late failures and cached tokens stay scoped. */
  revision: number;
  scopes: string[];
  connectedAt: string;
  lastUsedAt: string | null;
};

export class CredentialUnavailable extends Error {
  constructor(
    readonly reason: "not_connected" | "broken" | "missing_scope",
    /** Absent when it was already broken. */
    readonly detail?: "invalid_grant" | "undecryptable",
    readonly revision?: number,
    readonly missingScope?: string,
  ) {
    super(
      reason === "not_connected"
        ? "No Google connection"
        : reason === "missing_scope"
          ? "Additional Google permission is required"
          : "The Google connection needs reconnecting",
    );
  }
}

export type Credentials = ReturnType<typeof createCredentials>;

export function createCredentials(
  db: Db,
  cipher: Cipher,
  now: () => Date = () => new Date(),
  onInvalidate?: (owner: string) => void,
) {
  const info = (row: {
    google_sub: string;
    google_email: string;
    status: GoogleCredentialStatus;
    revision: number;
    scopes: string;
    connected_at: string;
    last_used_at: string | null;
  }): CredentialInfo => ({
    googleSub: row.google_sub,
    email: row.google_email,
    status: row.status,
    revision: Number(row.revision),
    scopes: parseScopes(row.scopes),
    connectedAt: row.connected_at,
    lastUsedAt: row.last_used_at,
  });
  const columns = ["google_sub", "google_email", "status", "revision", "scopes", "connected_at", "last_used_at"] as const;

  return {
    async get(owner: string): Promise<CredentialInfo | null> {
      const row = await db.selectFrom("google_credentials").select(columns).where("user_id", "=", owner).executeTakeFirst();
      return row ? info(row) : null;
    },

    async store(owner: string, account: { googleSub: string; email: string; refreshToken: string; scopes?: readonly string[] }): Promise<CredentialInfo> {
      const at = now().toISOString();
      const ciphertext = cipher.encrypt(account.refreshToken, credentialAad(owner, account.googleSub));
      const scopes = formatScopes(account.scopes ?? CONNECT_SCOPES);
      const values = {
        google_sub: account.googleSub,
        google_email: account.email,
        ciphertext,
        status: "active" as const,
        scopes,
        connected_at: at,
        last_used_at: at,
      };
      await db
        .insertInto("google_credentials")
        .values({ user_id: owner, ...values, revision: 1 })
        .onConflict((oc) => oc.column("user_id").doUpdateSet({ ...values, revision: (eb) => eb("google_credentials.revision", "+", 1) }))
        .execute();
      onInvalidate?.(owner);
      const row = await db.selectFrom("google_credentials").select(columns).where("user_id", "=", owner).executeTakeFirstOrThrow();
      return info(row);
    },

    async touch(owner: string, googleSub: string, email?: string): Promise<void> {
      await db
        .updateTable("google_credentials")
        .set({ last_used_at: now().toISOString(), ...(email ? { google_email: email } : {}) })
        .where("user_id", "=", owner)
        .where("google_sub", "=", googleSub)
        .execute();
    },

    /**
     * For when Google omits a new `refresh_token` on reconnect or an incremental grant. Bumps `revision` when scopes
     * expand, so cached access tokens with the old scopes are not reused.
     */
    async upgradeSameAccount(
      owner: string,
      googleSub: string,
      update: { email?: string; scopes?: readonly string[] } = {},
    ): Promise<CredentialInfo | null> {
      const row = await db
        .selectFrom("google_credentials")
        .select([...columns, "ciphertext"])
        .where("user_id", "=", owner)
        .executeTakeFirst();
      if (!row || row.google_sub !== googleSub || row.status !== "active") return null;
      const revision = Number(row.revision);
      try {
        cipher.decrypt(row.ciphertext, credentialAad(owner, row.google_sub));
      } catch {
        await this.markBroken(owner, revision);
        return null;
      }
      const existingScopes = formatScopes(row.scopes);
      const nextScopes = update.scopes ? formatScopes(mergeScopes(row.scopes, update.scopes)) : existingScopes;
      const scopesChanged = nextScopes !== existingScopes;
      const updated = await db
        .updateTable("google_credentials")
        .set({
          last_used_at: now().toISOString(),
          ...(update.email ? { google_email: update.email } : {}),
          ...(scopesChanged ? { scopes: nextScopes, revision: (eb) => eb("google_credentials.revision", "+", 1) } : {}),
        })
        .where("user_id", "=", owner)
        .where("google_sub", "=", googleSub)
        .where("status", "=", "active")
        .where("revision", "=", revision)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1) return null;
      if (scopesChanged) onInvalidate?.(owner);
      return this.get(owner);
    },

    /** A token that no longer decrypts (the key changed) marks the credential `broken`, so the owner reconnects. */
    async withRefreshToken<T>(owner: string, use: (refreshToken: string, credential: CredentialInfo) => Promise<T>): Promise<T> {
      const row = await db
        .selectFrom("google_credentials")
        .select([...columns, "ciphertext"])
        .where("user_id", "=", owner)
        .executeTakeFirst();
      if (!row) throw new CredentialUnavailable("not_connected");
      const credential = info(row);
      if (credential.status !== "active") throw new CredentialUnavailable("broken", undefined, credential.revision);
      let refreshToken: string;
      try {
        refreshToken = cipher.decrypt(row.ciphertext, credentialAad(owner, row.google_sub));
      } catch {
        await this.markBroken(owner, credential.revision);
        throw new CredentialUnavailable("broken", "undecryptable", credential.revision);
      }
      const result = await use(refreshToken, credential);
      await db
        .updateTable("google_credentials")
        .set({ last_used_at: now().toISOString() })
        .where("user_id", "=", owner)
        .where("revision", "=", credential.revision)
        .execute();
      return result;
    },

    /** Only if still at `revision`: a late failure never breaks a credential stored since. */
    async markBroken(owner: string, revision: number): Promise<void> {
      await db.updateTable("google_credentials").set({ status: "broken" }).where("user_id", "=", owner).where("revision", "=", revision).execute();
      onInvalidate?.(owner);
    },

    /** Revoking at Google is the caller's job. */
    async remove(owner: string): Promise<void> {
      await db.deleteFrom("google_credentials").where("user_id", "=", owner).execute();
      onInvalidate?.(owner);
    },

    /**
     * Revoking an earlier pending token is the caller's job. The access token is kept so a confirmed replace can hand
     * the Picker a token without asking Google again.
     */
    async holdPending(
      owner: string,
      account: { googleSub: string; email: string; refreshToken: string; accessToken: string; expiresIn: number; scopes?: readonly string[] },
    ): Promise<void> {
      const at = now();
      const sealed = cipher.encrypt(
        JSON.stringify({
          refreshToken: account.refreshToken,
          accessToken: account.accessToken,
          accessExpiresAt: new Date(at.getTime() + account.expiresIn * 1000).toISOString(),
        }),
        pendingAad(owner, account.googleSub),
      );
      const values = {
        google_sub: account.googleSub,
        google_email: account.email,
        ciphertext: sealed,
        scopes: formatScopes(account.scopes ?? CONNECT_SCOPES),
        created_at: at.toISOString(),
      };
      await db
        .insertInto("google_pending_credentials")
        .values({ user_id: owner, ...values })
        .onConflict((oc) => oc.column("user_id").doUpdateSet(values))
        .execute();
    },

    async pending(owner: string): Promise<PendingInfo | null> {
      const row = await db
        .selectFrom("google_pending_credentials")
        .select(["google_sub", "google_email", "scopes", "created_at"])
        .where("user_id", "=", owner)
        .executeTakeFirst();
      if (!row || Date.parse(row.created_at) + PENDING_TTL_SECONDS * 1000 <= now().getTime()) return null;
      return { googleSub: row.google_sub, email: row.google_email, scopes: parseScopes(row.scopes), createdAt: row.created_at };
    },

    /** Expired or not, so a cancel can still revoke it. */
    async withPendingToken<T>(owner: string, use: (refreshToken: string) => Promise<T>): Promise<T | null> {
      const row = await db.selectFrom("google_pending_credentials").select(["google_sub", "ciphertext"]).where("user_id", "=", owner).executeTakeFirst();
      if (!row) return null;
      let refreshToken: string;
      try {
        refreshToken = (JSON.parse(cipher.decrypt(row.ciphertext, pendingAad(owner, row.google_sub))) as { refreshToken: string }).refreshToken;
      } catch {
        return null;
      }
      return use(refreshToken);
    },

    async dropPending(owner: string): Promise<void> {
      await db.deleteFrom("google_pending_credentials").where("user_id", "=", owner).execute();
    },

    /**
     * Run it in the transaction that also breaks the old credential's bindings. `null` when there is no unexpired
     * pending account, or a concurrent confirm took it first.
     */
    async promotePending(owner: string): Promise<{ credential: CredentialInfo; accessToken: string; expiresIn: number } | null> {
      const row = await db.selectFrom("google_pending_credentials").selectAll().where("user_id", "=", owner).executeTakeFirst();
      const at = now();
      if (!row || Date.parse(row.created_at) + PENDING_TTL_SECONDS * 1000 <= at.getTime()) return null;
      let tokens: { refreshToken: string; accessToken: string; accessExpiresAt: string };
      try {
        tokens = JSON.parse(cipher.decrypt(row.ciphertext, pendingAad(owner, row.google_sub)));
      } catch {
        return null;
      }
      const taken = await db
        .deleteFrom("google_pending_credentials")
        .where("user_id", "=", owner)
        .where("created_at", "=", row.created_at)
        .where("google_sub", "=", row.google_sub)
        .executeTakeFirst();
      if (Number(taken.numDeletedRows) !== 1) return null;
      const credential = await this.store(owner, {
        googleSub: row.google_sub,
        email: row.google_email,
        refreshToken: tokens.refreshToken,
        scopes: parseScopes(row.scopes),
      });
      const expiresIn = Math.max(0, Math.floor((Date.parse(tokens.accessExpiresAt) - at.getTime()) / 1000));
      return { credential, accessToken: tokens.accessToken, expiresIn };
    },
  };
}
