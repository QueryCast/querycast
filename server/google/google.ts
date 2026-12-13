/**
 * Only fixed Google hosts are called. Tokens are never logged, and Google's error bodies are reduced to a `GoogleError`
 * kind, so nothing Google says reaches a viewer.
 */

export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const BIGQUERY_READONLY_SCOPE = "https://www.googleapis.com/auth/bigquery.readonly";
export const CONNECT_SCOPES = ["openid", DRIVE_FILE_SCOPE] as const;
/** `email`: BigQuery connect has no `drive.file` to read the account's email with. */
export const BIGQUERY_CONNECT_SCOPES = ["openid", "email", BIGQUERY_READONLY_SCOPE] as const;
export type GoogleConnectPurpose = "sheets" | "bigquery";

export function parseScopes(raw: string | readonly string[] | null | undefined): string[] {
  if (!raw) return [];
  const items = typeof raw === "string" ? raw.split(/\s+/) : raw.flatMap((entry) => entry.split(/\s+/));
  return [...new Set(items.map((s) => s.trim()).filter(Boolean))].sort();
}

export function formatScopes(scopes: string | readonly string[] | null | undefined): string {
  return parseScopes(scopes).join(" ");
}

export function mergeScopes(...groups: (string | readonly string[] | null | undefined)[]): string[] {
  const merged = new Set<string>();
  for (const group of groups) {
    for (const scope of parseScopes(group)) merged.add(scope);
  }
  return [...merged].sort();
}

export function hasScope(scopes: string | readonly string[] | null | undefined, required: string): boolean {
  return parseScopes(scopes).includes(required);
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const ABOUT_URL = "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)";
const SHEETS_URL = "https://sheets.googleapis.com/v4/spreadsheets";
const TIMEOUT_MS = 20_000;

export type GoogleTokens = {
  accessToken: string;
  expiresIn: number;
  /** Only on first authorisation or a forced consent. */
  refreshToken?: string;
  idToken?: string;
  scope: string;
};

export type { AccessToken } from "../../src/data/sheetsApi";
import type { AccessToken } from "../../src/data/sheetsApi";

/** By sheet id, never title, so renaming the tab doesn't break it. Zero-based, end-exclusive; missing = to the edge. */
export type GridRange = {
  sheetId: number;
  startRowIndex?: number;
  endRowIndex?: number;
  startColumnIndex?: number;
  endColumnIndex?: number;
};

/**
 * `invalid_grant`: the refresh token is dead, reconnect. `unauthorized`: a 401 on the access token, which may have
 * expired early or been revoked. `rate_limited` and `unavailable` are temporary.
 */
export type GoogleErrorKind =
  | "invalid_grant"
  | "unauthorized"
  | "rate_limited"
  | "unavailable"
  | "no_access"
  | "not_found"
  | "too_large"
  | "rejected";

export class GoogleError extends Error {
  constructor(
    readonly kind: GoogleErrorKind,
    readonly retryAfterSeconds?: number,
  ) {
    super(`Google: ${kind}`);
    this.name = "GoogleError";
  }
}

export interface GoogleApi {
  /** `redirectUri` must repeat the flow's (`postmessage` for the popup). */
  exchangeCode(code: string, redirectUri: string): Promise<GoogleTokens>;
  /** `scope` may narrow the token to a subset of the granted scopes. */
  refreshAccessToken(refreshToken: string, scope?: string): Promise<AccessToken>;
  revoke(token: string): Promise<void>;
  /** Drive `about.get`, which `drive.file` allows. */
  accountEmail(accessToken: string): Promise<string>;
  /** Rows are ragged, as Google returns them. Over `maxBytes`, refused before any of it is parsed. */
  fetchValues(accessToken: string, fileId: string, range: GridRange, options?: FetchValuesOptions): Promise<string[][]>;
}

export type FetchValuesOptions = { maxBytes?: number };

async function boundedText(res: Response, maxBytes: number | undefined): Promise<string> {
  if (maxBytes === undefined) return res.text();
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new GoogleError("too_large");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new GoogleError("too_large");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof GoogleError) throw error;
    throw new GoogleError("unavailable");
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export type GoogleClient = { clientId: string; clientSecret: string };
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

function errorFor(status: number, oauthError?: string, retryAfter?: string | null): GoogleError {
  if (oauthError === "invalid_grant") return new GoogleError("invalid_grant");
  if (status === 429) {
    const seconds = Number(retryAfter);
    return new GoogleError("rate_limited", Number.isFinite(seconds) && seconds > 0 ? seconds : undefined);
  }
  if (status >= 500) return new GoogleError("unavailable");
  if (status === 401) return new GoogleError("unauthorized");
  if (status === 403) return new GoogleError("no_access");
  if (status === 404) return new GoogleError("not_found");
  return new GoogleError("rejected");
}

export function createGoogleApi(client: GoogleClient, fetchImpl: Fetch = (url, init) => fetch(url, init)): GoogleApi {
  async function call(url: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new GoogleError("unavailable");
    }
    if (res.ok) return res;
    let oauthError: string | undefined;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === "string") oauthError = body.error;
    } catch {
      // Not JSON: the status decides.
    }
    throw errorFor(res.status, oauthError, res.headers.get("retry-after"));
  }

  async function tokenRequest(params: Record<string, string>): Promise<Record<string, unknown>> {
    const res = await call(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...params }),
    });
    return (await res.json()) as Record<string, unknown>;
  }

  const accessTokenOf = (body: Record<string, unknown>): AccessToken => {
    if (typeof body.access_token !== "string") throw new GoogleError("rejected");
    return { accessToken: body.access_token, expiresIn: typeof body.expires_in === "number" ? body.expires_in : 3600 };
  };

  return {
    async exchangeCode(code, redirectUri) {
      const body = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
      return {
        ...accessTokenOf(body),
        ...(typeof body.refresh_token === "string" && { refreshToken: body.refresh_token }),
        ...(typeof body.id_token === "string" && { idToken: body.id_token }),
        scope: typeof body.scope === "string" ? body.scope : "",
      };
    },
    async refreshAccessToken(refreshToken, scope) {
      const normalizedScope = scope ? formatScopes(scope) : "";
      return accessTokenOf(
        await tokenRequest({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          ...(normalizedScope ? { scope: normalizedScope } : {}),
        }),
      );
    },
    async revoke(token) {
      await call(REVOKE_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }),
      });
    },
    async accountEmail(accessToken) {
      const res = await call(ABOUT_URL, { headers: { authorization: `Bearer ${accessToken}` } });
      const body = (await res.json()) as { user?: { emailAddress?: unknown } };
      return typeof body.user?.emailAddress === "string" ? body.user.emailAddress : "";
    },
    async fetchValues(accessToken, fileId, range, options = {}) {
      const file = `${SHEETS_URL}/${encodeURIComponent(fileId)}`;
      const authorization = { authorization: `Bearer ${accessToken}` };
      let res: Response;
      try {
        res = await call(`${file}/values:batchGetByDataFilter`, {
          method: "POST",
          headers: { ...authorization, "content-type": "application/json" },
          body: JSON.stringify({ dataFilters: [{ gridRange: range }], majorDimension: "ROWS", valueRenderOption: "FORMATTED_VALUE" }),
        });
      } catch (error) {
        // Google answers a deleted tab's sheet id with a bare 400, like any bad request: the file's tabs tell them apart.
        if (!(error instanceof GoogleError) || error.kind !== "rejected") throw error;
        const tabs = await call(`${file}?fields=${encodeURIComponent("sheets.properties(sheetId,sheetType)")}`, { headers: authorization });
        const meta = (await tabs.json()) as { sheets?: { properties?: { sheetId?: unknown; sheetType?: unknown } }[] };
        const present = (meta.sheets ?? []).some(
          ({ properties: p }) => p?.sheetId === range.sheetId && (p.sheetType ?? "GRID") === "GRID",
        );
        throw new GoogleError(present ? "rejected" : "not_found");
      }
      let body: { valueRanges?: { valueRange?: { values?: unknown } }[] };
      try {
        body = JSON.parse(await boundedText(res, options.maxBytes));
      } catch (error) {
        if (error instanceof GoogleError) throw error;
        throw new GoogleError("rejected");
      }
      const values = body.valueRanges?.[0]?.valueRange?.values;
      if (!Array.isArray(values)) return [];
      return values.map((row) => (Array.isArray(row) ? row.map((cell) => (cell == null ? "" : String(cell))) : []));
    },
  };
}

export type IdTokenClaims = {
  iss: string;
  aud: string | string[];
  sub: string;
  exp: number;
  azp?: string;
  email?: string;
  email_verified?: boolean;
};

/**
 * The ID token arrives over TLS from the fixed token host in direct answer to our request, so TLS stands in for the
 * signature (OpenID Connect Core 3.1.3.7). The caller still checks issuer, audience and expiry.
 */
export function readIdToken(idToken: string): IdTokenClaims | null {
  const [, payload] = idToken.split(".");
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<IdTokenClaims>;
    if (typeof claims.iss !== "string" || typeof claims.sub !== "string" || !claims.sub || typeof claims.exp !== "number") return null;
    if (typeof claims.aud !== "string" && !Array.isArray(claims.aud)) return null;
    return {
      iss: claims.iss,
      aud: claims.aud,
      sub: claims.sub,
      exp: claims.exp,
      ...(typeof claims.azp === "string" && { azp: claims.azp }),
      ...(typeof claims.email === "string" && claims.email && { email: claims.email }),
      ...(typeof claims.email_verified === "boolean" && { email_verified: claims.email_verified }),
    };
  } catch {
    return null;
  }
}

export const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
