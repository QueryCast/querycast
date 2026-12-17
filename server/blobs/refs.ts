/**
 * Written with every report or version row, so gc reads rows, never report JSON. File ids are resolved to their sha256
 * at write time: `report_files` holds only the current mapping, so a version naming a since-replaced image would
 * otherwise lose its bytes.
 */

import type { Db } from "../db/schema";
import { SHA256_PATTERN } from "./blobStore";

export type RefOwner = { kind: "report" | "version"; id: string };

/** A malformed row names nothing. */
export function referencesOf(json: string): { hashes: string[]; fileIds: string[]; snapshots: { sourceId: string; hash: string }[] } {
  const snapshots: { sourceId: string; hash: string }[] = [];
  const fileIds = new Set<string>();
  let report: any;
  try {
    report = JSON.parse(json);
  } catch {
    return { hashes: [], fileIds: [], snapshots };
  }
  for (const source of Array.isArray(report?.dataSources) ? report.dataSources : []) {
    if (typeof source?.id === "string") fileIds.add(source.id);
    const hash = source?.snapshot?.hash;
    if (typeof hash === "string" && SHA256_PATTERN.test(hash)) snapshots.push({ sourceId: String(source.id), hash });
  }
  for (const fileId of imageFileIds(report)) fileIds.add(fileId);
  return { hashes: [...new Set(snapshots.map(({ hash }) => hash))], fileIds: [...fileIds], snapshots };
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

/** Of `hashes`, the ones this report was given (`holdBlobs`). */
export async function heldBlobs(db: Db, workspaceId: string, reportId: string, hashes: readonly string[]): Promise<string[]> {
  if (hashes.length === 0) return [];
  const rows = await db
    .selectFrom("report_blobs")
    .select("sha256")
    .where("workspace_id", "=", workspaceId)
    .where("report_id", "=", reportId)
    .where("sha256", "in", hashes)
    .execute();
  return rows.map((row) => row.sha256);
}

/** Whether `json` names `hash` for this data source and no other. */
const namedOnlyBy = (json: string, sourceId: string, hash: string) => referencesOf(json).snapshots.every((named) => named.hash !== hash || named.sourceId === sourceId);

/**
 * Before a sheet's binding takes a newer snapshot: the report's saved JSON still names `hash`, which nobody sees any
 * more. The reference stays, so nothing is lost if the sheet is unbound, but stops counting as storage.
 */
export async function supersedeRef(db: Db, reportId: string, binding: { id: string; dataSourceId: string }, hash: string): Promise<void> {
  const report = await db.selectFrom("reports").select("json").where("id", "=", reportId).executeTakeFirst();
  if (!report || !namedOnlyBy(report.json, binding.dataSourceId, hash)) return;
  await db.updateTable("blob_refs").set({ superseded_by: binding.id }).where("owner_kind", "=", "report").where("owner_id", "=", reportId).where("sha256", "=", hash).execute();
}

/** Marks a save keeps. It never makes one, since whoever writes the JSON could name any data the report was given. */
async function supersededIn(db: Db, owner: RefOwner, json: string): Promise<Map<string, string>> {
  const marked = await db
    .selectFrom("blob_refs")
    .innerJoin("sheet_bindings", "sheet_bindings.id", "blob_refs.superseded_by")
    .select(["blob_refs.sha256", "sheet_bindings.id", "sheet_bindings.data_source_id"])
    .where("blob_refs.owner_kind", "=", owner.kind)
    .where("blob_refs.owner_id", "=", owner.id)
    .execute();
  return new Map(marked.filter((row) => namedOnlyBy(json, row.data_source_id, row.sha256)).map((row) => [row.sha256, row.id]));
}

export async function writeRefs(db: Db, workspaceId: string, reportId: string, owner: RefOwner, json: string): Promise<void> {
  const { hashes, fileIds } = referencesOf(json);
  const shas = new Set(await heldBlobs(db, workspaceId, reportId, hashes));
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
  const superseded = await supersededIn(db, owner, json);
  await db.deleteFrom("blob_refs").where("workspace_id", "=", workspaceId).where("owner_kind", "=", owner.kind).where("owner_id", "=", owner.id).execute();
  if (shas.size === 0) return;
  await db
    .insertInto("blob_refs")
    .values([...shas].map((sha256) => ({ workspace_id: workspaceId, owner_kind: owner.kind, owner_id: owner.id, sha256, superseded_by: superseded.get(sha256) ?? null })))
    .execute();
}

/** Call before deleting the report: owner ids are not foreign keys. */
export async function deleteReportRefs(db: Db, workspaceId: string, reportId: string): Promise<void> {
  const versions = db.selectFrom("report_versions").select("id").where("workspace_id", "=", workspaceId).where("report_id", "=", reportId);
  await db.deleteFrom("blob_refs").where("workspace_id", "=", workspaceId).where("owner_kind", "=", "version").where("owner_id", "in", versions).execute();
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
  if (hashes.includes(sha256) && (await heldBlobs(db, workspaceId, reportId, [sha256])).length > 0) return true;
  // A bound source's data snapshot, which the report JSON may not name yet.
  const bound = await db
    .selectFrom("sheet_bindings")
    .select("id")
    .where("workspace_id", "=", workspaceId)
    .where("report_id", "=", reportId)
    .where("snapshot_hash", "=", sha256)
    .executeTakeFirst();
  if (bound) return true;
  if (fileIds.length === 0) return false;
  const file = await db
    .selectFrom("report_files")
    .select("sha256")
    .where("workspace_id", "=", workspaceId)
    .where("report_id", "=", reportId)
    .where("sha256", "=", sha256)
    .where("file_id", "in", fileIds)
    .executeTakeFirst();
  return Boolean(file);
}

/** For the report's editors only (version previews): a snapshot an earlier version names and the current one may not. */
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
  return Boolean(ref);
}
