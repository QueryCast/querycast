/**
 * Better Auth runs sign-in and sessions (`/api/auth/*`); everything after sign-in (who is let in, workspaces, share
 * links, what a principal may do) stays here and in `access.ts`. See docs/internals/05_auth-and-sharing.md.
 */

import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { genericOAuth } from "better-auth/plugins";
import { Hono, type Context } from "hono";
import { PostgresAdapter } from "kysely";
import { isIP } from "node:net";
import { isSuspended } from "./abuse";
import { markRequestMember, type Principal } from "./access";
import type { AppBindings, AppDeps } from "./app";
import { DEFAULT_WORKSPACE_ID, type Db, type MembershipRole } from "./db/schema";
import { uuidv7 } from "./ids";
import { hasAnyGrant } from "./links/grants";
import { principalFromShareToken, SHARE_JOIN_PATH, SHARE_TOKEN_HEADER } from "./links/store";
import { ANY_DOMAIN, accountSettingsProblems, type Settings } from "./settings";
import { ensureMember, ensurePersonalWorkspace, personalWorkspaceId, removeMember } from "./users";

export const NOT_ALLOWED = "Your account isn't allowed on this server";
export const SUSPENDED = "This account is suspended.";

export const AUTH_BASE_PATH = "/api/auth";
const CLIENT_IP_HEADER = "x-querycast-client-ip";
// Fixed, never extended: someone turned off at their identity provider is out within this many days.
const SESSION_DAYS = 7;

export type AuthSettings = Pick<
  Settings,
  | "auth"
  | "baseUrl"
  | "passwordSignIn"
  | "googleSignIn"
  | "googleClientId"
  | "googleClientSecret"
  | "microsoftClientId"
  | "microsoftClientSecret"
  | "microsoftTenant"
  | "oidcIssuer"
  | "oidcClientId"
  | "oidcClientSecret"
  | "allowedEmails"
  | "allowedDomains"
  | "workspaces"
>;

const snake = (...fields: string[]) => Object.fromEntries(fields.map((field) => [field, field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)]));

export function sessionCookieName(baseUrl: string | null | undefined): string {
  return baseUrl?.startsWith("https:") ? "__Host-querycast.session_token" : "querycast.session_token";
}

/**
 * Every default that depends on `NODE_ENV` is set here, because `bun build --compile` bakes in `development`. Sign-ins
 * through a provider keep no provider tokens: Google data access has its own encrypted store (`google/credentials.ts`).
 */
export function createAuth(db: Db, settings: AuthSettings, secret: string) {
  const problems = accountSettingsProblems(settings);
  if (problems.length > 0) throw new Error(problems.join(" "));
  const baseUrl = settings.baseUrl!;
  const secure = baseUrl.startsWith("https:");
  const withoutTokens = async <T extends Record<string, unknown>>(account: T) => ({
    data: { ...account, accessToken: null, refreshToken: null, idToken: null },
  });
  return betterAuth({
    appName: "QueryCast",
    baseURL: baseUrl,
    basePath: AUTH_BASE_PATH,
    secret,
    trustedOrigins: [new URL(baseUrl).origin],
    database: { db, type: db.getExecutor().adapter instanceof PostgresAdapter ? "postgres" : "sqlite" },
    telemetry: { enabled: false },
    user: { modelName: "users", fields: snake("emailVerified", "createdAt", "updatedAt") },
    session: {
      modelName: "auth_sessions",
      fields: snake("expiresAt", "createdAt", "updatedAt", "ipAddress", "userAgent", "userId"),
      expiresIn: SESSION_DAYS * 24 * 60 * 60,
      updateAge: SESSION_DAYS * 24 * 60 * 60,
    },
    account: {
      modelName: "auth_accounts",
      fields: snake(
        "accountId",
        "providerId",
        "userId",
        "accessToken",
        "refreshToken",
        "idToken",
        "accessTokenExpiresAt",
        "refreshTokenExpiresAt",
        "createdAt",
        "updatedAt",
      ),
      // An email is unique, so signing in with a second method for it is refused instead of joining the first account:
      // an address is only as trustworthy as whoever vouched for it.
      accountLinking: { enabled: false, disableImplicitLinking: true },
    },
    verification: {
      modelName: "auth_verifications",
      fields: snake("expiresAt", "createdAt", "updatedAt"),
      storeIdentifier: "hashed",
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      modelName: "auth_rate_limits",
      fields: snake("lastRequest"),
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/reset-password": { window: 60, max: 5 },
        // Starting a provider sign-in guesses nothing, and an office shares one address.
        "/sign-in/social": { window: 60, max: 60 },
      },
    },
    emailAndPassword: {
      enabled: settings.passwordSignIn,
      disableSignUp: true,
      revokeSessionsOnPasswordReset: true,
    },
    socialProviders: {
      ...(settings.googleSignIn && {
        google: { clientId: settings.googleClientId!, clientSecret: settings.googleClientSecret!, prompt: "select_account" as const },
      }),
      ...(settings.microsoftClientId && {
        microsoft: {
          clientId: settings.microsoftClientId,
          clientSecret: settings.microsoftClientSecret!,
          tenantId: settings.microsoftTenant,
          disableProfilePhoto: true,
          disableDefaultScope: true,
          scope: ["openid", "profile", "email"],
          prompt: "select_account" as const,
        },
      }),
    },
    plugins: settings.oidcIssuer
      ? [
          genericOAuth({
            config: [
              {
                providerId: "oidc",
                discoveryUrl: `${settings.oidcIssuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
                clientId: settings.oidcClientId!,
                ...(settings.oidcClientSecret ? { clientSecret: settings.oidcClientSecret } : { tokenEndpointAuth: { method: "none" as const } }),
                scopes: ["openid", "email", "profile"],
                pkce: true,
                requireIdTokenVerification: true,
              },
            ],
          }),
        ]
      : [],
    onAPIError: { errorURL: "/" },
    advanced: {
      // `__Host-` rather than Better Auth's `__Secure-`, so a sibling subdomain can't plant its own session cookie.
      useSecureCookies: false,
      defaultCookieAttributes: { secure },
      ...(secure && { cookies: { session_token: { name: sessionCookieName(baseUrl) } } }),
      disableOriginCheck: false,
      disableCSRFCheck: false,
      cookiePrefix: "querycast",
      database: { generateId: () => uuidv7() },
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    databaseHooks: {
      // An unverified address could claim someone else's email, which is unique. Accounts made with `querycast user
      // add` are verified by the person who adds them.
      user: { create: { before: async (user) => (user.emailVerified ? { data: user } : false) } },
      account: { create: { before: withoutTokens }, update: { before: withoutTokens } },
      session: {
        create: {
          before: async (session) => {
            // Password sign-in answers 403 with this code; provider sign-in returns with `?error=account_suspended`.
            if (await isSuspended(db, session.userId)) throw new APIError("FORBIDDEN", { code: "account_suspended", message: SUSPENDED });
            return { data: session };
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

/** Exact domains only: a listed domain admits no subdomains. */
export function isAllowed(email: string, lists: Pick<Settings, "allowedEmails" | "allowedDomains">): boolean {
  const at = email.lastIndexOf("@");
  if (at <= 0) return false;
  if (lists.allowedDomains.includes(ANY_DOMAIN)) return true;
  const address = email.toLowerCase();
  return lists.allowedEmails.includes(address) || lists.allowedDomains.includes(address.slice(at + 1));
}

/** `undefined` when every account on the server is let in, as with password sign-in alone and no allow-list. */
export function admitsEmail(settings: Pick<Settings, "auth"> & Partial<Pick<Settings, "allowedEmails" | "allowedDomains">>) {
  const lists = { allowedEmails: settings.allowedEmails ?? [], allowedDomains: settings.allowedDomains ?? [] };
  if (settings.auth !== "accounts" || (lists.allowedEmails.length === 0 && lists.allowedDomains.length === 0)) return undefined;
  return (email: string) => isAllowed(email, lists);
}

/**
 * Behind a proxy the client is the last entry of the proxy's header, the one it appended; earlier entries are
 * whatever the client sent, so they are never trusted. Without a proxy (`null`) every header is ignored.
 */
export function clientKey(c: Context<AppBindings>, proxyHeader: string | null): string {
  if (proxyHeader) {
    const entries = (c.req.header(proxyHeader) ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
    if (entries.length > 0) return withoutPort(entries[entries.length - 1]!);
  }
  return c.env?.clientAddress ?? "unknown";
}

// Some proxies append `1.2.3.4:5678` or `[::1]:80`; Better Auth ignores anything but a bare IP.
const withoutPort = (address: string) =>
  address.match(/^\[([^\]]+)\](?::\d+)?$/)?.[1] ?? address.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/)?.[1] ?? address;

const isApi = (path: string) => path === "/api" || path.startsWith("/api/");
const changesState = (method: string) => method !== "GET" && method !== "HEAD";
const IMPLICIT: Principal = { kind: "implicit" };
const UNKNOWN_HOST =
  "This QueryCast server has no sign-in, so it answers only at localhost or an IP address. To open it at this name, set QUERYCAST_BASE_URL to the address you open.";

// The save route's shape, so the editor shows it. A proxy that changes the address the page was opened at looks the same.
const FOREIGN_ORIGIN = "This change came from another site. If QueryCast is behind a proxy, set QUERYCAST_BASE_URL to the address you open.";

const hostnameOf = (host: string): string | null => {
  try {
    return new URL(`http://${host}`).hostname.replace(/^\[(.*)\]$/, "$1");
  } catch {
    return null;
  }
};

/**
 * With no sign-in, a page on a domain its owner re-points at this machine (DNS rebinding) would read the API as
 * same-origin, so only names no outside page can own are answered.
 */
function answersTo(host: string, baseHost: string | null): boolean {
  const name = hostnameOf(host);
  if (name === null) return false;
  return name === "localhost" || name.endsWith(".localhost") || isIP(name) !== 0 || name === baseHost;
}

const sameHost = (origin: string, host: string): boolean => {
  try {
    return new URL(origin).host === new URL(`http://${host}`).host;
  } catch {
    return false;
  }
};

export function authRoutes(deps: AppDeps): Hono<AppBindings> {
  const { db, settings, now } = deps;
  const app = new Hono<AppBindings>();
  if (settings.auth !== "accounts") {
    const base = settings.baseUrl ? new URL(settings.baseUrl) : null;
    app.use("*", async (c, next) => {
      const host = c.req.header("host");
      if (host !== undefined && !answersTo(host, base?.hostname ?? null)) return c.text(UNKNOWN_HOST, 403);
      const origin = c.req.header("origin");
      const foreign = origin !== undefined && origin !== base?.origin && !sameHost(origin, host ?? new URL(c.req.url).host);
      if (isApi(c.req.path) && changesState(c.req.method) && foreign) return c.json({ ok: false, reason: "error", error: FOREIGN_ORIGIN }, 403);
      c.set("principal", IMPLICIT);
      return next();
    });
    return app;
  }
  const auth = deps.auth;
  if (!auth) throw new Error("--auth accounts needs Better Auth");
  const admits = admitsEmail(settings);
  const workspaces = settings.workspaces ?? "shared";
  const proxyHeader = settings.baseUrl ? (settings.clientIpHeader ?? "x-forwarded-for") : null;
  const ownOrigin = new URL(settings.baseUrl!).origin;
  const foreignOrigin = (origin: string | undefined) => origin !== undefined && origin !== ownOrigin;

  // Better Auth keys its rate limits on this header alone, so a client can't pick its own bucket.
  app.on(["GET", "POST"], `${AUTH_BASE_PATH}/*`, (c) => {
    const headers = new Headers(c.req.raw.headers);
    headers.set(CLIENT_IP_HEADER, clientKey(c, proxyHeader));
    return auth.handler(new Request(c.req.raw, { headers }));
  });

  app.use("*", async (c, next) => {
    const path = c.req.path;
    if (!isApi(path) || path === "/api/config" || path === "/api/share" || path.startsWith(`${AUTH_BASE_PATH}/`)) return next();
    // A share-link token takes precedence over a session, so viewing a link never silently uses the owner's access.
    // Joining through an edit link is the exception: the session is who joins, and the route checks the token.
    const joining = c.req.method === "POST" && path === SHARE_JOIN_PATH;
    const shareToken = c.req.header(SHARE_TOKEN_HEADER);
    if (shareToken !== undefined && !joining) {
      const shared = await principalFromShareToken(db, shareToken, now?.() ?? new Date());
      if (shared.kind !== "active") return c.json({ error: "Unauthorized" }, 401);
      c.set("principal", shared.principal);
      return next();
    }
    // The session cookie is `SameSite=Lax`, which still lets a sibling subdomain post a form.
    if (changesState(c.req.method) && foreignOrigin(c.req.header("origin"))) {
      return c.json({ error: "Forbidden" }, 403);
    }
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Unauthorized" }, 401);
    const ownWorkspaceId = workspaces === "personal" ? personalWorkspaceId(session.user.id) : DEFAULT_WORKSPACE_ID;
    const check = await db
      .selectNoFrom((eb) => [
        eb.selectFrom("suspensions").select("user_id").where("user_id", "=", session.user.id).as("suspended_user"),
        eb
          .selectFrom("memberships")
          .select("role")
          .where("workspace_id", "=", ownWorkspaceId)
          .where("user_id", "=", session.user.id)
          .as("member_role"),
      ])
      .executeTakeFirst();
    if (check?.suspended_user) return c.json({ error: SUSPENDED, suspended: true }, 403);
    const principal = await admit(
      db,
      { userId: session.user.id, email: session.user.email, verified: session.user.emailVerified },
      {
        admits,
        workspaces,
        joining,
        now: now?.() ?? new Date(),
        ownWorkspaceId,
        existingRole: (check?.member_role ?? null) as MembershipRole | null,
      },
    );
    if (!principal) return c.json({ error: NOT_ALLOWED, email: session.user.email }, 403);
    c.set("principal", principal);
    return next();
  });
  return app;
}

/**
 * Someone outside the allow-list gets in only to join through an edit link, and then only to the reports they hold
 * grants on. An unverified email gets nothing, since grants are given by email. Taking someone off the allow-list
 * removes their membership on their next request.
 */
async function admit(
  db: Db,
  user: { userId: string; email: string; verified: boolean },
  opts: {
    admits: ((email: string) => boolean) | undefined;
    workspaces: Settings["workspaces"];
    joining: boolean;
    now: Date;
    ownWorkspaceId: string;
    existingRole: MembershipRole | null;
  },
): Promise<Principal | null> {
  const principal: Principal = { kind: "user", userId: user.userId, email: user.email };
  if (user.verified && (!opts.admits || opts.admits(user.email))) {
    if (!opts.existingRole) {
      if (opts.workspaces === "personal") await ensurePersonalWorkspace(db, user.userId);
      else await ensureMember(db, user.userId, DEFAULT_WORKSPACE_ID, "editor");
    }
    markRequestMember(principal, opts.ownWorkspaceId);
    return principal;
  }
  if (opts.workspaces === "shared" && opts.existingRole) await removeMember(db, DEFAULT_WORKSPACE_ID, user.userId);
  if (user.verified && (opts.joining || (await hasAnyGrant(db, user.userId, opts.now)))) return principal;
  return null;
}

export const signInMethods = (settings: Partial<AuthSettings>) => ({
  password: Boolean(settings.passwordSignIn ?? true),
  google: Boolean(settings.googleSignIn),
  microsoft: Boolean(settings.microsoftClientId),
  oidc: Boolean(settings.oidcIssuer),
});
