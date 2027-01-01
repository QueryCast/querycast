/**
 * Written with every report, version or AI change row, so gc reads rows, never report JSON. File ids are resolved to their sha256
 * at write time: `report_files` holds only the current mapping, so a version naming a since-replaced image would
 * otherwise lose its bytes.
 */

import type { Db } from "../db/schema";
import { keepersOf, readThrough } from "../sources/links";
import { SHA256_PATTERN } from "./blobStore";

export type RefOwner = { kind: "report" | "version" | "ai_change"; id: string };

/** A malformed row names nothing. */
export function referencesOf(json: string): {
  hashes: string[];
  fileIds: string[];
  snapshots: { sourceId: string; hash: string }[];
  imageFileIds: string[];
} {
  const snapshots: { sourceId: string; hash: string }[] = [];
  const sourceIds = new Set<string>();
  let report: any;
  try {
    report = JSON.parse(json);
  } catch {
    return { hashes: [], fileIds: [], snapshots, imageFileIds: [] };
  }
  for (const source of Array.isArray(report?.dataSources) ? report.dataSources : []) {
    if (typeof source?.id === "string") sourceIds.add(source.id);
    const hash = source?.snapshot?.hash;
    if (typeof hash === "string" && SHA256_PATTERN.test(hash)) snapshots.push({ sourceId: String(source.id), hash });
  }
  const images = imageFileIds(report);
  return {
    hashes: [...new Set(snapshots.map(({ hash }) => hash))],
    fileIds: [...new Set([...sourceIds, ...images])],
    snapshots,
    imageFileIds: images,
  };
}

function imageFileIds(report: any): string[] {
  const out: string[] = [];
  for (const page of Array.isArray(report?.pages) ? report.pages : []) {
    for (const widget of Array.isArray(page?.widgets) ? page.widgets : []) {
      const fileId = widget?.kind === "image" ? widget?.image?.fileId : undefined;
      if (typeof fileId === "string" && fileId) out.push(fileId);
    }
  }
  return out;
}

/** Those with a `blobs` row: bytes without one don't count against the workspace's storage. */
export async function registered(db: Db, workspaceId: string, hashes: readonly string[]): Promise<string[]> {
  if (hashes.length === 0) return [];
  const rows = await db.selectFrom("blobs").select("sha256").where("workspace_id", "=", workspaceId).where("sha256", "in", hashes).execute();
  return rows.map((row) => row.sha256);
}

/**
 * Records bytes the report was given: an upload, a sheet refresh, or a copy of a report that has them. Never because
 * saved JSON names them, since an edit-link editor writes that JSON and could name another report's data.
 */
export async function holdBlobs(db: Db, workspaceId: string, reportId: string, hashes: readonly string[]): Promise<void> {
  if (hashes.length === 0) return;
  await db
    .insertInto("report_blobs")
    .values([...new Set(hashes)].map((sha256) => ({ workspace_id: workspaceId, report_id: reportId, sha256 })))
    .onConflict((oc) => oc.columns(["report_id", "sha256"]).doNothing())
    .execute();
}

/** Of `hashes`, the ones one of these reports was given (`holdBlobs`). */
export async function heldBlobs(db: Db, workspaceId: string, reportIds: string | readonly string[], hashes: readonly string[]): Promise<string[]> {
  if (hashes.length === 0) return [];
  const rows = await db
    .selectFrom("report_blobs")
    .select("sha256")
    .where("workspace_id", "=", workspaceId)
    .where("report_id", "in", typeof reportIds === "string" ? [reportIds] : reportIds)
    .where("sha256", "in", hashes)
    .execute();
  return [...new Set(rows.map((row) => row.sha256))];
}

/**
 * Of `hashes`, the ones a member may read by naming them: nobody's data, an image, or data that some report or a saved
 * source they can use was given. Knowing a hash isn't enough, since it outlives being shown the data. `null`: the
 * implicit user, whose everything is.
 */
export async function readableBlobs(db: Db, workspaceId: string, person: string | null, hashes: readonly string[]): Promise<string[]> {
  if (person === null || hashes.length === 0) return [...hashes];
  const guarded = await db.selectFrom("blobs").select("sha256").where("workspace_id", "=", workspaceId).where("sha256", "in", hashes).where("kind", "!=", "image").execute();
  if (guarded.length === 0) return [...hashes];
  const held = await db
    .selectFrom("report_blobs")
    .innerJoin("reports", "reports.id", "report_blobs.report_id")
    .select("report_blobs.sha256")
    .where("report_blobs.workspace_id", "=", workspaceId)
    .where("report_blobs.sha256", "in", hashes)
    .where((eb) => eb.or([eb("reports.kind", "=", "report"), eb("reports.owner", "is", null), eb("reports.shared", "=", 1), eb("reports.owner", "=", person)]))
    .execute();
  const readable = new Set(held.map((row) => row.sha256));
  return hashes.filter((sha256) => readable.has(sha256) || !guarded.some((row) => row.sha256 === sha256));
}

/** `known`: the report's `keepersOf`; the migration that first wrote refs runs before there is anything to ask. */
export async function writeRefs(db: Db, workspaceId: string, reportId: string, owner: RefOwner, json: string, known?: ReadonlyMap<string, string | null>): Promise<void> {
  const { snapshots, fileIds: allFileIds, imageFileIds: images } = referencesOf(json);
  // A bound sheet with a snapshot has one live owner (`sheet_bindings.snapshot_hash`), so its advisory hash in saved
  // report JSON isn't also kept in `blob_refs`. Versions keep their own historical refs.
  // A saved source's data is the saved source's to name, except in a version, which keeps what it showed.
  const keepers = known ?? (await keepersOf(db, reportId));
  let boundIds = new Set<string>();
  if (owner.kind === "report") {
    const bound = await db
      .selectFrom("sheet_bindings")
      .select("data_source_id")
      .where("workspace_id", "=", workspaceId)
      .where("report_id", "=", reportId)
      .where("snapshot_hash", "is not", null)
      .execute();
    boundIds = new Set([...bound.map((row) => row.data_source_id), ...keepers.keys()]);
  }
  const hashes = [...new Set(snapshots.filter(({ sourceId }) => !boundIds.has(sourceId)).map(({ hash }) => hash))];
  const imageSet = new Set(images);
  const fileIds = boundIds.size === 0 ? allFileIds : allFileIds.filter((id) => imageSet.has(id) || !boundIds.has(id));
  const givenTo = [reportId, ...[...keepers.values()].filter((id): id is string => id !== null)];
  const shas = new Set(await heldBlobs(db, workspaceId, givenTo, hashes));
  if (fileIds.length > 0) {
    const files = await db
      .selectFrom("report_files")
      .select("sha256")
      .where("workspace_id", "=", workspaceId)
      .where("report_id", "=", reportId)
      .where("file_id", "in", fileIds)
      .execute();
    for (const file of files) shas.add(file.sha256);
  }
  await db.deleteFrom("blob_refs").where("workspace_id", "=", workspaceId).where("owner_kind", "=", owner.kind).where("owner_id", "=", owner.id).execute();
  if (shas.size === 0) return;
  await db
    .insertInto("blob_refs")
    .values([...shas].map((sha256) => ({ workspace_id: workspaceId, owner_kind: owner.kind, owner_id: owner.id, sha256 })))
    .execute();
}

/** Call before deleting the report: owner ids are not foreign keys. */
export async function deleteReportRefs(db: Db, workspaceId: string, reportId: string): Promise<void> {
  const versions = db.selectFrom("report_versions").select("id").where("workspace_id", "=", workspaceId).where("report_id", "=", reportId);
  await db.deleteFrom("blob_refs").where("workspace_id", "=", workspaceId).where("owner_kind", "=", "version").where("owner_id", "in", versions).execute();
  const changes = db.selectFrom("ai_changes").select("id").where("workspace_id", "=", workspaceId).where("report_id", "=", reportId);
  await db.deleteFrom("blob_refs").where("workspace_id", "=", workspaceId).where("owner_kind", "=", "ai_change").where("owner_id", "in", changes).execute();
  await db.deleteFrom("blob_refs").where("workspace_id", "=", workspaceId).where("owner_kind", "=", "report").where("owner_id", "=", reportId).execute();
}

/** A bound source's data snapshot is named only by its binding, never by report JSON. */
export async function isReferenced(db: Db, workspaceId: string, sha256: string): Promise<boolean> {
  const ref = await db.selectFrom("blob_refs").select("sha256").where("workspace_id", "=", workspaceId).where("sha256", "=", sha256).executeTakeFirst();
  if (ref) return true;
  const bound = await db.selectFrom("sheet_bindings").select("id").where("workspace_id", "=", workspaceId).where("snapshot_hash", "=", sha256).executeTakeFirst();
  if (bound) return true;
  const file = await db.selectFrom("report_files").select("sha256").where("workspace_id", "=", workspaceId).where("sha256", "=", sha256).executeTakeFirst();
  return Boolean(file);
}

/** The only bytes a view link may read: an image an image widget shows, never bytes a data source names too. */
export async function reportShowsImage(db: Db, workspaceId: string, reportId: string, sha256: string): Promise<boolean> {
  const row = await db.selectFrom("reports").select("json").where("workspace_id", "=", workspaceId).where("id", "=", reportId).executeTakeFirst();
  if (!row) return false;
  let fileIds: string[];
  try {
    fileIds = imageFileIds(JSON.parse(row.json));
  } catch {
    return false;
  }
  if (fileIds.length === 0) return false;
  const file = await db
    .selectFrom("report_files")
    .innerJoin("blobs", (join) => join.onRef("blobs.workspace_id", "=", "report_files.workspace_id").onRef("blobs.sha256", "=", "report_files.sha256"))
    .select("report_files.sha256")
    .where("report_files.workspace_id", "=", workspaceId)
    .where("report_files.report_id", "=", reportId)
    .where("report_files.sha256", "=", sha256)
    .where("report_files.file_id", "in", fileIds)
    .where("blobs.kind", "=", "image")
    .executeTakeFirst();
  return Boolean(file);
}

/** The same walk refs use, so a grant's blob access stays scoped to what the report really names. */
export async function reportReferencesBlob(db: Db, workspaceId: string, reportId: string, sha256: string): Promise<boolean> {
  const report = await db
    .selectFrom("reports")
    .select("json")
    .where("workspace_id", "=", workspaceId)
    .where("id", "=", reportId)
    .executeTakeFirst();
  if (!report) return false;
  const { hashes, fileIds } = referencesOf(report.json);
  const kept = await readThrough(db, reportId);
  if (hashes.includes(sha256) && (await heldBlobs(db, workspaceId, kept, [sha256])).length > 0) return true;
  // A bound source's data snapshot, which the report JSON may not name yet.
  const bound = await db
    .selectFrom("sheet_bindings")
    .select("id")
    .where("workspace_id", "=", workspaceId)
    .where("report_id", "in", kept)
    .where("snapshot_hash", "=", sha256)
    .executeTakeFirst();
  if (bound) return true;
  if (fileIds.length === 0) return false;
  const file = await db
    .selectFrom("report_files")
    .select("sha256")
    .where("workspace_id", "=", workspaceId)
    .where("report_id", "in", kept)
    .where("sha256", "=", sha256)
    .where("file_id", "in", fileIds)
    .executeTakeFirst();
  return Boolean(file);
}

/** For the report's editors only (version previews): a snapshot an earlier version names and the current one may not, while the report can still read its source. */
export async function versionReferencesBlob(db: Db, workspaceId: string, reportId: string, sha256: string): Promise<boolean> {
  const versions = db.selectFrom("report_versions").select("id").where("workspace_id", "=", workspaceId).where("report_id", "=", reportId);
  const ref = await db
    .selectFrom("blob_refs")
    .select("sha256")
    .where("workspace_id", "=", workspaceId)
    .where("owner_kind", "=", "version")
    .where("sha256", "=", sha256)
    .where("owner_id", "in", versions)
    .executeTakeFirst();
  return Boolean(ref) && (await heldBlobs(db, workspaceId, await readThrough(db, reportId), [sha256])).length > 0;
}
