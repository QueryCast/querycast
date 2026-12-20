/**
 * A report the principal cannot see answers as a missing one. Rename, duplicate and delete need the owner's powers, and
 * a save that changes the name counts as a rename. File routes carry no bytes: those go through signed URLs.
 */

import { Hono, type Context } from "hono";
import { parseReport } from "../../src/document/serialize";
import type { Report } from "../../src/document/types";
import { isRemoved } from "../abuse";
import { allows } from "../access";
import { DEFAULT_REPORT_REQUEST_LIMITS, DEFAULT_SHARE_REQUEST_LIMITS, type AppBindings, type AppDeps } from "../app";
import { clientKey } from "../auth";
import { SHA256_PATTERN } from "../blobs/blobStore";
import { bindingsOfReport, brokenSourceCounts, foreignRebindAttempt, isPublicSheet } from "../bindings/store";
import { sharedWith } from "../links/grants";
import { LimitExceeded, createLimits } from "../limits";
import { createQueryRequestLimiter, type QueryRequestLimiter } from "../live/requestLimit";
import { createReportReadCache, type ReportReadCache } from "../reports/readCache";
import { WorkspaceGone, createReportStore } from "../reports/store";
import { createVersionStore } from "../reports/versions";
import { FORBIDDEN, createGuard, type Scope } from "./guard";
import { bindingsView, REBIND_FORBIDDEN } from "./bindings";
import { credentialOwner, googleConnectEnabled } from "./google";

async function readReportBody(c: Context): Promise<{ ok: true; report: Report } | { ok: false; error: string }> {
  const parsed = parseReport(await c.req.text());
  return parsed.ok ? parsed : { ok: false, error: parsed.error };
}

const NOT_FOUND = { error: "Report not found" } as const;
const VERSION_NOT_FOUND = { error: "This version no longer exists." } as const;
const RENAME_FORBIDDEN = "Only the report's owner can rename it";
const NO_COPY = { error: "This report was taken down, so it can't be copied." } as const;
const NO_WORKSPACE = "You have no workspace of your own on this server to save a copy into.";
const RATE_LIMITED_MESSAGE = "Too many requests right now. Please wait a moment and try again.";

const byOf = (c: Context<AppBindings>): string | null => {
  const principal = c.get("principal");
  return principal?.kind === "user" ? principal.userId : null;
};

export function reportRoutes(
  deps: AppDeps,
  limiters?: { report: QueryRequestLimiter; share: QueryRequestLimiter },
  readCache: ReportReadCache = createReportReadCache(),
): Hono<AppBindings> {
  const { db, log, blobs } = deps;
  const nowFn = deps.now ?? (() => new Date());
  const guard = createGuard(deps);
  const proxyHeader = deps.settings.baseUrl ? (deps.settings.clientIpHeader ?? "x-forwarded-for") : null;
  const reportLimiter = limiters?.report ?? createQueryRequestLimiter(DEFAULT_REPORT_REQUEST_LIMITS, () => nowFn().getTime());
  const shareLimiter = limiters?.share ?? createQueryRequestLimiter(DEFAULT_SHARE_REQUEST_LIMITS, () => nowFn().getTime());
  const storeIn = (workspaceId: string) => createReportStore(db, { blobs, workspaceId });
  const limits = createLimits(db, deps.settings, deps.extensions, nowFn);
  const versionsIn = (workspaceId: string) =>
    createVersionStore(db, {
      workspaceId,
      now: nowFn,
      maxBlobBytes: async () => (await limits.limits(workspaceId)).storageBytes,
    });
  const guardedIn = async (workspaceId: string, opts?: { newReport?: boolean }) =>
    createReportStore(db, { blobs, workspaceId, guard: await limits.guardFor(workspaceId, opts) });

  function admit(c: Context<AppBindings>, opts?: { saveShape?: boolean }): (() => void) | Response {
    const principal = c.get("principal");
    if (!principal) return () => {};
    const ip = clientKey(c, proxyHeader);
    const result =
      principal.kind === "user"
        ? reportLimiter.acquire(`user:${principal.userId}`)
        : shareLimiter.acquire(principal.kind === "share-link" ? `share:${principal.linkId}:${ip}` : `implicit:${ip}`);
    if (result.ok) return result.release;
    c.header("cache-control", "no-store");
    c.header("retry-after", String(result.retryAfterSeconds));
    return opts?.saveShape
      ? c.json({ ok: false, reason: "error", error: RATE_LIMITED_MESSAGE }, 429)
      : c.json({ error: RATE_LIMITED_MESSAGE }, 429);
  }
  const app = new Hono<AppBindings>();
  // `ok` and `reason` let a save show it like any failed save; `limit` lets everything else show `error` as it is.
  app.onError((err, c) => {
    if (err instanceof LimitExceeded) return c.json({ ok: false, reason: "error", ...err.refusal.body }, err.refusal.status);
    if (err instanceof WorkspaceGone) return c.json(NOT_FOUND, 404);
    throw err;
  });

  /** Beyond edit access: a rename needs management, and nobody but its owner retargets a bound source. */
  async function refuseSave(c: Context<AppBindings>, scope: Scope, id: string, baseRev: number, report: Report): Promise<string | null> {
    const owner = credentialOwner(c.get("principal"));
    const foreignBindings = (await bindingsOfReport(db, id)).filter((b) => !isPublicSheet(b) && b.credentialUserId !== owner);
    if (allows(scope.access, "manage") && foreignBindings.length === 0) return null;
    // A stale save is left to conflict as usual: a rename or rebind bumps `rev`.
    const current =
      foreignBindings.length > 0
        ? await db.selectFrom("reports").select(["name", "rev", "json"]).where("id", "=", id).executeTakeFirst()
        : await db.selectFrom("reports").select(["name", "rev"]).where("id", "=", id).executeTakeFirst();
    if (!current || Number(current.rev) !== baseRev) return null;
    if (!allows(scope.access, "manage") && current.name !== report.name) return RENAME_FORBIDDEN;
    if (foreignBindings.length > 0 && "json" in current && typeof current.json === "string") {
      const parsedCurrent = parseReport(current.json);
      if (foreignRebindAttempt(parsedCurrent.ok ? parsedCurrent.report : null, report, foreignBindings)) return REBIND_FORBIDDEN;
    }
    return null;
  }

  /** Only the credential owner is told: nobody sees another person's broken sources. */
  async function withBrokenSources<T extends { id: string }>(c: Context<AppBindings>, list: T[]): Promise<(T & { brokenSources?: number })[]> {
    const owner = credentialOwner(c.get("principal"));
    if (!owner || list.length === 0 || !googleConnectEnabled(deps)) return list;
    const counts = await brokenSourceCounts(db, owner);
    if (counts.size === 0) return list;
    return list.map((report) => {
      const broken = counts.get(report.id);
      return broken ? { ...report, brokenSources: broken } : report;
    });
  }

  app.get("/api/reports", async (c) => {
    const scope = await guard.workspace(c);
    if (!scope || !allows(scope.access, "view")) return c.json(FORBIDDEN, 403);
    return c.json(await withBrokenSources(c, await storeIn(scope.workspaceId).list()));
  });

  app.post("/api/reports", async (c) => {
    const release = admit(c);
    if (release instanceof Response) return release;
    try {
      const scope = await guard.workspace(c);
      if (!scope || !allows(scope.access, "edit")) return c.json(FORBIDDEN, 403);
      const body = await readReportBody(c);
      if (!body.ok) return c.json({ error: body.error }, 400);
      const full = await limits.refuseNewReport(scope.workspaceId);
      if (full) return c.json(full.body, full.status);
      const created = await (await guardedIn(scope.workspaceId, { newReport: true })).create(body.report);
      log.debug(`created report ${created.id}`);
      return c.json({ ...created, access: scope.access }, 201);
    } finally {
      release();
    }
  });

  app.get("/api/reports/:id", async (c) => {
    const release = admit(c);
    if (release instanceof Response) return release;
    try {
      const id = c.req.param("id");
      const scope = await guard.report(c, id);
      if (!scope) return c.json(NOT_FOUND, 404);
      const editor = allows(scope.access, "edit");
      const loaded = await readCache.load(scope.workspaceId, id, !editor, storeIn(scope.workspaceId));
      if (!loaded) return c.json(NOT_FOUND, 404);
      const bindings = await bindingsView(deps, loaded.summary.id, c.get("principal"), { editor });
      const envelope = JSON.stringify({ ...loaded.summary, access: scope.access, bindings });
      return c.body(`${envelope.slice(0, -1)},"report":${loaded.reportJson}}`, 200, { "content-type": "application/json; charset=UTF-8" });
    } finally {
      release();
    }
  });

  app.put("/api/reports/:id", async (c) => {
    const release = admit(c, { saveShape: true });
    if (release instanceof Response) return release;
    try {
      const baseRev = Number(c.req.query("baseRev"));
      if (!Number.isInteger(baseRev)) return c.json({ ok: false, reason: "error", error: "baseRev must be an integer" }, 400);
      const body = await readReportBody(c);
      if (!body.ok) return c.json({ ok: false, reason: "error", error: body.error }, 400);
      const id = c.req.param("id");
      const scope = await guard.report(c, id);
      if (!scope) return c.json({ ok: false, reason: "not-found" }, 404);
      if (!allows(scope.access, "edit")) return c.json({ ok: false, reason: "error", error: FORBIDDEN.error }, 403);
      const refused = await refuseSave(c, scope, id, baseRev, body.report);
      if (refused) return c.json({ ok: false, reason: "error", error: refused }, 403);
      const result = await (await guardedIn(scope.workspaceId)).save(id, body.report, baseRev, byOf(c));
      if (result.ok) {
        await versionsIn(scope.workspaceId).recordEdit(result.summary.id).catch((err) => log.error(`version row for ${result.summary.id}: ${String(err)}`));
        return c.json(result);
      }
      return c.json(result, result.reason === "conflict" ? 409 : result.reason === "not-found" ? 404 : 500);
    } finally {
      release();
    }
  });

  // Sent with `navigator.sendBeacon`, so it takes no body and answers nothing.
  app.post("/api/reports/:id/close", async (c) => {
    const id = c.req.param("id");
    const scope = await guard.report(c, id);
    if (scope && allows(scope.access, "edit")) {
      await versionsIn(scope.workspaceId).recordClose(id).catch((err) => log.error(`close version for ${id}: ${String(err)}`));
    }
    return c.body(null, 204);
  });

  app.get("/api/reports/:id/versions", async (c) => {
    const release = admit(c);
    if (release instanceof Response) return release;
    try {
      const id = c.req.param("id");
      const scope = await guard.report(c, id);
      if (!scope) return c.json(NOT_FOUND, 404);
      if (!allows(scope.access, "edit")) return c.json(FORBIDDEN, 403);
      const current = await storeIn(scope.workspaceId).summary(id);
      if (!current) return c.json(NOT_FOUND, 404);
      return c.json({ currentRev: current.rev, versions: await versionsIn(scope.workspaceId).summaries(id) });
    } finally {
      release();
    }
  });

  app.get("/api/reports/:id/versions/:versionId", async (c) => {
    const release = admit(c);
    if (release instanceof Response) return release;
    try {
      const id = c.req.param("id");
      const scope = await guard.report(c, id);
      if (!scope) return c.json(NOT_FOUND, 404);
      if (!allows(scope.access, "edit")) return c.json(FORBIDDEN, 403);
      const current = await storeIn(scope.workspaceId).summary(id);
      const found = current && (await versionsIn(scope.workspaceId).get(id, c.req.param("versionId")));
      if (!current || !found) return c.json(VERSION_NOT_FOUND, 404);
      const { json, ...version } = found;
      const parsed = parseReport(json);
      if (!parsed.ok) return c.json({ error: parsed.error }, 500);
      const bindings = await bindingsView(deps, id, c.get("principal"), { editor: true });
      return c.json({ ...current, report: { ...parsed.report, id }, access: scope.access, bindings, version });
    } finally {
      release();
    }
  });

  // Keeps the report's current name: renaming is the owner's, and a restore is about the content.
  app.post("/api/reports/:id/versions/:versionId/restore", async (c) => {
    const release = admit(c, { saveShape: true });
    if (release instanceof Response) return release;
    try {
      const baseRev = Number(c.req.query("baseRev"));
      if (!Number.isInteger(baseRev)) return c.json({ ok: false, reason: "error", error: "baseRev must be an integer" }, 400);
      const id = c.req.param("id");
      const scope = await guard.report(c, id);
      if (!scope) return c.json({ ok: false, reason: "not-found" }, 404);
      if (!allows(scope.access, "edit")) return c.json({ ok: false, reason: "error", error: FORBIDDEN.error }, 403);
      const versions = versionsIn(scope.workspaceId);
      const current = await db.selectFrom("reports").select("name").where("id", "=", id).executeTakeFirst();
      const found = current && (await versions.get(id, c.req.param("versionId")));
      if (!current || !found) return c.json({ ok: false, reason: "error", error: VERSION_NOT_FOUND.error }, 404);
      const parsed = parseReport(found.json);
      if (!parsed.ok) return c.json({ ok: false, reason: "error", error: parsed.error }, 500);
      const report = { ...parsed.report, name: current.name };
      const refused = await refuseSave(c, scope, id, baseRev, report);
      if (refused) return c.json({ ok: false, reason: "error", error: refused }, 403);
      await versions.recordBeforeRestore(id);
      const result = await (await guardedIn(scope.workspaceId)).save(id, report, baseRev, byOf(c), { restore: true });
      if (!result.ok) return c.json(result, result.reason === "conflict" ? 409 : result.reason === "not-found" ? 404 : 500);
      await versions.recordRestore(id).catch((err) => log.error(`restore version for ${id}: ${String(err)}`));
      log.debug(`restored report ${id} to version ${found.id}`);
      return c.json(result);
    } finally {
      release();
    }
  });

  app.patch("/api/reports/:id", async (c) => {
    const release = admit(c);
    if (release instanceof Response) return release;
    try {
      const body = await c.req.json<{ name?: unknown }>().catch(() => null);
      if (!body || typeof body.name !== "string") return c.json({ error: "name must be a string" }, 400);
      const scope = await guard.report(c, c.req.param("id"));
      if (!scope) return c.json(NOT_FOUND, 404);
      if (!allows(scope.access, "manage")) return c.json(FORBIDDEN, 403);
      const summary = await (await guardedIn(scope.workspaceId)).rename(c.req.param("id"), body.name);
      return summary ? c.json(summary) : c.json(NOT_FOUND, 404);
    } finally {
      release();
    }
  });

  app.post("/api/reports/:id/duplicate", async (c) => {
    const release = admit(c);
    if (release instanceof Response) return release;
    try {
      const scope = await guard.report(c, c.req.param("id"));
      if (!scope) return c.json(NOT_FOUND, 404);
      if (!allows(scope.access, "manage")) return c.json(FORBIDDEN, 403);
      if (await isRemoved(db, scope.workspaceId, c.req.param("id"))) return c.json(NO_COPY, 403);
      const full = await limits.refuseNewReport(scope.workspaceId);
      if (full) return c.json(full.body, full.status);
      const summary = await (await guardedIn(scope.workspaceId, { newReport: true })).duplicate(c.req.param("id"));
      return summary ? c.json(summary, 201) : c.json(NOT_FOUND, 404);
    } finally {
      release();
    }
  });

  // Into the workspace they act in, which must be theirs to edit: an edit-link outsider or a view link has none.
  app.post("/api/reports/:id/copy", async (c) => {
    const release = admit(c);
    if (release instanceof Response) return release;
    try {
      const id = c.req.param("id");
      const source = await guard.report(c, id);
      if (!source) return c.json(NOT_FOUND, 404);
      if (await isRemoved(db, source.workspaceId, id)) return c.json(NO_COPY, 403);
      const target = await guard.workspace(c);
      if (!target || !allows(target.access, "edit")) return c.json({ error: NO_WORKSPACE }, 403);
      const refused =
        (await limits.refuseNewReport(target.workspaceId)) ??
        (await limits.refuseStorage(target.workspaceId, await limits.bytesToCopy(source.workspaceId, id, target.workspaceId)));
      if (refused) return c.json(refused.body, refused.status);
      const summary = await (await guardedIn(target.workspaceId, { newReport: true })).copyFrom(source.workspaceId, id, byOf(c));
      if (!summary) return c.json(NOT_FOUND, 404);
      log.debug(`copied report ${id} to ${summary.id}`);
      return c.json(summary, 201);
    } finally {
      release();
    }
  });

  app.get("/api/shared-reports", async (c) => {
    const principal = c.get("principal");
    return c.json(principal?.kind === "user" ? await withBrokenSources(c, await sharedWith(db, principal.userId, nowFn())) : []);
  });

  app.delete("/api/reports/:id", async (c) => {
    const scope = await guard.report(c, c.req.param("id"));
    if (!scope) return c.body(null, 204);
    if (!allows(scope.access, "manage")) return c.json(FORBIDDEN, 403);
    await storeIn(scope.workspaceId).delete(c.req.param("id"));
    return c.body(null, 204);
  });

  app.get("/api/reports/:id/files", async (c) => {
    const scope = await guard.report(c, c.req.param("id"));
    return c.json(scope ? await storeIn(scope.workspaceId).listFiles(c.req.param("id")) : []);
  });

  app.put("/api/reports/:id/files/:fileId", async (c) => {
    const body = await c.req.json<{ sha256?: unknown; name?: unknown; type?: unknown }>().catch(() => null);
    if (!body || typeof body.sha256 !== "string" || !SHA256_PATTERN.test(body.sha256) || typeof body.name !== "string") {
      return c.json({ error: "Expected { sha256, name, type }" }, 400);
    }
    const scope = await guard.report(c, c.req.param("id"));
    if (!scope) return c.json(NOT_FOUND, 404);
    if (!allows(scope.access, "edit")) return c.json(FORBIDDEN, 403);
    const result = await (await guardedIn(scope.workspaceId)).putFile(c.req.param("id"), c.req.param("fileId"), {
      name: body.name,
      type: typeof body.type === "string" ? body.type : "",
      sha256: body.sha256,
    }, byOf(c), { grantee: !allows(scope.access, "manage") });
    if (result === "no-report") return c.json(NOT_FOUND, 404);
    if (result === "no-blob") return c.json({ error: "The file's bytes were not uploaded" }, 409);
    return c.body(null, 204);
  });

  app.get("/api/reports/:id/files/:fileId", async (c) => {
    const scope = await guard.report(c, c.req.param("id"));
    const file = scope && (await storeIn(scope.workspaceId).getFile(c.req.param("id"), c.req.param("fileId")));
    const blobScope = scope && file && (await guard.blob(c, file.sha256, { reportId: c.req.param("id"), workspaceId: scope.workspaceId }));
    if (!scope || !file || !blobScope || !(await blobs.head({ workspaceId: scope.workspaceId, sha256: file.sha256 }))) {
      return c.json({ error: "File not found" }, 404);
    }
    const download = await blobs.signDownload({ workspaceId: scope.workspaceId, sha256: file.sha256 });
    return c.json({ ...file, download });
  });

  app.delete("/api/reports/:id/files/:fileId", async (c) => {
    const scope = await guard.report(c, c.req.param("id"));
    if (!scope) return c.body(null, 204);
    if (!allows(scope.access, "edit")) return c.json(FORBIDDEN, 403);
    await storeIn(scope.workspaceId).deleteFile(c.req.param("id"), c.req.param("fileId"));
    return c.body(null, 204);
  });

  return app;
}
