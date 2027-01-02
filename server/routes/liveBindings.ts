/** Connecting, refreshing and previewing a live source's table, the same for every connector. */
import { Hono, type Context } from "hono";
import { isLiveFreshnessChoice, LIVE_FRESHNESS_CHOICES } from "../../src/data/liveSources";
import { isBrokenReason, type BrokenReason } from "../../src/data/refreshRules";
import { sameValue } from "../../src/document/history";
import { isLiveSource, type DataSource } from "../../src/document/types";
import { allows } from "../access";
import type { AppBindings, AppDeps } from "../app";
import { admitsEmail } from "../auth";
import { credentialStillEdits, type EditAccessDeps } from "../bindings/editAccess";
import { dataSourceIdsOf } from "../bindings/store";
import { changeLiveBinding, getLiveBinding, listLiveBindings, recordLiveBindingError, upsertLiveBinding, type LiveBindingRow } from "../live/bindings";
import type { LiveConnector, Refusal } from "../live/connector";
import { ownerNames } from "./bindings";
import { changeSource, connectSource, keeperToChange, SavedSourceRefusal, setOwner } from "../sources/saved";
import type { Db } from "../db/schema";
import { createGuard, FORBIDDEN } from "./guard";
import { credentialOwner, CROSS_SITE, crossSite } from "./google";

const LIST = "/api/reports/:reportId/live-bindings";
const ONE = `${LIST}/:dataSourceId`;
const NOT_SET_UP = { error: "This kind of data source is not set up on this server" } as const;
const NOT_FOUND = { error: "Report not found" } as const;
const connectedTo = ({ connector, connectionId, credentialOwner: by, target }: LiveBindingRow) => [connector, connectionId, by, target];

const NOT_BOUND = { error: "This data source is not connected on the server.", code: "not_bound" } as const;
const BAD_BODY = { error: "Expected JSON body" } as const;
const BAD_FRESHNESS = { error: `freshnessSeconds must be one of ${LIVE_FRESHNESS_CHOICES.join(", ")}` } as const;
const DATA_SOURCE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export type LiveBindingView = {
  freshnessSeconds: number;
  revision: number;
  lastSyncedAt: string | null;
  /** The rest is for editors only. */
  connector?: string;
  canRebind?: boolean;
  owner?: string;
  /** The connector's own settings. */
  details?: Record<string, unknown>;
  /** `not_editor`: whoever connected it can no longer edit the report. */
  failure?: { kind: "broken"; reason: BrokenReason | "not_editor"; failedAt: string | null };
};

const viewerView = (binding: LiveBindingRow): LiveBindingView => ({
  freshnessSeconds: binding.freshnessSeconds,
  revision: binding.revision,
  lastSyncedAt: binding.lastSyncedAt,
});

const readBody = async (c: Context<AppBindings>) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  return body && typeof body === "object" ? body : null;
};

const refused = (c: Context<AppBindings>, { status, ...body }: Refusal) => c.json(body, status);

export function liveBindingRoutes(deps: AppDeps, connectors: readonly LiveConnector[]): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  if (connectors.length === 0) {
    app.all(LIST, (c) => c.json(NOT_SET_UP, 404));
    app.all(`${LIST}/*`, (c) => c.json(NOT_SET_UP, 404));
    return app;
  }
  app.onError((error, c) => {
    if (error instanceof SavedSourceRefusal) return c.json({ error: error.wording, code: "shared_data" }, 403);
    throw error;
  });
  const { db, settings } = deps;
  const byId = new Map<string, LiveConnector>(connectors.map((connector) => [connector.id, connector]));
  const nowFn = deps.now ?? (() => new Date());
  const guard = createGuard(deps);
  const admits = admitsEmail(settings);
  const editAccess: EditAccessDeps = { auth: settings.auth, ...(admits && { admits }), now: nowFn };

  // Matches the list too.
  app.use(`${LIST}/*`, async (c, next) => {
    if (!c.get("principal")) return c.json({ error: "Unauthorized" }, 401);
    if (c.req.method !== "GET" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
    c.header("cache-control", "no-store");
    return next();
  });

  async function requireEditor(c: Context<AppBindings>, reportId: string, dataSourceId: string) {
    if (!DATA_SOURCE_ID.test(dataSourceId)) return c.json({ error: "Not a data source id" }, 400);
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const owner = credentialOwner(c.get("principal"));
    if (!allows(scope.access, "edit") || !owner) return c.json(FORBIDDEN, 403);
    return { workspaceId: scope.workspaceId, owner, manage: allows(scope.access, "manage") };
  }

  const ownerStillEdits = (binding: LiveBindingRow, workspaceId: string, within: Db = db) =>
    credentialStillEdits(within, editAccess, { credentialOwner: binding.credentialOwner, reportId: binding.reportId, workspaceId });

  /** Someone else may change or remove the source only once its owner can no longer edit the report. */
  const heldByAnother = async (binding: LiveBindingRow | null, owner: string, workspaceId: string, within: Db = db) =>
    binding !== null && binding.credentialOwner !== owner && (await ownerStillEdits(binding, workspaceId, within));

  const forbidden = (c: Context<AppBindings>, connector: LiveConnector) => c.json({ error: connector.rebindForbiddenMessage, code: "rebind_forbidden" }, 403);

  async function editorViews(bindings: readonly LiveBindingRow[], viewerOwner: string): Promise<Record<string, LiveBindingView>> {
    const foreign = bindings.map((b) => b.credentialOwner).filter((owner) => owner !== viewerOwner);
    const owners = foreign.length > 0 ? await ownerNames(db, foreign) : new Map<string, string>();
    const broken = new Map<string, Set<string>>();
    for (const connector of connectors) {
      const own = bindings.filter((b) => b.connector === connector.id).map((b) => b.credentialOwner);
      if (connector.brokenOwners && own.length > 0) broken.set(connector.id, await connector.brokenOwners(own));
    }
    const out: Record<string, LiveBindingView> = {};
    for (const binding of bindings) {
      const canRebind = binding.credentialOwner === viewerOwner;
      const owner = canRebind ? undefined : owners.get(binding.credentialOwner);
      const recorded = binding.lastErrorReason;
      const reason =
        isBrokenReason(recorded) || recorded === "not_editor"
          ? recorded
          : broken.get(binding.connector)?.has(binding.credentialOwner)
            ? "credential_broken"
            : null;
      out[binding.dataSourceId] = {
        ...viewerView(binding),
        connector: binding.connector,
        canRebind,
        ...(owner && { owner }),
        details: await byId.get(binding.connector)!.details(binding, canRebind),
        ...(reason && { failure: { kind: "broken", reason, failedAt: binding.lastErrorAt } }),
      };
    }
    return out;
  }
  const editorView = async (binding: LiveBindingRow, viewerOwner: string) => (await editorViews([binding], viewerOwner))[binding.dataSourceId]!;

  async function requireBinding(c: Context<AppBindings>) {
    const reportId = c.req.param("reportId")!;
    const dataSourceId = c.req.param("dataSourceId")!;
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;
    const binding = await getLiveBinding(db, reportId, dataSourceId);
    const connector = binding && byId.get(binding.connector);
    if (!connector) return c.json(NOT_BOUND, 404);
    return { ...auth, reportId, dataSourceId, binding, connector };
  }

  /** Refresh and preview spend the binding owner's access: only while they still edit the report. */
  async function requireReadable(c: Context<AppBindings>) {
    const bound = await requireBinding(c);
    if (bound instanceof Response) return bound;
    const { binding, connector, workspaceId, dataSourceId } = bound;
    const refusal = connector.refuse?.(binding);
    if (refusal) return refused(c, refusal);
    if (await ownerStillEdits(binding, workspaceId)) return bound;
    await recordLiveBindingError(db, binding.reportId, dataSourceId, "not_editor", nowFn());
    return c.json({ error: connector.backend.ownerCannotEditMessage, code: "not_editor" }, 409);
  }

  app.get(LIST, async (c) => {
    const reportId = c.req.param("reportId");
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const principal = c.get("principal")!;
    const viewerOwner = credentialOwner(principal);
    const bindings = (await listLiveBindings(db, reportId)).filter((b) => byId.has(b.connector));
    if (allows(scope.access, "edit") && viewerOwner) return c.json({ bindings: await editorViews(bindings, viewerOwner) });

    const report = await db.selectFrom("reports").select("json").where("id", "=", reportId).executeTakeFirst();
    const ids = report ? dataSourceIdsOf(report.json) : new Set<string>();
    return c.json({ bindings: Object.fromEntries(bindings.filter((b) => ids.has(b.dataSourceId)).map((b) => [b.dataSourceId, viewerView(b)])) });
  });

  app.post(LIST, async (c) => {
    const body = await readBody(c);
    if (!body) return c.json(BAD_BODY, 400);
    const reportId = c.req.param("reportId");
    const dataSourceId = typeof body.dataSourceId === "string" ? body.dataSourceId : "";
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;
    const connector = typeof body.connector === "string" ? byId.get(body.connector) : undefined;
    if (!connector) return c.json(NOT_SET_UP, 404);
    const { freshnessSeconds } = body;
    if (freshnessSeconds !== undefined && !isLiveFreshnessChoice(freshnessSeconds)) return c.json(BAD_FRESHNESS, 400);

    const existing = await getLiveBinding(db, reportId, dataSourceId);
    const read = await connector.readTarget(body, auth.owner);
    if ("refusal" in read) return refused(c, read.refusal);
    if (await heldByAnother(existing, auth.owner, auth.workspaceId)) return forbidden(c, connector);

    const change = { workspaceId: auth.workspaceId, reportId, dataSourceId, person: auth.owner, manage: auth.manage, fits: (ds: DataSource) => ds.kind === connector.id };
    await keeperToChange(db, change);
    const { connectionId, target, keep } = read;
    try {
      const { target: learned, ...described } = await connector.describe({ connectionId, credentialOwner: auth.owner, target });
      if (described.fields.length === 0) return c.json({ error: "That table has no columns QueryCast can chart.", code: "no_columns" }, 400);
      const binding = await connectSource(db, change, async (trx, keeper) => {
        if (await heldByAnother(await getLiveBinding(trx, reportId, dataSourceId), auth.owner, auth.workspaceId, trx)) return "held" as const;
        const bound = await upsertLiveBinding(
          trx,
          {
            reportId: keeper,
            dataSourceId,
            connector: connector.id,
            connectionId,
            credentialOwner: auth.owner,
            target: { ...target, ...learned },
            ...(keep && { keep }),
            ...(freshnessSeconds !== undefined && { freshnessSeconds }),
          },
          nowFn(),
        );
        await setOwner(trx, keeper, auth.owner);
        return bound;
      });
      if (binding === "held") return forbidden(c, connector);
      if (!binding) return c.json(NOT_FOUND, 404);
      return c.json({ binding: await editorView(binding, auth.owner), ...described });
    } catch (error) {
      if (error instanceof SavedSourceRefusal) throw error;
      return connector.failure(c, error, "bind");
    }
  });

  app.patch(ONE, async (c) => {
    const bound = await requireBinding(c);
    if (bound instanceof Response) return bound;
    const { connector, owner, dataSourceId } = bound;
    const body = await readBody(c);
    if (!body) return c.json(BAD_BODY, 400);
    const { freshnessSeconds } = body;
    if (freshnessSeconds !== undefined && !isLiveFreshnessChoice(freshnessSeconds)) return c.json(BAD_FRESHNESS, 400);
    const updated = await changeSource(db, { ...bound, person: owner, fits: isLiveSource }, async (trx, keeper) => {
      const binding = await getLiveBinding(trx, keeper, dataSourceId);
      if (binding?.connector !== connector.id) return null;
      const change = connector.readChange?.(body, binding) ?? null;
      if (change && "refusal" in change) return refused(c, change.refusal);
      if (freshnessSeconds === undefined && !change) return c.json({ error: "Send at least one setting to update." }, 400);
      // Live runs every view's queries on the owner's account or database: only they may switch it on.
      const goesLive = freshnessSeconds === 0 && binding.freshnessSeconds !== 0;
      if ((goesLive || change?.ownerOnly) && binding.credentialOwner !== owner) return forbidden(c, connector);
      return changeLiveBinding(
        trx,
        keeper,
        dataSourceId,
        { ...(freshnessSeconds !== undefined && { freshnessSeconds }), ...(change && { target: change.target, startsRevision: change.startsRevision }) },
        nowFn(),
      );
    });
    if (updated instanceof Response) return updated;
    if (!updated) return c.json(NOT_BOUND, 404);
    return c.json({ binding: await editorView(updated, owner) });
  });

  app.post(`${ONE}/refresh`, async (c) => {
    const bound = await requireReadable(c);
    if (bound instanceof Response) return bound;
    const { binding, connector, owner, dataSourceId } = bound;
    const { reportId } = binding;
    // It starts every report's charts over and may find other columns, so it counts as a change.
    const change = { ...bound, person: owner, fits: isLiveSource };
    await keeperToChange(db, change);
    try {
      const { target, ...described } = await connector.describe(binding);
      const updated = await changeSource(db, change, async (trx, keeper) => {
        const current = await getLiveBinding(trx, keeper, dataSourceId);
        // Connected to something else while the table was read: what was learned isn't about that.
        if (current && !sameValue(connectedTo(current), connectedTo(binding))) return "changed" as const;
        return changeLiveBinding(trx, keeper, dataSourceId, { ...(target && { target }), startsRevision: true, synced: true }, nowFn());
      });
      if (updated === "changed") return c.json({ error: "This data source was changed while it was refreshing. Try again.", code: "changed" }, 409);
      if (!updated) return c.json(NOT_BOUND, 404);
      return c.json({ binding: await editorView(updated, owner), ...described });
    } catch (error) {
      if (error instanceof SavedSourceRefusal) throw error;
      const reason = connector.backend.brokenReason(error);
      if (reason) await recordLiveBindingError(db, reportId, dataSourceId, reason, nowFn()).catch(() => undefined);
      return connector.failure(c, error, "refresh");
    }
  });

  app.post(`${ONE}/preview`, async (c) => {
    const bound = await requireReadable(c);
    if (bound instanceof Response) return bound;
    try {
      return c.json(await bound.connector.preview(bound.binding));
    } catch (error) {
      return bound.connector.failure(c, error, "preview");
    }
  });

  return app;
}
