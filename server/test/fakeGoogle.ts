/** Token shapes copy Google's (`ya29.` access tokens, `1//` refresh tokens), so tests can assert none leaks. */

import {
  CONNECT_SCOPES,
  DRIVE_FILE_SCOPE,
  GoogleError,
  hasScope,
  mergeScopes,
  parseScopes,
  type GoogleApi,
  type GoogleErrorKind,
  type GridRange,
} from "../google/google";

export type CodeOptions = {
  sub: string;
  email: string;
  audience?: string;
  scope?: string;
  /** `false`: Google returns no refresh token, as for an already-authorised account reconnecting. */
  refreshToken?: boolean;
  /** Pass the harness clock once it has moved on: the ID token expires an hour later. */
  issuedAt?: Date;
};

export type FakeGoogle = {
  clientId: string;
  api: GoogleApi;
  issueCode(options: CodeOptions): string;
  refreshTokenFor(sub: string): string;
  /** As after a revoke or the 7-day expiry of an app in Testing. */
  expire(refreshToken: string): void;
  failNext(kind: GoogleErrorKind, retryAfterSeconds?: number): void;
  /** `started` resolves once a held fetch is waiting; `waitFor(n)` resolves once `n` held calls have arrived. */
  holdFetches(): { release: () => void; started: Promise<void>; waitFor: (count: number) => Promise<void> };
  holdTokenRefreshes(): { release: () => void; started: Promise<void>; waitFor: (count: number) => Promise<void> };
  holdRevokes(): { release: () => void; started: Promise<void>; waitFor: (count: number) => Promise<void> };
  setSheet(fileId: string, sheetId: number, values: string[][]): void;
  deleteSheet(fileId: string, sheetId: number): void;
  exchanges: { code: string; redirectUri: string }[];
  refreshedWith: string[];
  refreshRequests: { refreshToken: string; scope?: string }[];
  revoked: string[];
  fetches: { fileId: string; range: GridRange }[];
  accountEmailCalls: number;
  scopesOfAccessToken(accessToken: string): string[] | undefined;
  allRefreshTokens(): string[];
  allIdTokens(): string[];
};

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function createFakeGoogle(options: { clientId?: string } = {}): FakeGoogle {
  const clientId = options.clientId ?? "123456789012-fake.apps.googleusercontent.com";
  const codes = new Map<string, CodeOptions>();
  const accessTokens = new Map<string, { sub: string; scopes: string[] }>();
  const grantedScopes = new Map<string, string[]>();
  const emails = new Map<string, string>();
  const dead = new Set<string>();
  const idTokens: string[] = [];
  const sheets = new Map<string, string[][]>();
  let failure: { kind: GoogleErrorKind; retryAfterSeconds?: number } | null = null;
  type Hold = { gate: Promise<void>; started: () => void };
  let hold: Hold | null = null;
  let tokenHold: Hold | null = null;
  let revokeHold: Hold | null = null;
  const holdOn = (set: (h: Hold | null) => void) => {
    let release!: () => void;
    let count = 0;
    const waiters: { at: number; resolve: () => void }[] = [];
    const gate = new Promise<void>((resolve) => (release = resolve));
    const waitFor = (at: number) =>
      count >= at ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ at, resolve }));
    set({
      gate,
      started: () => {
        count += 1;
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (count >= waiters[i]!.at) waiters.splice(i, 1)[0]!.resolve();
        }
      },
    });
    return {
      release: () => {
        set(null);
        release();
      },
      started: waitFor(1),
      waitFor,
    };
  };
  let counter = 0;

  const refreshTokenFor = (sub: string) => `1//fake-refresh-${sub}`;
  const mintAccess = (sub: string, scopes: readonly string[]) => {
    const token = `ya29.fake-access-${++counter}`;
    accessTokens.set(token, { sub, scopes: [...scopes] });
    return token;
  };
  const failIfAsked = () => {
    if (!failure) return;
    const { kind, retryAfterSeconds } = failure;
    failure = null;
    throw new GoogleError(kind, retryAfterSeconds);
  };

  const fake: FakeGoogle = {
    clientId,
    exchanges: [],
    refreshedWith: [],
    refreshRequests: [],
    revoked: [],
    fetches: [],
    accountEmailCalls: 0,
    issueCode(code) {
      const value = `4/fake-code-${++counter}`;
      codes.set(value, code);
      return value;
    },
    refreshTokenFor,
    expire(token) {
      dead.add(token);
      // As at Google: outstanding access tokens for this grant stop working at once (401).
      for (const [accessToken, entry] of accessTokens) {
        if (refreshTokenFor(entry.sub) === token) accessTokens.delete(accessToken);
      }
    },
    failNext: (kind, retryAfterSeconds) => void (failure = { kind, retryAfterSeconds }),
    holdFetches: () => holdOn((h) => (hold = h)),
    holdTokenRefreshes: () => holdOn((h) => (tokenHold = h)),
    holdRevokes: () => holdOn((h) => (revokeHold = h)),
    setSheet: (fileId, sheetId, values) => void sheets.set(`${fileId}#${sheetId}`, values),
    deleteSheet: (fileId, sheetId) => void sheets.delete(`${fileId}#${sheetId}`),
    scopesOfAccessToken: (accessToken) => accessTokens.get(accessToken)?.scopes,
    allRefreshTokens: () => [...emails.keys()].map(refreshTokenFor),
    allIdTokens: () => [...idTokens],
    api: {
      async exchangeCode(code, redirectUri) {
        fake.exchanges.push({ code, redirectUri });
        failIfAsked();
        const issued = codes.get(code);
        if (!issued) throw new GoogleError("invalid_grant");
        codes.delete(code);
        emails.set(issued.sub, issued.email);
        const scope = issued.scope ?? CONNECT_SCOPES.join(" ");
        const parsed = parseScopes(scope);
        const merged = mergeScopes(grantedScopes.get(issued.sub), parsed);
        grantedScopes.set(issued.sub, issued.refreshToken === false ? merged : parsed);
        const now = Math.floor((issued.issuedAt?.getTime() ?? Date.now()) / 1000);
        const idToken = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
          iss: "https://accounts.google.com",
          aud: issued.audience ?? clientId,
          azp: issued.audience ?? clientId,
          sub: issued.sub,
          ...(hasScope(parsed, "email") && issued.email ? { email: issued.email, email_verified: true } : {}),
          iat: now,
          exp: now + 3600,
        })}.fake-signature`;
        idTokens.push(idToken);
        const refreshToken = refreshTokenFor(issued.sub);
        if (issued.refreshToken !== false) dead.delete(refreshToken);
        return {
          accessToken: mintAccess(issued.sub, parsed),
          expiresIn: 3599,
          idToken,
          scope,
          ...(issued.refreshToken !== false && { refreshToken }),
        };
      },
      async refreshAccessToken(refreshToken, scope) {
        fake.refreshedWith.push(refreshToken);
        fake.refreshRequests.push({ refreshToken, ...(scope ? { scope } : {}) });
        if (tokenHold) {
          const { gate, started } = tokenHold;
          started();
          await gate;
        }
        failIfAsked();
        const sub = [...emails.keys()].find((s) => refreshTokenFor(s) === refreshToken);
        if (!sub || dead.has(refreshToken)) throw new GoogleError("invalid_grant");
        const allowed = grantedScopes.get(sub) ?? [...CONNECT_SCOPES];
        const requested = scope ? parseScopes(scope) : allowed;
        if (requested.some((s) => !allowed.includes(s))) throw new GoogleError("rejected");
        return { accessToken: mintAccess(sub, requested), expiresIn: 3599 };
      },
      async revoke(token) {
        fake.revoked.push(token);
        if (revokeHold) {
          const { gate, started } = revokeHold;
          started();
          await gate;
        }
        failIfAsked();
        fake.expire(token);
      },
      async accountEmail(accessToken) {
        fake.accountEmailCalls += 1;
        failIfAsked();
        const entry = accessTokens.get(accessToken);
        if (!entry) throw new GoogleError("unauthorized");
        if (!hasScope(entry.scopes, DRIVE_FILE_SCOPE)) throw new GoogleError("no_access");
        return emails.get(entry.sub) ?? "";
      },
      async fetchValues(accessToken, fileId, range, options = {}) {
        fake.fetches.push({ fileId, range });
        const entry = accessTokens.get(accessToken);
        if (hold) {
          const { gate, started } = hold;
          started();
          await gate;
        }
        failIfAsked();
        if (!entry) throw new GoogleError("unauthorized");
        if (!hasScope(entry.scopes, DRIVE_FILE_SCOPE)) throw new GoogleError("no_access");
        const values = sheets.get(`${fileId}#${range.sheetId}`);
        if (!values) throw new GoogleError("not_found");
        const rows = values
          .slice(range.startRowIndex ?? 0, range.endRowIndex)
          .map((row) => row.slice(range.startColumnIndex ?? 0, range.endColumnIndex));
        const answer = JSON.stringify({ valueRanges: [{ valueRange: { values: rows } }] });
        if (options.maxBytes !== undefined && Buffer.byteLength(answer) > options.maxBytes) throw new GoogleError("too_large");
        return rows;
      },
    },
  };
  return fake;
}
