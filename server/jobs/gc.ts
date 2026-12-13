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
  for (const listed of await blobs.list()) {
    if (!(Date.parse(listed.modifiedAt) < cutoff)) continue;
    const key = { workspaceId: listed.workspaceId, sha256: listed.sha256 };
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
    deleted++;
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
