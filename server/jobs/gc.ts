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
import { pruneVersions } from "../reports/versions";
import type { Settings } from "../settings";

export const GC_GRACE_MS = 7 * 86400_000;
/** Well past signed upload URL expiry (5 min) and any in-flight upload stream: bytes that never arrived cannot arrive later. */
export const PENDING_UPLOAD_EXPIRY_MS = 24 * 3600_000;

/**
 * References never come from report JSON. Each blob goes under its workspace's lock, which registrations take too:
 * they reserve the bytes or check for them again under it, so none attaches a blob while it is being deleted.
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
    let failed: { error: unknown } | undefined;
    const gone = await db.transaction().execute(async (trx) => {
      await holdWorkspace(trx, key.workspaceId);
      const reserved = await trx.selectFrom("pending_uploads").select("id").where("workspace_id", "=", key.workspaceId)
        .where("sha256", "=", key.sha256).where("created_at", ">=", expiredIso).executeTakeFirst();
      if (reserved || (await isReferenced(trx, key.workspaceId, key.sha256))) return false;
      await trx.deleteFrom("blobs").where("workspace_id", "=", key.workspaceId).where("sha256", "=", key.sha256).execute();
      // A delete that failed may still have removed the bytes, so the row goes either way.
      await blobs.delete(key).catch((error: unknown) => { failed = { error }; });
      return true;
    });
    if (failed) throw failed.error;
    if (!gone) continue;
    kept.delete(name);
    deleted++;
  }
  // An upload counts while its bytes are stored unreferenced, or while its signed link / staging write may still land.
  const cutoffIso = new Date(cutoff).toISOString();
  for (const row of await db
    .selectFrom("pending_uploads")
    .select(["id", "workspace_id", "sha256", "created_at"])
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
