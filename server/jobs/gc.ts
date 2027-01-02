import type { BlobStore } from "../blobs/blobStore";
import { pruneAiRecords } from "../ai/changes";
import { createBlobStore } from "../blobs/selectBlobStore";
import { isReferenced } from "../blobs/refs";
import { pruneExpiredLiveCache } from "../live/cache";
import { dropOrphanBindings } from "../bindings/store";
import { openDatabase, selectDatabase } from "../db";
import { holdWorkspace } from "../db/workspaceLock";
import { dropEmptySaved } from "../sources/saved";
import type { Db } from "../db/schema";
import { DELETING_PATTERN, DELETING_TTL_MS, deletingPendingId } from "../limits";
import { pruneVersions } from "../reports/versions";
import type { Settings } from "../settings";

export const GC_GRACE_MS = 7 * 86400_000;
/** Well past signed upload URL expiry (5 min) and any in-flight upload stream: bytes that never arrived cannot arrive later. */
export const PENDING_UPLOAD_EXPIRY_MS = 24 * 3600_000;

/**
 * References never come from report JSON. Each blob is claimed under its workspace's lock with a short-lived
 * `deleting:` row, then removed from the blob store after the transaction commits so slow S3 I/O never stalls the
 * database while concurrent registrations still cannot attach bytes being deleted.
 */
export async function collectGarbage(db: Db, blobs: BlobStore, now = Date.now(), signal?: AbortSignal): Promise<number> {
  const cutoff = now - GC_GRACE_MS;
  const expiredIso = new Date(now - PENDING_UPLOAD_EXPIRY_MS).toISOString();
  await pruneExpiredLiveCache(db, new Date(now));
  if (signal?.aborted) return 0;
  await pruneVersions(db, now);
  if (signal?.aborted) return 0;
  await pruneAiRecords(db, new Date(cutoff));
  if (signal?.aborted) return 0;
  // A binding whose source no saved revision holds (removed, or bound and undone before saving) stops keeping its snapshot.
  await dropOrphanBindings(db, new Date(cutoff));
  await dropEmptySaved(db, new Date(cutoff));
  if (signal?.aborted) return 0;
  let deleted = 0;
  const kept = new Set<string>();
  for (const listed of await blobs.list()) {
    if (signal?.aborted) return deleted;
    const key = { workspaceId: listed.workspaceId, sha256: listed.sha256 };
    const name = `${key.workspaceId}/${key.sha256}`;
    kept.add(name);
    if (!(Date.parse(listed.modifiedAt) < cutoff)) continue;
    if (await isReferenced(db, key.workspaceId, key.sha256)) continue;
    const current = await blobs.head(key);
    if (!current || !(Date.parse(current.modifiedAt) < cutoff)) continue;
    const lockId = deletingPendingId(key.workspaceId, key.sha256);
    const lockNow = Date.now();
    const deletingAt = new Date(lockNow).toISOString();
    const staleDeletingIso = new Date(lockNow - DELETING_TTL_MS).toISOString();
    const claim = await db.transaction().execute(async (trx) => {
      const workspaceExists = await holdWorkspace(trx, key.workspaceId);
      if (!workspaceExists) return { claimed: true, locked: false };
      await trx
        .deleteFrom("pending_uploads")
        .where("workspace_id", "=", key.workspaceId)
        .where("sha256", "=", key.sha256)
        .where("id", "like", DELETING_PATTERN)
        .where("created_at", "<=", staleDeletingIso)
        .execute();
      const held = await trx
        .selectFrom("pending_uploads")
        .select("id")
        .where("workspace_id", "=", key.workspaceId)
        .where("sha256", "=", key.sha256)
        .where((eb) => eb.or([eb("id", "like", DELETING_PATTERN), eb("created_at", ">=", expiredIso)]))
        .executeTakeFirst();
      if (held || (await isReferenced(trx, key.workspaceId, key.sha256))) return { claimed: false, locked: false };
      await trx
        .deleteFrom("pending_uploads")
        .where("workspace_id", "=", key.workspaceId)
        .where("sha256", "=", key.sha256)
        .where("created_at", "<", expiredIso)
        .execute();
      await trx.deleteFrom("blobs").where("workspace_id", "=", key.workspaceId).where("sha256", "=", key.sha256).execute();
      await trx
        .insertInto("pending_uploads")
        .values({ id: lockId, workspace_id: key.workspaceId, sha256: key.sha256, size: 0, created_at: deletingAt })
        .execute();
      return { claimed: true, locked: true };
    });
    if (!claim.claimed) continue;
    // A delete that failed may still have removed the bytes, so the row stays gone either way.
    try {
      await blobs.delete(key);
    } finally {
      if (claim.locked) {
        await db.deleteFrom("pending_uploads").where("id", "=", lockId).where("created_at", "=", deletingAt).execute().catch(() => undefined);
      }
    }
    kept.delete(name);
    deleted++;
  }
  await db
    .deleteFrom("pending_uploads")
    .where("id", "like", DELETING_PATTERN)
    .where("created_at", "<=", new Date(Date.now() - DELETING_TTL_MS).toISOString())
    .execute();
  // An upload counts while its bytes are stored unreferenced, or while its signed link / staging write may still land.
  const cutoffIso = new Date(cutoff).toISOString();
  for (const row of await db
    .selectFrom("pending_uploads")
    .select(["id", "workspace_id", "sha256", "created_at"])
    .where("id", "not like", DELETING_PATTERN)
    .where("created_at", "<", expiredIso)
    .execute()) {
    if (signal?.aborted) return deleted;
    const key = { workspaceId: row.workspace_id, sha256: row.sha256 };
    const stored = kept.has(`${key.workspaceId}/${key.sha256}`) || Boolean(await blobs.head(key));
    if (stored && (row.created_at >= cutoffIso || !(await isReferenced(db, key.workspaceId, key.sha256)))) continue;
    await db.deleteFrom("pending_uploads").where("id", "=", row.id).where("created_at", "=", row.created_at).execute();
  }
  return deleted;
}

export async function runGc(settings: Settings, now = Date.now()): Promise<number> {
  const { store } = createBlobStore(settings);
  const database = await openDatabase(selectDatabase(settings), { migrate: "new-only" });
  try {
    return await collectGarbage(database.db, store, now);
  } finally { await database.close(); }
}

export async function collectIfDue(db: Db, blobs: BlobStore, now = Date.now(), signal?: AbortSignal) {
  if (signal?.aborted) return;
  const next_run = new Date(now + 86_400_000).toISOString();
  const claim = await db.insertInto("gc_schedule").values({ id: 1, next_run })
    .onConflict((oc) => oc.column("id").doUpdateSet({ next_run }).where("gc_schedule.next_run", "<=", new Date(now).toISOString()))
    .returning("id").executeTakeFirst();
  if (claim && !signal?.aborted) return collectGarbage(db, blobs, now, signal);
}
