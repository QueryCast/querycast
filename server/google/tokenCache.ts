/**
 * Keyed by `(owner, revision, scope)`, so a narrowed browser token never shares an entry with one carrying
 * `bigquery.readonly`. Invalidating an owner bumps a per-owner generation, so a refresh already in flight never
 * repopulates the cache.
 */

import type { Logger } from "../log";
import { CredentialUnavailable, type Credentials } from "./credentials";
import { formatScopes, GoogleError, hasScope, type AccessToken, type GoogleApi } from "./google";

export const ACCESS_TOKEN_EXPIRY_BUFFER_MS = 60_000;

export type MintResult = AccessToken & {
  /** `false` when the revision changed mid-flight. */
  cacheable?: boolean;
};

type CachedEntry = { accessToken: string; expiresAtMs: number };
type InFlightEntry = { promise: Promise<CachedEntry> };

export type AccessTokenCache = {
  /** Concurrent misses for the same key share one `mint`. Errors are never cached. */
  getOrMint(owner: string, revision: number, mint: () => Promise<MintResult>, scope?: string): Promise<AccessToken>;
  invalidate(owner: string): void;
  clear(): void;
};

export function createAccessTokenCache(now: () => Date = () => new Date()): AccessTokenCache {
  const keyOf = (owner: string, revision: number, scope: string) => `${owner}\0${revision}\0${scope}`;
  const cached = new Map<string, CachedEntry>();
  const inFlight = new Map<string, InFlightEntry>();
  const generation = new Map<string, number>();
  const genOf = (owner: string) => generation.get(owner) ?? 0;

  function invalidate(owner: string): void {
    generation.set(owner, genOf(owner) + 1);
    const prefix = `${owner}\0`;
    for (const key of cached.keys()) {
      if (key.startsWith(prefix)) cached.delete(key);
    }
    for (const key of inFlight.keys()) {
      if (key.startsWith(prefix)) inFlight.delete(key);
    }
  }

  function clear(): void {
    const owners = new Set<string>(generation.keys());
    for (const key of cached.keys()) owners.add(key.slice(0, key.indexOf("\0")));
    for (const key of inFlight.keys()) owners.add(key.slice(0, key.indexOf("\0")));
    for (const owner of owners) generation.set(owner, genOf(owner) + 1);
    cached.clear();
    inFlight.clear();
  }

  async function getOrMint(owner: string, revision: number, mint: () => Promise<MintResult>, scope?: string): Promise<AccessToken> {
    const normalizedScope = scope ? formatScopes(scope) : "";
    const key = keyOf(owner, revision, normalizedScope);
    const nowMs = now().getTime();
    const hit = cached.get(key);
    if (hit) {
      const remainingMs = hit.expiresAtMs - nowMs;
      if (remainingMs > ACCESS_TOKEN_EXPIRY_BUFFER_MS) {
        return { accessToken: hit.accessToken, expiresIn: Math.floor(remainingMs / 1000) };
      }
      cached.delete(key);
    }

    const pending = inFlight.get(key);
    if (pending) {
      const entry = await pending.promise;
      const remainingMs = Math.max(0, entry.expiresAtMs - now().getTime());
      return { accessToken: entry.accessToken, expiresIn: Math.floor(remainingMs / 1000) };
    }

    const startGen = genOf(owner);
    const promise = (async (): Promise<CachedEntry> => {
      const token = await mint();
      const mintedAtMs = now().getTime();
      const expiresAtMs = mintedAtMs + Math.max(0, token.expiresIn) * 1000;
      const entry: CachedEntry = { accessToken: token.accessToken, expiresAtMs };
      if (token.cacheable !== false && genOf(owner) === startGen && expiresAtMs - mintedAtMs > ACCESS_TOKEN_EXPIRY_BUFFER_MS) {
        const ownerPrefix = `${owner}\0`;
        const sameRevPrefix = `${owner}\0${revision}\0`;
        for (const existingKey of cached.keys()) {
          if (existingKey.startsWith(ownerPrefix) && !existingKey.startsWith(sameRevPrefix)) cached.delete(existingKey);
        }
        cached.set(key, entry);
      }
      return entry;
    })();

    inFlight.set(key, { promise });
    try {
      const entry = await promise;
      const remainingMs = Math.max(0, entry.expiresAtMs - now().getTime());
      return { accessToken: entry.accessToken, expiresIn: Math.floor(remainingMs / 1000) };
    } finally {
      if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
    }
  }

  return { getOrMint, invalidate, clear };
}

export type MintOptions = {
  requiredScope?: string;
  scope?: string;
};

export type TokenMinterDeps = {
  credentials: Credentials;
  api: GoogleApi;
  log: Logger;
  cache?: AccessTokenCache;
};

export type TokenMinter = {
  mintAccessToken(owner: string, requiredScopeOrOptions?: string | MintOptions): Promise<AccessToken>;
  mintAccessTokenWithRevision(owner: string, requiredScopeOrOptions?: string | MintOptions): Promise<{ token: AccessToken; revision: number }>;
  /**
   * On a 401 (e.g. the cached token was revoked at Google), invalidates and retries once with a fresh token, so a
   * revocation surfaces at once as `invalid_grant`.
   */
  withAccessToken<T>(
    owner: string,
    use: (token: AccessToken, revision: number) => Promise<T>,
    requiredScopeOrOptions?: string | MintOptions,
  ): Promise<T>;
  invalidate(owner: string): void;
};

function normalizeMintOptions(input?: string | MintOptions): MintOptions {
  if (!input) return {};
  return typeof input === "string" ? { requiredScope: input } : input;
}

/** Checks status and `requiredScope` before touching the cache. `invalid_grant` marks the credential broken. */
export function createTokenMinter(deps: TokenMinterDeps): TokenMinter {
  const { credentials, api, cache, log } = deps;
  const inFlightCreds = new Map<string, ReturnType<Credentials["get"]>>();
  const getCredential = (owner: string) => {
    const existing = inFlightCreds.get(owner);
    if (existing) return existing;
    const pending = credentials.get(owner).finally(() => {
      if (inFlightCreds.get(owner) === pending) inFlightCreds.delete(owner);
    });
    inFlightCreds.set(owner, pending);
    return pending;
  };

  async function mintAccessTokenWithRevision(
    owner: string,
    requiredScopeOrOptions?: string | MintOptions,
  ): Promise<{ token: AccessToken; revision: number }> {
    const { requiredScope, scope } = normalizeMintOptions(requiredScopeOrOptions);
    const credential = await getCredential(owner);
    if (!credential) throw new CredentialUnavailable("not_connected");
    if (credential.status !== "active") throw new CredentialUnavailable("broken", undefined, credential.revision);
    if (requiredScope && !hasScope(credential.scopes, requiredScope)) {
      throw new CredentialUnavailable("missing_scope", undefined, credential.revision, requiredScope);
    }

    let actualRevision = credential.revision;
    const mint = (): Promise<MintResult> =>
      credentials.withRefreshToken(owner, async (refreshToken, fresh) => {
        actualRevision = fresh.revision;
        if (requiredScope && !hasScope(fresh.scopes, requiredScope)) {
          throw new CredentialUnavailable("missing_scope", undefined, fresh.revision, requiredScope);
        }
        try {
          const minted = await api.refreshAccessToken(refreshToken, scope);
          // Skip caching under the stale revision key if a concurrent store bumped the credential's revision.
          return fresh.revision === credential.revision ? minted : { ...minted, cacheable: false };
        } catch (error) {
          if (error instanceof GoogleError && error.kind === "invalid_grant") {
            await credentials.markBroken(owner, fresh.revision);
            cache?.invalidate(owner);
            log.warn(`Google credential for ${owner} (revision ${fresh.revision}) refused by Google: marked broken`);
            throw new CredentialUnavailable("broken", "invalid_grant", fresh.revision);
          }
          throw error;
        }
      });

    const token = cache ? await cache.getOrMint(owner, credential.revision, mint, scope) : await mint();
    return { token: { accessToken: token.accessToken, expiresIn: token.expiresIn }, revision: actualRevision };
  }

  async function withAccessToken<T>(
    owner: string,
    use: (token: AccessToken, revision: number) => Promise<T>,
    requiredScopeOrOptions?: string | MintOptions,
  ): Promise<T> {
    const first = await mintAccessTokenWithRevision(owner, requiredScopeOrOptions);
    try {
      return await use(first.token, first.revision);
    } catch (error) {
      if (!(error instanceof GoogleError) || error.kind !== "unauthorized") throw error;
      // Never silently re-run the request under a different account or credential revision.
      const current = await credentials.get(owner);
      if (!current || current.revision !== first.revision) throw error;
      cache?.invalidate(owner);
      const fresh = await mintAccessTokenWithRevision(owner, requiredScopeOrOptions);
      if (fresh.revision !== first.revision) throw error;
      return use(fresh.token, fresh.revision);
    }
  }

  return {
    async mintAccessToken(owner: string, requiredScopeOrOptions?: string | MintOptions): Promise<AccessToken> {
      return (await mintAccessTokenWithRevision(owner, requiredScopeOrOptions)).token;
    },
    mintAccessTokenWithRevision,
    withAccessToken,
    invalidate(owner: string): void {
      cache?.invalidate(owner);
    },
  };
}
