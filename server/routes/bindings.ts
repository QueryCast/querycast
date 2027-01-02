/**
 * Binding a private sheet always uses the signed-in user's own credential: the request names the file and range, never
 * whose credential. A public sheet is read without one, so any editor may bind or refresh it. Mutating routes need the app's own `Origin` and `X-Requested-With`, since they spend a credential.
 */

import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { isFreshnessChoice, isRefreshReason, FRESHNESS_CHOICES, reasonMessage, reasonStatus, type BrokenReason, type RefreshReason } from "../../src/data/refreshRules";
import type { DataSource } from "../../src/document/types";
import { allows, type Principal } from "../access";
import type { AppBindings, AppDeps } from "../app";
import type { BlobStore, SignedRequest } from "../blobs/blobStore";
import { createBigQueryRateLimiter } from "../bigquery/rateLimit";
import { PUBLIC_SHEET, bindingFor, bindsTo, isSameBinding, brokenReasonOf, isPublicSheet, liveBindingsOfReport, deleteBinding, refreshDue, retryAfter, setFreshness, saveBinding, type Binding } from "../bindings/store";
import { triggerOf, type Refresher, type RefreshResult, type StartResult } from "../bindings/refresh";
import type { Db } from "../db/schema";
import { createCredentials, SERVER_CREDENTIAL_OWNER } from "../google/credentials";
import { readPublicSheetTarget, readSheetTarget } from "../google/sheetTarget";
import { viewerHash } from "../reports/forViewer";
import { createGuard, FORBIDDEN } from "./guard";
import { changeSaved, changeSource, connectSource, keeperToChange, SavedSourceRefusal, setOwner } from "../sources/saved";
import { credentialOwner, CROSS_SITE, crossSite, googleConnectEnabled } from "./google";

/** `download`: editors only, since a view link never reads a source's rows. */
export type BoundSnapshot = { hash: string; rowCount: number; asOf: string; download?: SignedRequest };
/** `freshnessSeconds`: `null` = manual only. */
export type BoundSourceView = {
  snapshot: BoundSnapshot | null;
  refreshing: boolean;
  freshnessSeconds: number | null;
  canRebind?: boolean;
  owner?: string;
  /** Read without anyone's Google account. */
  public?: true;
  /** Editors only, never viewers or share links. */
  failure?: BoundSourceFailure;
};
/** Share links see this too, so it never carries Google errors. */
export type BindingStatusEntry = { hash: string | null; rowCount: number | null; status: "idle" | "refreshing"; asOf: string | null };

export type BoundSourceFailure =
  | { kind: "temporary"; failedAt: string; retryAfter: string | null; reason?: RefreshReason; limitMb?: number }
  | { kind: "broken"; reason: BrokenReason; failedAt: string | null; limitMb?: number };

export const REBIND_FORBIDDEN = "Only the person whose Google account is connected to this source can change its sheet, tab or range.";
const NOT_SET_UP = { error: "Google connection is not set up on this server" } as const;
const NOT_FOUND = { error: "Report not found" } as const;
/** Per person, across their reports. Adding a sheet makes the server fetch from Google at once. */
const PUBLIC_LIMITS = { bindingPerMin: 60, bindingPerHour: 600, bindingMaxInFlight: 20, viewLinkPerMin: 60, viewLinkPerHour: 600 };
const isSheet = (source: DataSource) => source.kind === "sheets";
const DATA_SOURCE_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** `viewer`: someone who can't edit this report gets a hash only it uses. */
async function snapshotOf(blobs: Pick<BlobStore, "signDownload">, binding: Binding, opts: { viewer?: string } = {}): Promise<BoundSnapshot | null> {
  if (!binding.snapshotHash || !binding.lastCheckedAt) return null;
  return {
    hash: opts.viewer === undefined ? binding.snapshotHash : viewerHash(opts.viewer, binding.snapshotHash),
    rowCount: binding.rowCount ?? 0,
    asOf: binding.lastCheckedAt,
    ...(opts.viewer === undefined && { download: await blobs.signDownload({ workspaceId: binding.workspaceId, sha256: binding.snapshotHash }) }),
  };
}

async function checkRefreshing(
  deps: Pick<AppDeps, "refresher" | "log">,
  binding: Binding,
  at: Date,
  viewer: Principal | undefined,
  asView: boolean,
): Promise<boolean> {
  const locked = Boolean(binding.lockUntil && binding.lockUntil > at.toISOString());
  if (locked || !asView || !viewer || !deps.refresher || !refreshDue(binding, at)) return locked;
  const started = await deps.refresher.start(binding, triggerOf(viewer)).catch((error: unknown) => {
    deps.log.error(`sheet refresh ${binding.id}: starting on view: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  return started?.kind === "started" || started?.kind === "refreshing";
}

export async function ownerNames(db: Db, userIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.filter((id) => id !== SERVER_CREDENTIAL_OWNER))];
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  const users = await db.selectFrom("users").select(["id", "email"]).where("id", "in", ids).execute();
  for (const user of users) if (user.email) names.set(user.id, user.email);
  const missing = ids.filter((id) => !names.has(id));
  if (missing.length > 0) {
    const creds = await db.selectFrom("google_credentials").select(["user_id", "google_email"]).where("user_id", "in", missing).execute();
    for (const cred of creds) if (cred.google_email) names.set(cred.user_id, cred.google_email);
  }
  return names;
}

function failureOf(binding: Binding, credentialBroken: boolean, maxRefreshMb: number): BoundSourceFailure | undefined {
  const reason = brokenReasonOf(binding, credentialBroken);
  if (reason) {
    return { kind: "broken", reason, failedAt: binding.lastFailureAt, ...(reason === "too_large" && { limitMb: maxRefreshMb }) };
  }
  if (binding.failureCount > 0 && binding.lastFailureAt) {
    return {
      kind: "temporary",
      failedAt: binding.lastFailureAt,
      retryAfter: binding.freshnessSeconds === null ? null : retryAfter(binding),
      ...(isRefreshReason(binding.brokenReason) && { reason: binding.brokenReason }),
      ...(binding.brokenReason === "sheet_too_large" && { limitMb: maxRefreshMb }),
    };
  }
  return undefined;
}

/** Without a Google connection the server can't keep private sheets up to date, so it doesn't speak of them as bound. */
async function keptBindings(deps: Pick<AppDeps, "db" | "googleConnect" | "settings">, reportId: string): Promise<Binding[]> {
  const bindings = await liveBindingsOfReport(deps.db, reportId);
  return googleConnectEnabled(deps) ? bindings : bindings.filter(isPublicSheet);
}

function brokenCredentialsOf(db: Db, bindings: readonly Binding[]): Promise<Set<string>> {
  return inactiveCredentials(db, bindings.map((b) => b.credentialUserId));
}

export async function inactiveCredentials(db: Db, userIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Set();
  const rows = await db.selectFrom("google_credentials").select(["user_id", "status"]).where("user_id", "in", ids).execute();
  return new Set(rows.filter((row) => row.status !== "active").map((row) => row.user_id));
}

/**
 * A due binding starts a background refresh and the view answers at once with the snapshot it has; concurrent views
 * refresh once, as the row lock decides. Only signed-in editors are told about failures; viewers only see "Data as of".
 */
export async function bindingsView(
  deps: Pick<AppDeps, "db" | "blobs" | "googleConnect" | "settings" | "now" | "refresher" | "log">,
  reportId: string,
  viewer: Principal | undefined,
  options: { editor?: boolean } = {},
): Promise<Record<string, BoundSourceView>> {
  const at = deps.now?.() ?? new Date();
  const bindings = await keptBindings(deps, reportId);
  const brokenCredentials = await brokenCredentialsOf(deps.db, bindings);
  const editor = Boolean(options.editor && viewer && viewer.kind !== "share-link");
  const maxRefreshMb = deps.settings.maxRefreshMb ?? 50;
  const viewerOwner = credentialOwner(viewer);
  const isForeign = (b: Binding) => Boolean(viewerOwner && !isPublicSheet(b) && b.credentialUserId !== viewerOwner);
  const foreignIds = bindings.filter(isForeign).map((b) => b.credentialUserId);
  const owners = foreignIds.length > 0 ? await ownerNames(deps.db, foreignIds) : new Map<string, string>();
  const view: Record<string, BoundSourceView> = {};
  for (const binding of bindings) {
    const credentialBroken = brokenCredentials.has(binding.credentialUserId);
    const refreshing = await checkRefreshing(deps, binding, at, viewer, !credentialBroken);
    const foreign = isForeign(binding);
    const owner = foreign ? owners.get(binding.credentialUserId) : undefined;
    const failure = editor && !refreshing ? failureOf(binding, credentialBroken, maxRefreshMb) : undefined;
    view[binding.dataSourceId] = {
      snapshot: await snapshotOf(deps.blobs, binding, editor ? {} : { viewer: reportId }),
      refreshing,
      freshnessSeconds: binding.freshnessSeconds,
      ...(isPublicSheet(binding) && { public: true }),
      ...(foreign && { canRebind: false, ...(owner && { owner }) }),
      ...(failure && { failure }),
    };
  }
  return view;
}

function readFreshness(body: unknown): { freshnessSeconds: number | null } | string {
  const value = (body as { freshnessSeconds?: unknown } | null)?.freshnessSeconds;
  if (value === null) return { freshnessSeconds: null };
  if (isFreshnessChoice(value)) return { freshnessSeconds: value };
  return `freshnessSeconds must be one of ${FRESHNESS_CHOICES.join(", ")} or null (manual only)`;
}

type Answer = { status: ContentfulStatusCode; body: Record<string, unknown>; retryAfterSeconds?: number };

/** The raw `reason` goes on the wire; the browser reads its meaning from the same shared reason table. */
function reasonAnswer(reason: RefreshReason, maxRefreshMb: number, options: { broken?: boolean; retryAfterSeconds?: number } = {}): Answer {
  const limit = reason === "too_large" || reason === "sheet_too_large" ? { limitMb: maxRefreshMb } : {};
  const body = { error: reasonMessage(reason, { limitMb: maxRefreshMb }), code: options.broken ? "broken" : reason, reason, ...limit };
  if (options.broken) return { status: 409, body };
  const retryAfterSeconds = reason === "no_capacity" ? 60 : reason === "rate_limited" ? (options.retryAfterSeconds ?? 60) : undefined;
  return { status: reasonStatus(reason), body, ...(retryAfterSeconds && { retryAfterSeconds }) };
}

const CHANGED: Answer = { status: 409, body: { error: "The data source changed while it was refreshing. Try again.", code: "binding_changed" } };

function failureAnswer(result: Extract<RefreshResult, { outcome: "failed" | "rejected" }>, maxRefreshMb: number): Answer {
  if (result.outcome === "failed") return reasonAnswer(result.reason, maxRefreshMb, { retryAfterSeconds: result.retryAfterSeconds });
  if (result.reason === "not_editor") {
    return { status: 409, body: { error: "The Google connection's owner can't edit this report any more, so it can't refresh.", code: "not_editor" } };
  }
  return { ...CHANGED, body: { ...CHANGED.body, code: result.reason } };
}

export function bindingRoutes(deps: AppDeps, refresher: Refresher | null): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  const { db, blobs, settings, googleConnect } = deps;
  const prefix = "/api/reports/:id/bindings/*";
  if (!refresher) {
    app.all(prefix, (c) => c.json(NOT_SET_UP, 404));
    return app;
  }
  const guard = createGuard(deps);
  const credentials = googleConnect && googleConnectEnabled(deps) && createCredentials(db as Db, googleConnect.cipher, deps.now);
  app.onError((error, c) => {
    if (error instanceof SavedSourceRefusal) return c.json({ error: error.wording, code: "shared_data" }, 403);
    throw error;
  });
  const maxRefreshMb = settings.maxRefreshMb ?? 50;
  const nowFn = deps.now ?? (() => new Date());
  const publicLimiter = createBigQueryRateLimiter(PUBLIC_LIMITS, () => nowFn().getTime());
  const asPublicReader = async (c: Context<AppBindings>, owner: string, read: () => Promise<Response>): Promise<Response> => {
    const slot = publicLimiter.acquire({ bindingKey: `owner:${owner}` });
    if (!slot.ok) {
      c.header("retry-after", String(slot.retryAfterSeconds));
      return c.json({ error: "Too many sheets were read at once. Wait a moment and try again.", code: "rate_limited", retryAfterSeconds: slot.retryAfterSeconds }, 429);
    }
    try {
      return await read();
    } finally {
      slot.release();
    }
  };

  app.use(prefix, async (c, next) => {
    if (!c.get("principal")) return c.json({ error: "Unauthorized" }, 401);
    if (c.req.method !== "GET" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
    return next();
  });

  // `?view=1` counts as a view and triggers refresh on view for due bindings.
  app.get("/api/reports/:id/bindings/status", async (c) => {
    c.header("cache-control", "no-store");
    const id = c.req.param("id");
    const scope = await guard.report(c, id);
    if (!scope) return c.json(NOT_FOUND, 404);
    const asView = c.req.query("view") === "1";
    const at = nowFn();
    const viewer = c.get("principal");
    const bindings: Record<string, BindingStatusEntry> = {};
    const all = await keptBindings(deps, id);
    const brokenCredentials = await brokenCredentialsOf(db, all);
    for (const binding of all) {
      const refreshing = await checkRefreshing(deps, binding, at, viewer, asView && !brokenCredentials.has(binding.credentialUserId));
      bindings[binding.dataSourceId] = {
        hash: binding.snapshotHash && !allows(scope.access, "edit") ? viewerHash(id, binding.snapshotHash) : binding.snapshotHash,
        rowCount: binding.rowCount,
        status: refreshing ? "refreshing" : "idle",
        asOf: binding.lastCheckedAt,
      };
    }
    return c.json({ bindings });
  });

  async function editing(c: Context<AppBindings>, reportId: string, dataSourceId: string) {
    if (!DATA_SOURCE_ID.test(dataSourceId)) return c.json({ error: "Not a data source id" }, 400);
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    if (!allows(scope.access, "edit") || !credentialOwner(c.get("principal"))) return c.json(FORBIDDEN, 403);
    return scope;
  }

  async function outcomeOf(started: StartResult, binding: Binding): Promise<Answer> {
    switch (started.kind) {
      case "broken":
        return reasonAnswer(started.reason, maxRefreshMb, { broken: true });
      case "cooldown":
        return {
          status: 429,
          body: { error: `Refreshed less than a minute ago. Try again in ${started.retryAfterSeconds} s.`, code: "cooldown", retryAfterSeconds: started.retryAfterSeconds },
          retryAfterSeconds: started.retryAfterSeconds,
        };
      case "backoff": {
        const answer = reasonAnswer("rate_limited", maxRefreshMb, { retryAfterSeconds: started.retryAfterSeconds });
        return { ...answer, body: { ...answer.body, retryAfterSeconds: started.retryAfterSeconds } };
      }
      case "refreshing":
        if (!started.done) return { status: 202, body: { outcome: "refreshing" } };
    }
    const result = await started.done!;
    if (result.outcome === "failed" || result.outcome === "rejected") return failureAnswer(result, maxRefreshMb);
    const current = await bindingFor(db, binding.reportId, binding.dataSourceId);
    if (!isSameBinding(current, binding)) return CHANGED;
    return { status: 200, body: { outcome: result.outcome, snapshot: await snapshotOf(blobs, current) } };
  }

  const send = (c: Context<AppBindings>, answer: Answer) => {
    if (answer.retryAfterSeconds) c.header("retry-after", String(answer.retryAfterSeconds));
    return c.json(answer.body, answer.status);
  };

  /** The binding stays even if this fails. */
  const firstRefresh = async (c: Context<AppBindings>, binding: Binding | null): Promise<Response> => {
    if (!binding) return send(c, CHANGED);
    const first = await outcomeOf(await refresher.start(binding, triggerOf(c.get("principal")!), { startsCooldown: true }), binding);
    const current = await bindingFor(db, binding.reportId, binding.dataSourceId);
    const snapshot = isSameBinding(current, binding) ? await snapshotOf(blobs, current) : null;
    const { outcome, error, code, reason, limitMb } = first.body as { outcome?: string; error?: string; code?: string; reason?: string; limitMb?: number };
    return c.json({
      snapshot,
      freshnessSeconds: current?.freshnessSeconds ?? null,
      refresh: first.status < 300 ? { ok: true, outcome } : { ok: false, error, code, ...(reason && { reason }), ...(limitMb && { limitMb }) },
    });
  };

  app.put("/api/reports/:id/bindings/:dataSourceId", async (c) => {
    const body = await c.req.json<{ public?: unknown; sheetId?: unknown; tabName?: unknown } | null>().catch(() => null);
    const isPublic = body?.public === true;
    const target = isPublic ? readPublicSheetTarget(body) : readSheetTarget(body);
    if (typeof target === "string") return c.json({ error: target }, 400);
    const id = c.req.param("id");
    const dataSourceId = c.req.param("dataSourceId");
    const scope = await editing(c, id, dataSourceId);
    if (scope instanceof Response) return scope;
    const owner = credentialOwner(c.get("principal"))!;
    // Only the credential owner can repoint a bound source. On `none` both are the shared `"server"`.
    const existing = await bindingFor(db, id, dataSourceId);
    if (existing && !isPublicSheet(existing) && existing.credentialUserId !== owner) return c.json({ error: REBIND_FORBIDDEN, code: "rebind_forbidden" }, 403);
    const principal = c.get("principal")!;
    const by = principal.kind === "user" ? principal.userId : null;
    const change = { workspaceId: scope.workspaceId, reportId: id, dataSourceId, person: owner, manage: allows(scope.access, "manage"), fits: isSheet };
    await keeperToChange(db, change);
    const bind = (credentialUserId: string, and?: (trx: Db, keeper: string) => Promise<void>) =>
      connectSource(db, change, async (trx, keeper) => {
        const current = await bindingFor(trx, id, dataSourceId);
        const to = { workspaceId: scope.workspaceId, reportId: keeper, dataSourceId, credentialUserId, by, ...target };
        const changed = current?.id !== existing?.id || current?.revision !== existing?.revision;
        // Two editors opening the report at once ask for the same sheet: the second joins the first's read.
        if (current && (isPublic || changed) && bindsTo(current, to)) return current;
        if (changed) return null;
        const bound = await saveBinding(trx, to, current, nowFn());
        if (bound) await and?.(trx, keeper);
        return bound;
      });
    if (isPublic) return asPublicReader(c, owner, async () => firstRefresh(c, await bind(PUBLIC_SHEET)));
    if (!credentials) return c.json(NOT_SET_UP, 404);
    const credential = await credentials.get(owner);
    if (!credential) return c.json({ error: reasonMessage("not_connected"), code: "not_connected", reason: "not_connected" }, 409);
    if (credential.status !== "active") return c.json({ error: reasonMessage("credential_broken"), code: "reconnect", reason: "credential_broken" }, 409);
    const { tabName, range } = body as { tabName?: unknown; range?: unknown };
    const bound = await bind(owner, async (trx, keeper) => {
      await setOwner(trx, keeper, owner);
      if (keeper === id || typeof tabName !== "string") return;
      const sheet = { id: target.fileId, published: false, private: true, gid: String(target.range.sheetId), tabName, ...(typeof range === "string" && range && { range }) };
      await changeSaved(trx, keeper, nowFn().toISOString(), (ds) => ({ ...ds, sheet }));
    });
    return firstRefresh(c, bound);
  });

  // Any editor of the report, not only the credential's user.
  app.patch("/api/reports/:id/bindings/:dataSourceId", async (c) => {
    const freshness = readFreshness(await c.req.json().catch(() => null));
    if (typeof freshness === "string") return c.json({ error: freshness }, 400);
    const id = c.req.param("id");
    const dataSourceId = c.req.param("dataSourceId");
    const scope = await editing(c, id, dataSourceId);
    if (scope instanceof Response) return scope;
    const change = { workspaceId: scope.workspaceId, reportId: id, dataSourceId, person: credentialOwner(c.get("principal"))!, manage: allows(scope.access, "manage"), fits: isSheet };
    const changed = await changeSource(db, change, async (trx) => {
      const binding = await bindingFor(trx, id, dataSourceId);
      return binding !== null && setFreshness(trx, binding.id, freshness.freshnessSeconds, nowFn());
    });
    if (!changed) {
      return c.json({ error: "This source is not kept up to date by the server", code: "not_bound" }, 404);
    }
    return c.json(freshness);
  });

  app.delete("/api/reports/:id/bindings/:dataSourceId", async (c) => {
    const id = c.req.param("id");
    const dataSourceId = c.req.param("dataSourceId");
    const scope = await editing(c, id, dataSourceId);
    if (scope instanceof Response) return scope;
    const owner = credentialOwner(c.get("principal"))!;
    const existing = await bindingFor(db, id, dataSourceId);
    // Removing a saved source from a report leaves it connected for the others, and for undo.
    if (existing && existing.reportId !== id) return c.body(null, 204);
    if (existing && !isPublicSheet(existing) && existing.credentialUserId !== owner) return c.json({ error: REBIND_FORBIDDEN, code: "rebind_forbidden" }, 403);
    if (existing && !(await deleteBinding(db, existing)) && (await bindingFor(db, id, dataSourceId))) {
      return c.json({ error: "Someone else changed this data source. Try again.", code: "binding_changed" }, 409);
    }
    return c.body(null, 204);
  });

  app.post("/api/reports/:id/bindings/:dataSourceId/refresh", async (c) => {
    const id = c.req.param("id");
    const dataSourceId = c.req.param("dataSourceId");
    const scope = await editing(c, id, dataSourceId);
    if (scope instanceof Response) return scope;
    const binding = await bindingFor(db, id, dataSourceId);
    if (!binding) return c.json({ error: "This source is not kept up to date by the server", code: "not_bound" }, 404);
    const refresh = async () => send(c, await outcomeOf(await refresher.start(binding, triggerOf(c.get("principal")!), { manual: true }), binding));
    if (isPublicSheet(binding)) return asPublicReader(c, credentialOwner(c.get("principal"))!, refresh);
    return credentials ? refresh() : c.json(NOT_SET_UP, 404);
  });

  return app;
}
