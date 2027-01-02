/** The browser's side of AI tools: the connections someone has, and in a report what a tool changed or wants to change. */
import { Hono, type Context } from "hono";
import { parseReport } from "../../src/document/serialize";
import { allows } from "../access";
import { changeDocuments, changesIn, settleChange } from "../ai/changes";
import { createToken, listConnections, MAX_TOKENS, revokeConnection, TOKEN_DAYS } from "../ai/connections";
import type { AppBindings, AppDeps } from "../app";
import { MCP_PATH, oauthOffered } from "../auth";
import { FORBIDDEN, createGuard } from "./guard";
import { credentialOwner, CROSS_SITE, crossSite } from "./google";

const NOT_FOUND = { error: "Report not found" } as const;
const GONE = { error: "This change was already applied, undone or dismissed." } as const;

export function aiRoutes(deps: AppDeps): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  const { db, settings } = deps;
  const now = deps.now ?? (() => new Date());
  const guard = createGuard(deps);

  // A share link's caller has no tools of their own.
  const ownerOf = (c: Context<AppBindings>) => credentialOwner(c.get("principal"));

  app.use("/api/ai-connections/*", async (c, next) => {
    if (!c.get("principal")) return c.json({ error: "Unauthorized" }, 401);
    if (!ownerOf(c)) return c.json(FORBIDDEN, 403);
    if (c.req.method !== "GET" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
    return next();
  });

  app.get("/api/ai-connections", async (c) =>
    c.json({
      address: `${settings.baseUrl ?? new URL(c.req.url).origin}${MCP_PATH}`,
      signIn: oauthOffered(settings),
      connections: await listConnections(db, ownerOf(c)!),
    }),
  );

  app.post("/api/ai-connections", async (c) => {
    const body = await c.req.json<{ name?: unknown; days?: unknown } | null>().catch(() => null);
    const days = TOKEN_DAYS.find((choice) => choice === body?.days);
    if (typeof body?.name !== "string" || !body.name.trim() || !days) return c.json({ error: `Expected a name, and days as one of ${TOKEN_DAYS.join(", ")}.` }, 400);
    const created = await createToken(db, ownerOf(c)!, { name: body.name, days }, now());
    return created ? c.json(created, 201) : c.json({ error: `You already have ${MAX_TOKENS} access tokens. Remove one you no longer use first.` }, 409);
  });

  app.delete("/api/ai-connections/:id", async (c) => {
    await revokeConnection(db, ownerOf(c)!, c.req.param("id"));
    return c.body(null, 204);
  });

  async function editing(c: Context<AppBindings>, reportId: string): Promise<Response | null> {
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    return allows(scope.access, "edit") && ownerOf(c) ? null : c.json(FORBIDDEN, 403);
  }

  // Asked every few seconds by an open editor, so it carries no documents.
  app.get("/api/reports/:id/sync", async (c) => {
    const id = c.req.param("id");
    const refused = await editing(c, id);
    if (refused) return refused;
    const row = await db.selectFrom("reports").select("rev").where("id", "=", id).executeTakeFirst();
    return row ? c.json({ rev: Number(row.rev), changes: await changesIn(db, id, ownerOf(c)!) }) : c.json(NOT_FOUND, 404);
  });

  app.get("/api/reports/:id/ai-changes/:changeId", async (c) => {
    const id = c.req.param("id");
    const refused = await editing(c, id);
    if (refused) return refused;
    const found = await changeDocuments(db, id, c.req.param("changeId"), ownerOf(c)!);
    const [before, after] = [found?.before && parseReport(found.before), found && parseReport(found.after)];
    if (!found || !before || !before.ok || !after || !after.ok) return c.json(GONE, 404);
    return c.json({ change: found.change, before: before.report, after: after.report, sources: found.sources });
  });

  app.delete("/api/reports/:id/ai-changes/:changeId", async (c) => {
    const id = c.req.param("id");
    const refused = await editing(c, id);
    if (refused) return refused;
    await settleChange(db, id, c.req.param("changeId"), ownerOf(c)!);
    return c.body(null, 204);
  });

  return app;
}
