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
  // An upload counts for as long as nothing else keeps its bytes, or they could still arrive.
  const cutoffIso = new Date(cutoff).toISOString();
  for (const row of await db.selectFrom("pending_uploads").select(["workspace_id", "sha256"]).where("created_at", "<", cutoffIso).execute()) {
    if (kept.has(`${row.workspace_id}/${row.sha256}`) && !(await isReferenced(db, row.workspace_id, row.sha256))) continue;
    await db.deleteFrom("pending_uploads").where("workspace_id", "=", row.workspace_id).where("sha256", "=", row.sha256).where("created_at", "<", cutoffIso).execute();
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
