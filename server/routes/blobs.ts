/**
 * A route that names a report acts in that report's workspace, so a grantee stores and reads bytes where the report
 * lives. `exists` is a hint: bytes are only safe once registered, so a client whose registration answers 409 uploads
 * again.
 */

import { Hono } from "hono";
import { allows } from "../access";
import type { AppBindings, AppDeps } from "../app";
import { SHA256_PATTERN } from "../blobs/blobStore";
import { createLimits } from "../limits";
import { FORBIDDEN, createGuard } from "./guard";

export function blobRoutes(deps: AppDeps): Hono<AppBindings> {
  const { blobs, db, settings } = deps;
  const guard = createGuard(deps);
  const limits = createLimits(db, settings, deps.extensions, deps.now);
  const app = new Hono<AppBindings>();

  app.post("/api/blobs/uploads", async (c) => {
    const body = await c.req.json<{ sha256?: unknown; size?: unknown; reportId?: unknown }>().catch(() => null);
    const size = body?.size;
    if (!body || typeof body.sha256 !== "string" || !SHA256_PATTERN.test(body.sha256) || typeof size !== "number" || !Number.isInteger(size) || size < 0) {
      return c.json({ error: "Expected { sha256, size }" }, 400);
    }
    const { reportId } = body;
    if (reportId !== undefined && typeof reportId !== "string") return c.json({ error: "reportId must be a string" }, 400);
    const scope = reportId === undefined ? await guard.workspace(c) : await guard.report(c, reportId);
    if (!scope || !allows(scope.access, "edit")) return c.json(FORBIDDEN, 403);
    const tooBig = await limits.refuseUploadSize(scope.workspaceId, size);
    if (tooBig) return c.json(tooBig.body, tooBig.status);
    const key = { workspaceId: scope.workspaceId, sha256: body.sha256 };
    const stored = await blobs.head(key);
    const noRoom = await limits.reserveUpload(scope.workspaceId, body.sha256, stored?.size ?? size);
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
