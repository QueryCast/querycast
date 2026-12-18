import type { BlobStore } from "../blobs/blobStore";
import { createBlobStore } from "../blobs/selectBlobStore";
import { isReferenced } from "../blobs/refs";
import { pruneExpiredLiveCaches } from "../live/cache";
import { dropOrphanBindings } from "../bindings/store";
import { openDatabase, selectDatabase } from "../db";
import type { Db } from "../db/schema";
import { pruneVersions } from "../reports/versions";
import type { Settings } from "../settings";

export const GC_GRACE_MS = 7 * 86400_000;
/** Well past signed upload URL expiry (5 min) and any in-flight upload stream: bytes that never arrived cannot arrive later. */
export const PENDING_UPLOAD_EXPIRY_MS = 24 * 3600_000;

/**
 * References never come from report JSON. A blob's age and references are checked again just before it goes, and its
 * `blobs` row is removed first: a registration that slipped in between fails that delete's foreign key, and it stays.
 */
export async function collectGarbage(db: Db, blobs: BlobStore, now = Date.now()): Promise<number> {
  const cutoff = now - GC_GRACE_MS;
  await pruneExpiredLiveCaches(db, new Date(now));
  await pruneVersions(db, now);
  // A binding whose source no saved revision holds (bound, then undone before saving) stops keeping its snapshot.
  await dropOrphanBindings(db, new Date(cutoff));
  let deleted = 0;
  const kept = new Set<string>();
  for (const listed of await blobs.list()) {
    const key = { workspaceId: listed.workspaceId, sha256: listed.sha256 };
    const name = `${key.workspaceId}/${key.sha256}`;
    kept.add(name);
    if (!(Date.parse(listed.modifiedAt) < cutoff)) continue;
    if (await isReferenced(db, key.workspaceId, key.sha256)) continue;
    const current = await blobs.head(key);
    if (!current || !(Date.parse(current.modifiedAt) < cutoff)) continue;
    try {
      await db.deleteFrom("blobs").where("workspace_id", "=", key.workspaceId).where("sha256", "=", key.sha256).execute();
    } catch {
      continue;
    }
    if (await isReferenced(db, key.workspaceId, key.sha256)) continue;
    await blobs.delete(key);
    kept.delete(name);
    deleted++;
  }
  // An upload counts while its bytes are stored unreferenced, or while its signed link / staging write may still land.
  const cutoffIso = new Date(cutoff).toISOString();
  const expiredIso = new Date(now - PENDING_UPLOAD_EXPIRY_MS).toISOString();
  for (const row of await db
    .selectFrom("pending_uploads")
    .select(["id", "workspace_id", "sha256", "created_at"])
    .where("created_at", "<", expiredIso)
    .execute()) {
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
