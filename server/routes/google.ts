/**
 * Mutating routes need the app's own `Origin` and an `X-Requested-With` header, so another site can't post a code of
 * its own. Every route answers 404 when the feature is off. `flow` decides the redirect URI the code exchange must
 * repeat: `popup` uses `postmessage`, `redirect` uses `/google/callback`. See docs/internals/06_google-credentials.md.
 */

import { Hono, type Context } from "hono";
import type { Principal } from "../access";
import type { AppBindings, AppDeps } from "../app";
import {
  breakBindingsForReplacedAccount,
  brokenSourcesOf,
  clearCredentialBreaks,
  countBindingsForCredential,
  deleteBindingsForCredential,
} from "../bindings/store";
import { CredentialUnavailable, SERVER_CREDENTIAL_OWNER, createCredentials, type Cipher, type Credentials } from "../google/credentials";
import {
  BIGQUERY_READONLY_SCOPE,
  DRIVE_FILE_SCOPE,
  GOOGLE_ISSUERS,
  GoogleError,
  hasScope,
  parseScopes,
  readIdToken,
  type GoogleApi,
  type GoogleConnectPurpose,
} from "../google/google";
import type { BigQueryApi } from "../bigquery/client";
import type { BigQueryRateLimiter } from "../bigquery/rateLimit";
import { createTokenMinter, type AccessTokenCache } from "../google/tokenCache";
import { readSheetTarget } from "../google/sheetTarget";
import { isCredentialReason, reasonMessage, reasonStatus, type RefreshReason } from "../../src/data/refreshRules";
import type { Logger } from "../log";
import { sheetValuesToTable } from "../../src/data/sheetValues";

export type GoogleConnectDeps = {
  api: GoogleApi;
  cipher: Cipher;
  tokenCache?: AccessTokenCache;
  bigqueryApi?: BigQueryApi;
  bigqueryRateLimiter?: BigQueryRateLimiter;
};

export const GOOGLE_CALLBACK_PATH = "/google/callback";
const NOT_SET_UP = { error: "Google connection is not set up on this server" } as const;
export const CROSS_SITE = { error: "This request must come from QueryCast itself" } as const;
const NO_PENDING = { error: "That Google sign-in has expired. Connect again to replace the account.", code: "no_pending" } as const;

/** The user's own with `accounts`, the shared `server` one with `none`; a share link has none. */
export function credentialOwner(principal: Principal | undefined): string | null {
  switch (principal?.kind) {
    case "implicit":
      return SERVER_CREDENTIAL_OWNER;
    case "user":
      return principal.userId;
    default:
      return null;
  }
}

export function googleConnectEnabled(deps: Pick<AppDeps, "googleConnect" | "settings">): boolean {
  return Boolean(deps.googleConnect && deps.settings.googleClientId);
}

function publicOrigin(c: Context<AppBindings>, baseUrl: string | null | undefined): string {
  return baseUrl ? new URL(baseUrl).origin : new URL(c.req.url).origin;
}

export function crossSite(c: Context<AppBindings>, baseUrl: string | null | undefined): boolean {
  const origin = c.req.header("origin");
  if (!c.req.header("x-requested-with")) return true;
  if (!origin) return true;
  const allowed = new Set([new URL(c.req.url).origin, ...(baseUrl ? [new URL(baseUrl).origin] : [])]);
  return !allowed.has(origin);
}

export function googleRoutes(deps: AppDeps): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  const { settings, log, googleConnect } = deps;
  if (!googleConnect || !googleConnectEnabled(deps)) {
    app.all("/api/google/*", (c) => c.json(NOT_SET_UP, 404));
    return app;
  }
  const { api, cipher, tokenCache } = googleConnect;
  const invalidate = (owner: string) => tokenCache?.invalidate(owner);
  const credentials = createCredentials(deps.db, cipher, deps.now, invalidate);
  const minter = createTokenMinter({ credentials, api, cache: tokenCache, log });
  const clientId = settings.googleClientId!;
  const shared = settings.auth === "none";

  app.use("/api/google/*", async (c, next) => {
    if (!c.get("principal")) return c.json({ error: "Unauthorized" }, 401);
    if (!credentialOwner(c.get("principal"))) return c.json({ error: "You don't have permission to do that" }, 403);
    if (c.req.method !== "GET" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
    return next();
  });

  app.get("/api/google/connection", async (c) => {
    const owner = credentialOwner(c.get("principal"))!;
    const credential = await credentials.get(owner);
    if (!credential) return c.json({ connected: false, shared });
    const brokenSources = await brokenSourcesOf(deps.db, owner);
    return c.json({
      connected: true,
      shared,
      email: credential.email,
      status: credential.status,
      connectedAt: credential.connectedAt,
      scopes: credential.scopes,
      brokenSources,
    });
  });

  app.delete("/api/google/connection", async (c) => {
    const owner = credentialOwner(c.get("principal"))!;
    // Delete the credential and its bindings even if the revoke at Google fails.
    await discardPending(credentials, api, owner, log);
    await revokeStored(credentials, api, owner, log);
    const removed = await deps.db.transaction().execute(async (trx) => {
      const count = await deleteBindingsForCredential(trx, owner);
      await trx.deleteFrom("google_credentials").where("user_id", "=", owner).execute();
      return count;
    });
    invalidate(owner);
    log.info(`Google disconnected for ${owner} (${removed} ${removed === 1 ? "binding" : "bindings"} removed)`);
    return c.body(null, 204);
  });

  app.post("/api/google/connect", async (c) => {
    const owner = credentialOwner(c.get("principal"))!;
    const body = await c.req.json<{ code?: unknown; flow?: unknown; purpose?: unknown }>().catch(() => null);
    const code = body?.code;
    const flow = body?.flow;
    const rawPurpose = body?.purpose;
    if (
      typeof code !== "string" ||
      !code ||
      code.length > 2048 ||
      (flow !== "popup" && flow !== "redirect") ||
      (rawPurpose !== undefined && rawPurpose !== "sheets" && rawPurpose !== "bigquery")
    ) {
      return c.json({ error: "Send the Google sign-in code and the flow that produced it" }, 400);
    }
    const purpose: GoogleConnectPurpose = rawPurpose ?? "sheets";
    const requiredScope = purpose === "bigquery" ? BIGQUERY_READONLY_SCOPE : DRIVE_FILE_SCOPE;
    const redirectUri = flow === "popup" ? "postmessage" : `${publicOrigin(c, settings.baseUrl)}${GOOGLE_CALLBACK_PATH}`;

    let tokens;
    try {
      tokens = await api.exchangeCode(code, redirectUri);
    } catch (error) {
      return googleFailure(c, error, log, "connect", { invalid_grant: [400, "Google didn't accept that sign-in. Try connecting again."] });
    }

    const claims = tokens.idToken ? readIdToken(tokens.idToken) : null;
    const now = (deps.now?.() ?? new Date()).getTime() / 1000;
    const audiences = claims ? (Array.isArray(claims.aud) ? claims.aud : [claims.aud]) : [];
    if (!claims || !GOOGLE_ISSUERS.includes(claims.iss) || !audiences.includes(clientId) || claims.exp <= now) {
      if (tokens.refreshToken) await revokeQuietly(api, tokens.refreshToken, log);
      log.warn(`Google connect refused for ${owner}: ID token not issued to this server`);
      return c.json({ error: "That Google sign-in was not issued to this server. Try connecting again." }, 403);
    }
    const existing = await credentials.get(owner);
    const isActiveSameAccount = Boolean(existing?.status === "active" && existing.googleSub === claims.sub);
    const grantedScopes = parseScopes(tokens.scope);
    if (!hasScope(grantedScopes, requiredScope)) {
      // Revoking would also revoke an existing active connection for the same account.
      if (tokens.refreshToken && !isActiveSameAccount) await revokeQuietly(api, tokens.refreshToken, log);
      log.warn(`Google connect refused for ${owner}: ${requiredScope} not granted`);
      const errorMessage =
        purpose === "bigquery"
          ? "Google didn't grant read-only access to BigQuery. Connect again and allow BigQuery access."
          : "Google didn't grant access to the sheets you pick. Connect again and allow access to them.";
      return c.json({ error: errorMessage, code: "missing_scope", scope: requiredScope }, 400);
    }

    // BigQuery connect requests `email`, not `drive.file`, so Drive `about.get` is only a fallback.
    const idTokenEmail = claims.email?.trim() || "";
    const email =
      idTokenEmail ||
      (hasScope(grantedScopes, DRIVE_FILE_SCOPE) ? await api.accountEmail(tokens.accessToken).catch(() => "") : "");

    // Never hand the browser an access token carrying bigquery.readonly: include_granted_scopes can add it to a Sheets
    // connect's token, so that one is narrowed to drive.file.
    const browserTokenFor = async (storedScopes: readonly string[]) => {
      if (purpose === "bigquery") return {};
      if (hasScope(grantedScopes, BIGQUERY_READONLY_SCOPE) || hasScope(storedScopes, BIGQUERY_READONLY_SCOPE)) {
        const narrowed = await minter.mintAccessToken(owner, { requiredScope: DRIVE_FILE_SCOPE, scope: DRIVE_FILE_SCOPE });
        return { accessToken: narrowed.accessToken, expiresIn: narrowed.expiresIn };
      }
      return { accessToken: tokens.accessToken, expiresIn: tokens.expiresIn };
    };

    if (!tokens.refreshToken) {
      // Google often omits `refresh_token` when the same account reconnects or grants a scope incrementally.
      const upgraded = await credentials.upgradeSameAccount(owner, claims.sub, {
        email: email || undefined,
        scopes: grantedScopes,
      });
      if (upgraded) {
        await clearCredentialBreaks(deps.db, owner, deps.now?.() ?? new Date());
        log.info(`Google reconnected for ${owner} (revision ${upgraded.revision}, kept)`);
        const browserToken = await browserTokenFor(upgraded.scopes);
        return c.json({ ...browserToken, email: upgraded.email, scopes: upgraded.scopes });
      }
      log.warn(`Google connect for ${owner}: no refresh token returned`);
      return c.json(
        {
          error:
            "Google didn't give QueryCast offline access. Remove QueryCast from your Google account's third-party access (myaccount.google.com/permissions), then connect again.",
          code: "no_offline_access",
        },
        409,
      );
    }

    if (existing && existing.googleSub !== claims.sub) {
      // A different account: nothing changes until the owner confirms the replacement, which breaks their sources.
      // Never park a bigquery.readonly access token for the browser.
      const keepAccessToken = purpose !== "bigquery" && !hasScope(grantedScopes, BIGQUERY_READONLY_SCOPE);
      await discardPending(credentials, api, owner, log);
      await credentials.holdPending(owner, {
        googleSub: claims.sub,
        email,
        refreshToken: tokens.refreshToken,
        accessToken: keepAccessToken ? tokens.accessToken : "",
        expiresIn: keepAccessToken ? tokens.expiresIn : 0,
        scopes: grantedScopes,
      });
      const breaks = await countBindingsForCredential(deps.db, owner);
      log.info(`Google connect for ${owner}: a different account is waiting to replace the connected one (${breaks} ${breaks === 1 ? "source" : "sources"} on it)`);
      return c.json(
        {
          error: `That is a different Google account. Replacing ${existing.email || "the connected account"} breaks ${breaks} ${breaks === 1 ? "data source" : "data sources"}.`,
          code: "replace_account",
          breaks,
          email,
          previousEmail: existing.email,
        },
        409,
      );
    }
    // Record the granted scopes verbatim, so the database never claims a scope the new refresh token cannot mint.
    const resolvedEmail = email || (existing?.googleSub === claims.sub ? existing.email : "");
    const stored = await credentials.store(owner, {
      googleSub: claims.sub,
      email: resolvedEmail,
      refreshToken: tokens.refreshToken,
      scopes: grantedScopes,
    });
    const cleared = await clearCredentialBreaks(deps.db, owner, deps.now?.() ?? new Date());
    if (cleared > 0) log.info(`Google reconnect for ${owner}: ${cleared} broken ${cleared === 1 ? "source" : "sources"} cleared`);
    log.info(`Google connected for ${owner} (revision ${stored.revision}${existing ? ", replaced" : ""})`);
    const browserToken = await browserTokenFor(stored.scopes);
    return c.json({ ...browserToken, email: stored.email, scopes: stored.scopes });
  });

  app.post("/api/google/connect/replace", async (c) => {
    const owner = credentialOwner(c.get("principal"))!;
    const waiting = await credentials.pending(owner);
    if (!waiting) return c.json(NO_PENDING, 409);
    const old = await credentials.get(owner);
    const replacing = Boolean(old && old.googleSub !== waiting.googleSub);
    if (replacing) await revokeStored(credentials, api, owner, log);
    const at = deps.now?.() ?? new Date();
    const replaced = await deps.db.transaction().execute(async (trx) => {
      const promoted = await createCredentials(trx, cipher, deps.now).promotePending(owner);
      if (!promoted) return null;
      const broke = replacing ? await breakBindingsForReplacedAccount(trx, owner, at) : 0;
      return { ...promoted, broke };
    });
    if (!replaced) return c.json(NO_PENDING, 409);
    invalidate(owner);
    log.info(
      `Google account replaced for ${owner} (revision ${replaced.credential.revision}; ${replaced.broke} ${replaced.broke === 1 ? "source" : "sources"} broken)`,
    );
    const scopes = replaced.credential.scopes;
    let browserToken: { accessToken?: string; expiresIn?: number } = {};
    if (hasScope(scopes, DRIVE_FILE_SCOPE)) {
      if (!hasScope(scopes, BIGQUERY_READONLY_SCOPE) && replaced.accessToken) {
        browserToken = { accessToken: replaced.accessToken, expiresIn: replaced.expiresIn };
      } else {
        const narrowed = await minter.mintAccessToken(owner, { requiredScope: DRIVE_FILE_SCOPE, scope: DRIVE_FILE_SCOPE });
        browserToken = { accessToken: narrowed.accessToken, expiresIn: narrowed.expiresIn };
      }
    }
    return c.json({
      ...browserToken,
      email: replaced.credential.email,
      scopes,
      broke: replaced.broke,
    });
  });

  app.delete("/api/google/connect/pending", async (c) => {
    const owner = credentialOwner(c.get("principal"))!;
    await discardPending(credentials, api, owner, log);
    return c.body(null, 204);
  });

  app.post("/api/google/picker-token", async (c) => {
    const owner = credentialOwner(c.get("principal"))!;
    try {
      // Picker tokens reach the browser, so they must never carry bigquery.readonly.
      const token = await minter.mintAccessToken(owner, { requiredScope: DRIVE_FILE_SCOPE, scope: DRIVE_FILE_SCOPE });
      return c.json(token);
    } catch (error) {
      return credentialFailure(c, error, log, "picker-token");
    }
  });

  app.post("/api/google/fetch", async (c) => {
    const owner = credentialOwner(c.get("principal"))!;
    const target = readSheetTarget(await c.req.json().catch(() => null), "grid");
    if (typeof target === "string") return c.json(BAD_FETCH, 400);
    c.header("cache-control", "no-store");
    try {
      const values = await minter.withAccessToken(
        owner,
        ({ accessToken }) => api.fetchValues(accessToken, target.fileId, target.range),
        { requiredScope: DRIVE_FILE_SCOPE, scope: DRIVE_FILE_SCOPE },
      );
      const table = sheetValuesToTable(values);
      log.info(`Google fetch for ${owner}: ${table.rows.length} rows`);
      return c.json(table);
    } catch (error) {
      return credentialFailure(c, error, log, "fetch");
    }
  });

  return app;
}

const BAD_FETCH = {
  error: "Send a file id, sheet id and, optionally, a grid range of zero-based, end-exclusive row and column indices",
} as const;

export type MintAccessTokenOptions = { cache?: AccessTokenCache; requiredScope?: string; scope?: string };

/** Kept in memory only. `invalid_grant` marks the credential broken (revision-guarded). */
export async function mintAccessToken(
  credentials: Credentials,
  api: GoogleApi,
  owner: string,
  log: Logger,
  options: MintAccessTokenOptions = {},
) {
  return createTokenMinter({ credentials, api, cache: options.cache, log }).mintAccessToken(owner, {
    requiredScope: options.requiredScope,
    scope: options.scope,
  });
}

/** A refresh publishes only while the minting revision is still the stored one. */
export async function mintAccessTokenWithRevision(
  credentials: Credentials,
  api: GoogleApi,
  owner: string,
  log: Logger,
  options: MintAccessTokenOptions = {},
) {
  return createTokenMinter({ credentials, api, cache: options.cache, log }).mintAccessTokenWithRevision(owner, {
    requiredScope: options.requiredScope,
    scope: options.scope,
  });
}

export function credentialFailure(c: Context<AppBindings>, error: unknown, log: Logger, what: string) {
  if (error instanceof CredentialUnavailable) {
    if (error.reason === "missing_scope") {
      const message =
        error.missingScope === BIGQUERY_READONLY_SCOPE
          ? "BigQuery access hasn't been granted yet. Connect BigQuery to allow read-only access."
          : error.missingScope === DRIVE_FILE_SCOPE
            ? "Google Sheets access hasn't been granted yet. Connect Google Sheets first."
            : "Additional Google permission is required. Connect Google again.";
      return c.json({ error: message, code: "missing_scope", scope: error.missingScope }, 403);
    }
    const reason = error.reason === "not_connected" ? "not_connected" : (error.detail ?? "credential_broken");
    return c.json({ error: reasonMessage(reason), code: reason === "not_connected" ? "not_connected" : "reconnect", reason }, 409);
  }
  return googleFailure(c, error, log, what);
}

function googleFailure(
  c: Context<AppBindings>,
  error: unknown,
  log: Logger,
  what: string,
  overrides: Partial<Record<string, [400 | 403 | 404 | 409, string]>> = {},
) {
  if (!(error instanceof GoogleError)) throw error;
  log.warn(`Google ${what} failed: ${error.kind}`);
  const override = overrides[error.kind];
  if (override) return c.json({ error: override[1] }, override[0]);
  const reason: RefreshReason = error.kind === "unauthorized" ? "no_access" : error.kind;
  if (reason === "rate_limited" && error.retryAfterSeconds) c.header("retry-after", String(error.retryAfterSeconds));
  const code = isCredentialReason(reason) ? "reconnect" : reason;
  return c.json({ error: reasonMessage(reason), code, reason }, reasonStatus(reason));
}

async function revokeQuietly(api: GoogleApi, token: string, log: Logger, owner?: string): Promise<void> {
  try {
    await api.revoke(token);
  } catch (error) {
    const who = owner ? ` for ${owner}` : "";
    log.warn(`Google revoke failed${who}: ${error instanceof GoogleError ? error.kind : "error"}`);
  }
}

export async function discardPending(credentials: Credentials, api: GoogleApi, owner: string, log: Logger): Promise<void> {
  await credentials.withPendingToken(owner, (token) => revokeQuietly(api, token, log, owner));
  await credentials.dropPending(owner);
}

/** Best effort: the caller proceeds either way. */
export async function revokeStored(credentials: Credentials, api: GoogleApi, owner: string, log: Logger): Promise<void> {
  try {
    await credentials.withRefreshToken(owner, (token) => revokeQuietly(api, token, log, owner));
  } catch {
    // Not connected, undecryptable, or already broken: nothing usable to revoke.
  }
}
