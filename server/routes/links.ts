/**
 * Only the owner routes return a link's token, never `/api/share`. Share tokens travel in the `X-QueryCast-Share-Token`
 * header; cookies are never set or read.
 */

import { Hono, type Context } from "hono";
import { isRemoved } from "../abuse";
import { allows } from "../access";
import { DEFAULT_SHARE_REQUEST_LIMITS, type AppBindings, type AppDeps } from "../app";
import { clientKey } from "../auth";
import { addGrant, membersByLink, removeGrant } from "../links/grants";
import { createShareLinkStore, DEFAULT_MAX_SHARE_LINKS, principalFromShareToken, SHARE_JOIN_PATH, SHARE_TOKEN_HEADER } from "../links/store";
import { createQueryRequestLimiter, type QueryRequestLimiter } from "../live/requestLimit";
import { createReportReadCache, type ReportReadCache } from "../reports/readCache";
import { createReportStore } from "../reports/store";
import { FORBIDDEN, createGuard, type Scope } from "./guard";
import { bindingsView } from "./bindings";

const NOT_FOUND = { error: "Report not found" } as const;
const AUTH_NONE_MESSAGE = { error: "Turn on sign-in to share: set QUERYCAST_AUTH=accounts." } as const;
const INACTIVE = { status: "inactive", error: "This link is no longer active" } as const;
const EXPIRED = { status: "expired", error: "This link has expired" } as const;
const REMOVED = { status: "removed", error: "This report has been removed" } as const;
const EMBEDDING_OFF = { error: "Embedding is turned off on this server: set QUERYCAST_EMBED_ORIGINS." } as const;
const MAX_LABEL_LENGTH = 120;
const shareUrl = (token: string) => `/s/${token}`;

export function linkRoutes(
  deps: AppDeps,
  shareRequestLimiter?: QueryRequestLimiter,
  readCache: ReportReadCache = createReportReadCache(),
): Hono<AppBindings> {
  const { db, blobs, settings, authorise, now } = deps;
  const guard = createGuard(deps);
  const maxLinks = settings.maxShareLinksPerReport ?? DEFAULT_MAX_SHARE_LINKS;
  const embedOrigins = settings.embedOrigins ?? [];
  const nowFn = now ?? (() => new Date());
  const proxyHeader = settings.baseUrl ? (settings.clientIpHeader ?? "x-forwarded-for") : null;
  const shareLimiter = shareRequestLimiter ?? createQueryRequestLimiter(DEFAULT_SHARE_REQUEST_LIMITS, () => nowFn().getTime());
  const linksIn = (workspaceId: string) => createShareLinkStore(db, { workspaceId, now: nowFn });
  const app = new Hono<AppBindings>();

  /** A report the caller cannot see is answered by `ifMissing` before anything else, so access never reveals it exists. */
  async function managing(c: Context<AppBindings>, reportId: string, ifMissing: () => Response): Promise<Scope | Response> {
    const scope = await guard.report(c, reportId);
    if (!scope) return ifMissing();
    if (!allows(scope.access, "manage")) return c.json(FORBIDDEN, 403);
    if (settings.auth === "none") return c.json(AUTH_NONE_MESSAGE, 403);
    return scope;
  }

  app.get("/api/reports/:id/links", async (c) => {
    c.header("cache-control", "no-store");
    const id = c.req.param("id");
    const scope = await managing(c, id, () => c.json(NOT_FOUND, 404));
    if (scope instanceof Response) return scope;
    const links = await linksIn(scope.workspaceId).listForOwner(id);
    const members = await membersByLink(db, id);
    return c.json({
      links: links.map(({ token, ...link }) => {
        const listed = { ...link, url: token ? shareUrl(token) : null };
        return link.role === "edit" ? { ...listed, members: members.get(link.id) ?? [] } : listed;
      }),
      maxLinks,
      // Not in the public config, which would show the operator's intranet sites to people without a link.
      embedOrigins,
    });
  });

  app.post("/api/reports/:id/links", async (c) => {
    c.header("cache-control", "no-store");
    const body = await c.req.json<{ label?: unknown; role?: unknown; expiresAt?: unknown }>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "Expected JSON body" }, 400);

    const id = c.req.param("id");
    const scope = await managing(c, id, () => c.json(NOT_FOUND, 404));
    if (scope instanceof Response) return scope;
    if (await isRemoved(db, scope.workspaceId, id)) return c.json({ error: "This report was taken down, so it can't be shared." }, 403);

    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label) return c.json({ error: "Label is required" }, 400);
    if (label.length > MAX_LABEL_LENGTH) return c.json({ error: `Label must be at most ${MAX_LABEL_LENGTH} characters` }, 400);

    const role = body.role === undefined ? "view" : body.role;
    if (role !== "view" && role !== "edit") return c.json({ error: "role must be view or edit" }, 400);

    let expiresAt: string | null = null;
    if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== "") {
      if (typeof body.expiresAt !== "string") return c.json({ error: "expiresAt must be an ISO date string" }, 400);
      const parsed = Date.parse(body.expiresAt);
      if (Number.isNaN(parsed)) return c.json({ error: "Invalid expiry date" }, 400);
      if (parsed <= nowFn().getTime()) return c.json({ error: "Expiry date must be in the future" }, 400);
      expiresAt = new Date(parsed).toISOString();
    }

    const principal = c.get("principal");
    const createdBy = principal?.kind === "user" ? principal.userId : null;
    const created = await linksIn(scope.workspaceId).create(id, { label, role, expiresAt, createdBy }, maxLinks);
    if (!created.ok) {
      if (created.reason === "gone") return c.json(NOT_FOUND, 404);
      return c.json(
        { error: `This report already has the maximum of ${created.maxLinks} share links. Revoke a link to create another.` },
        409,
      );
    }
    const url = shareUrl(created.token);
    return c.json({ link: { ...created.link, url }, token: created.token, url }, 201);
  });

  app.post("/api/reports/:id/links/:linkId/reset", async (c) => {
    c.header("cache-control", "no-store");
    const id = c.req.param("id");
    const linkId = c.req.param("linkId");
    const scope = await managing(c, id, () => c.json(NOT_FOUND, 404));
    if (scope instanceof Response) return scope;
    const updated = await linksIn(scope.workspaceId).reset(id, linkId);
    if (!updated) return c.json({ error: "Share link not found" }, 404);
    const url = shareUrl(updated.token);
    return c.json({ link: { ...updated.link, url }, token: updated.token, url });
  });

  app.patch("/api/reports/:id/links/:linkId", async (c) => {
    c.header("cache-control", "no-store");
    const body = await c.req.json<{ embed?: unknown }>().catch(() => null);
    if (typeof body?.embed !== "boolean") return c.json({ error: "embed must be true or false" }, 400);
    const id = c.req.param("id");
    const scope = await managing(c, id, () => c.json(NOT_FOUND, 404));
    if (scope instanceof Response) return scope;
    if (body.embed && embedOrigins.length === 0) return c.json(EMBEDDING_OFF, 403);
    if (body.embed && (await isRemoved(db, scope.workspaceId, id))) return c.json({ error: "This report was taken down, so it can't be embedded." }, 403);
    const result = await linksIn(scope.workspaceId).setEmbed(id, c.req.param("linkId"), body.embed);
    if (result === null) return c.json({ error: "Share link not found" }, 404);
    if (result === "edit-link") return c.json({ error: "Only view links can be embedded." }, 400);
    if (result === "expired") return c.json({ error: "This link has expired, so it can't be embedded." }, 400);
    return c.body(null, 204);
  });

  app.delete("/api/reports/:id/links/:linkId", async (c) => {
    c.header("cache-control", "no-store");
    const id = c.req.param("id");
    const linkId = c.req.param("linkId");
    const scope = await managing(c, id, () => c.body(null, 204));
    if (scope instanceof Response) return scope;
    await linksIn(scope.workspaceId).revoke(id, linkId);
    return c.body(null, 204);
  });

  app.delete("/api/reports/:id/grants/:userId", async (c) => {
    c.header("cache-control", "no-store");
    const id = c.req.param("id");
    const scope = await managing(c, id, () => c.body(null, 204));
    if (scope instanceof Response) return scope;
    await removeGrant(db, id, c.req.param("userId"));
    return c.body(null, 204);
  });

  app.get("/api/share", async (c) => {
    c.header("cache-control", "no-store");
    if (settings.auth === "none") return c.json(INACTIVE, 404);
    const token = c.req.header(SHARE_TOKEN_HEADER);
    if (!token) return c.json(INACTIVE, 404);
    const shared = await principalFromShareToken(db, token, nowFn());
    if (shared.kind === "inactive") return c.json(INACTIVE, 404);
    if (shared.kind === "expired") return c.json(EXPIRED, 410);
    if (shared.kind === "removed") return c.json(REMOVED, 410);
    const { principal } = shared;
    if (principal.role === "edit") {
      // Before sign-in, an edit link only says which report it is for.
      const found = await db.selectFrom("reports").select("name").where("id", "=", principal.reportId).executeTakeFirst();
      return found ? c.json({ role: "edit", name: found.name }) : c.json(INACTIVE, 404);
    }
    const access = await authorise(principal, { kind: "report", workspaceId: principal.workspaceId, reportId: principal.reportId });
    if (!allows(access, "view")) return c.json(INACTIVE, 404);
    const slot = shareLimiter.acquire(`share:${principal.linkId}:${clientKey(c, proxyHeader)}`);
    if (!slot.ok) {
      c.header("retry-after", String(slot.retryAfterSeconds));
      return c.json({ error: "Too many requests right now. Please wait a moment and try again." }, 429);
    }
    try {
      const loaded = await readCache.load(
        principal.workspaceId,
        principal.reportId,
        true,
        createReportStore(db, { blobs, workspaceId: principal.workspaceId }),
      );
      if (!loaded) return c.json(INACTIVE, 404);
      const [madeWithBadge, bindings] = await Promise.all([
        deps.extensions?.showBadge?.(principal.workspaceId).then((v) => v === true) ?? Promise.resolve(false),
        bindingsView(deps, loaded.summary.id, principal),
      ]);
      const reportEnvelope = JSON.stringify(loaded.summary);
      const reportJson = `${reportEnvelope.slice(0, -1)},"report":${loaded.reportJson}}`;
      const outer = JSON.stringify({
        role: principal.role,
        bindings,
        ...(madeWithBadge && { madeWithBadge }),
        ...(settings.abuseEmail && { abuseEmail: settings.abuseEmail }),
      });
      return c.body(`${outer.slice(0, -1)},"report":${reportJson}}`, 200, { "content-type": "application/json; charset=UTF-8" });
    } finally {
      slot.release();
    }
  });

  // Someone outside the allow-list is let in for this request only; the grant is what lets them back.
  app.post(SHARE_JOIN_PATH, async (c) => {
    c.header("cache-control", "no-store");
    if (settings.auth === "none") return c.json(INACTIVE, 404);
    const token = c.req.header(SHARE_TOKEN_HEADER);
    if (!token) return c.json(INACTIVE, 404);
    const shared = await principalFromShareToken(db, token, nowFn());
    if (shared.kind === "inactive") return c.json(INACTIVE, 404);
    if (shared.kind === "expired") return c.json(EXPIRED, 410);
    if (shared.kind === "removed") return c.json(REMOVED, 410);
    if (shared.principal.role !== "edit") return c.json(INACTIVE, 404);
    const { reportId, workspaceId, linkId } = shared.principal;
    const principal = c.get("principal");
    if (principal?.kind !== "user") return c.json({ error: "Unauthorized" }, 401);
    const access = await authorise(principal, { kind: "report", workspaceId, reportId });
    if (!allows(access, "manage")) await addGrant(db, { reportId, userId: principal.userId, linkId, now: nowFn() });
    return c.json({ reportId });
  });

  return app;
}
