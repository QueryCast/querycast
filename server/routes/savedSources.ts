/** The Data page, and "Saved data" in a report. Opening and editing one goes through the report routes, as it is a document. */
import { Hono, type Context } from "hono";
import { createEmptyReport } from "../../src/document/factory";
import type { SavedSourceView, SavedSourcesInReport } from "../../src/persistence/savedSources";
import { allows } from "../access";
import type { AppBindings, AppDeps } from "../app";
import { bindingsOfReport } from "../bindings/store";
import { holdWorkspace } from "../db/workspaceLock";
import { createReportStore } from "../reports/store";
import { deleteSaved, linkSaved, renameSaved, savedSourcesOf, SavedSourceRefusal, shareSaved, type SavedSource } from "../sources/saved";
import { keepersOf } from "../sources/links";
import { bindingsView, ownerNames } from "./bindings";
import { createGuard, FORBIDDEN } from "./guard";
import { credentialOwner, CROSS_SITE, crossSite } from "./google";

const NOT_FOUND = { error: "This data source isn't there any more." } as const;
const ALL = "/api/data-sources";
const ONE = `${ALL}/:id`;
const IN_REPORT = "/api/reports/:reportId/data-sources";

export function savedSourceRoutes(deps: AppDeps): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  const { db, blobs, settings } = deps;
  const now = deps.now ?? (() => new Date());
  const guard = createGuard(deps);

  app.onError((error, c) => {
    if (error instanceof SavedSourceRefusal) return c.json({ error: error.wording }, 409);
    throw error;
  });
  for (const path of [ALL, ONE, IN_REPORT]) {
    app.use(path, async (c, next) => {
      c.header("cache-control", "no-store");
      if (c.req.method !== "GET" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
      return next();
    });
  }

  async function views(found: readonly SavedSource[], person: string): Promise<SavedSourceView[]> {
    const owners = await ownerNames(db, found.flatMap(({ owner }) => (owner !== null && owner !== person ? [owner] : [])));
    return Promise.all(
      found.map(async ({ id, name, source, owner, shared, updatedAt, reports }) => {
        const bound = source.sheet ? (await bindingsOfReport(db, id))[0] : undefined;
        const rowCount = bound?.rowCount ?? source.rowCount;
        return {
          id,
          name,
          dataSourceId: source.id,
          kind: source.kind,
          fileName: source.fileName,
          ...(source.description && { description: source.description }),
          ...(rowCount !== undefined && { rowCount }),
          fields: source.fields.length,
          updatedAt: bound?.lastCheckedAt ?? updatedAt,
          // Alone in a workspace, or on a server without accounts, there is nobody to share it with.
          access: owner === null || settings.auth === "none" || settings.workspaces === "personal" ? "everyone" : shared ? "shared" : "private",
          mine: owner === null || owner === person,
          ...(owners.has(owner ?? "") && { owner: owners.get(owner!)! }),
          reports,
        };
      }),
    );
  }

  async function member(c: Context<AppBindings>) {
    const scope = await guard.workspace(c);
    const person = credentialOwner(c.get("principal"));
    return scope && person && allows(scope.access, "edit") ? { workspaceId: scope.workspaceId, person } : c.json(FORBIDDEN, 403);
  }

  async function opened(c: Context<AppBindings>) {
    const id = c.req.param("id")!;
    const scope = await guard.report(c, id);
    const person = credentialOwner(c.get("principal"));
    if (!scope || !person || !allows(scope.access, "edit")) return c.json(NOT_FOUND, 404);
    return { id, workspaceId: scope.workspaceId, person };
  }

  app.get(ALL, async (c) => {
    const at = await member(c);
    return at instanceof Response ? at : c.json({ dataSources: await views(await savedSourcesOf(db, at.workspaceId, at.person), at.person) });
  });

  /** An empty one, for the editor to put data in as it does in a report. */
  app.post(ALL, async (c) => {
    const at = await member(c);
    if (at instanceof Response) return at;
    const principal = c.get("principal");
    const created = await createReportStore(db, { blobs, workspaceId: at.workspaceId, now }).create(createEmptyReport("New data"), principal?.kind === "user" ? principal.userId : null, { savedSourceOf: at.person });
    return c.json({ id: created.id }, 201);
  });

  app.patch(ONE, async (c) => {
    const body = await c.req.json<{ name?: unknown; shared?: unknown }>().catch(() => null);
    const at = await opened(c);
    if (at instanceof Response) return at;
    if (typeof body?.name === "string") await renameSaved(db, at.workspaceId, at.id, body.name, now());
    if (typeof body?.shared === "boolean" && !(await shareSaved(db, at.workspaceId, at.id, at.person, body.shared))) {
      return c.json({ error: "Only the person who connected this data can share it." }, 403);
    }
    return c.body(null, 204);
  });

  app.delete(ONE, async (c) => {
    const at = await opened(c);
    if (at instanceof Response) return at;
    const gone = await deleteSaved(db, at.workspaceId, at.id, at.person);
    return gone ? c.body(null, 204) : c.json({ error: "Only the person who connected this data can delete it." }, 403);
  });

  /** What the report's editor can add, and which of its sources are saved. Someone given only this report sees just the latter. */
  app.get(IN_REPORT, async (c) => {
    const reportId = c.req.param("reportId");
    const scope = await guard.report(c, reportId);
    const person = credentialOwner(c.get("principal"));
    if (!scope) return c.json({ error: "Not found" }, 404);
    if (!person || !allows(scope.access, "edit")) return c.json(FORBIDDEN, 403);
    if (!allows(scope.access, "manage")) return c.json({ available: [], used: {} } satisfies SavedSourcesInReport);
    const available = await views(await savedSourcesOf(db, scope.workspaceId, person), person);
    const keepers = await keepersOf(db, reportId);
    return c.json({ available, used: Object.fromEntries([...keepers].flatMap(([id, savedId]) => (savedId !== null && available.some((saved) => saved.id === savedId) ? [[id, savedId]] : []))) } satisfies SavedSourcesInReport);
  });

  /** All of them or none, so a report never half gains an AI tool's proposal. */
  app.post(IN_REPORT, async (c) => {
    const reportId = c.req.param("reportId");
    const body = await c.req.json<{ ids?: unknown }>().catch(() => null);
    const scope = await guard.report(c, reportId);
    const principal = c.get("principal");
    if (!scope) return c.json({ error: "Not found" }, 404);
    if (!principal || !allows(scope.access, "manage")) return c.json(FORBIDDEN, 403);
    const ids: unknown[] = Array.isArray(body?.ids) ? body.ids : [];
    if (ids.length === 0 || !ids.every((id) => typeof id === "string")) return c.json({ error: "Expected the saved data sources' ids." }, 400);
    const sources = await db.transaction().execute(async (trx) => {
      await holdWorkspace(trx, scope.workspaceId);
      const to = { workspaceId: scope.workspaceId, reportId, by: principal.kind === "user" ? principal.userId : null, at: now().toISOString() };
      const linked = [];
      for (const id of ids) linked.push(await linkSaved(trx, to, id));
      return linked;
    });
    // Sheets only: the editor asks for a live source's connection itself.
    const bindings = await bindingsView(deps, reportId, principal, { editor: true });
    return c.json({ sources: sources.map((source) => ({ source, ...(bindings[source.id] && { binding: bindings[source.id] }) })) });
  });

  return app;
}
