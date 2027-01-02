/**
 * A route that names a report acts in that report's workspace, so a grantee stores and reads bytes where the report
 * lives. `exists` is a hint: bytes are only safe once registered, so a client whose registration answers 409 uploads
 * again.
 */

import { Hono } from "hono";
import { allows } from "../access";
import type { AppBindings, AppDeps } from "../app";
import { clientKey } from "../auth";
import { SHA256_PATTERN } from "../blobs/blobStore";
import { BlobDeleting, createLimits, isBlobDeleting } from "../limits";
import { FORBIDDEN, createGuard } from "./guard";

const UPLOAD_RATE_WINDOW_MS = 60_000;
const UPLOAD_RATE_MAX = 60;

export function blobRoutes(deps: AppDeps): Hono<AppBindings> {
  const { blobs, db, settings } = deps;
  const now = deps.now ?? (() => new Date());
  const proxyHeader = settings.baseUrl ? (settings.clientIpHeader ?? "x-forwarded-for") : null;
  const guard = createGuard(deps);
  const limits = createLimits(db, settings, deps.extensions, now);
  const app = new Hono<AppBindings>();

  const uploadHits = new Map<string, number[]>();
  function allowUploadRequest(callerKey: string): number | null {
    const t = now().getTime();
    const recent = (uploadHits.get(callerKey) ?? []).filter((ts) => t - ts < UPLOAD_RATE_WINDOW_MS);
    if (recent.length >= UPLOAD_RATE_MAX) {
      uploadHits.set(callerKey, recent);
      return Math.max(1, Math.ceil((recent[0]! + UPLOAD_RATE_WINDOW_MS - t) / 1000));
    }
    recent.push(t);
    uploadHits.set(callerKey, recent);
    if (uploadHits.size > 5_000) {
      for (const [key, timestamps] of uploadHits) {
        if (timestamps.every((ts) => t - ts >= UPLOAD_RATE_WINDOW_MS)) uploadHits.delete(key);
      }
    }
    return null;
  }

  app.post("/api/blobs/uploads", async (c) => {
    const body = await c.req.json<{ sha256?: unknown; size?: unknown; reportId?: unknown }>().catch(() => null);
    const size = body?.size;
    if (!body || typeof body.sha256 !== "string" || !SHA256_PATTERN.test(body.sha256) || typeof size !== "number" || !Number.isInteger(size) || size <= 0) {
      return c.json({ error: "Expected { sha256, size }" }, 400);
    }
    const { reportId } = body;
    if (reportId !== undefined && typeof reportId !== "string") return c.json({ error: "reportId must be a string" }, 400);
    const scope = reportId === undefined ? await guard.workspace(c) : await guard.report(c, reportId);
    if (!scope || !allows(scope.access, "edit")) return c.json(FORBIDDEN, 403);
    const principal = c.get("principal");
    const callerKey = principal?.kind === "user" ? `user:${principal.userId}` : `ip:${clientKey(c, proxyHeader)}`;
    const retryAfter = allowUploadRequest(callerKey);
    if (retryAfter !== null) {
      c.header("retry-after", String(retryAfter));
      return c.json({ error: "Too many upload requests. Wait a moment and try again." }, 429);
    }
    const tooBig = await limits.refuseUploadSize(scope.workspaceId, size);
    if (tooBig) return c.json(tooBig.body, tooBig.status);
    if (await isBlobDeleting(db, scope.workspaceId, body.sha256, now)) {
      return c.json({ error: "This file is being cleaned up. Try again in a moment." }, 409);
    }
    const key = { workspaceId: scope.workspaceId, sha256: body.sha256 };
    const stored = await blobs.head(key);
    let noRoom;
    try {
      noRoom = await limits.reserveUpload(scope.workspaceId, body.sha256, stored?.size ?? size);
    } catch (error) {
      if (error instanceof BlobDeleting) return c.json({ error: "This file is being cleaned up. Try again in a moment." }, 409);
      throw error;
    }
    if (noRoom) return c.json(noRoom.body, noRoom.status);
    if (stored) {
      // The caller is about to rely on these bytes: an old blob must not be collected before it registers them.
      await blobs.touch(key);
      return c.json({ exists: true });
    }
    return c.json({ exists: false, ...(await blobs.signUpload(key, { size })) });
  });

  app.get("/api/blobs/:sha256", async (c) => {
    const sha256 = c.req.param("sha256");
    if (!SHA256_PATTERN.test(sha256)) return c.json({ error: "Not a sha256" }, 400);
    const reportId = c.req.query("report");
    const reportScope = reportId === undefined ? null : await guard.report(c, reportId);
    if (reportId !== undefined && !reportScope) return c.json({ error: "File not found" }, 404);
    const scope = await guard.blob(c, sha256, reportScope ? { reportId: reportId!, workspaceId: reportScope.workspaceId } : undefined);
    const key = scope && { workspaceId: scope.workspaceId, sha256 };
    const info = key && (await blobs.head(key));
    if (!key || !info) return c.json({ error: "File not found" }, 404);
    return c.json({ size: info.size, ...(await blobs.signDownload(key)) });
  });

  return app;
}
