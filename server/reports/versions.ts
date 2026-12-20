/** The throttle reads the server's clock, not the client's, so a client with a wrong clock cannot flood or starve it. */

import type { ReportVersion } from "../../src/persistence/repositories";
import { writeRefs } from "../blobs/refs";
import { DEFAULT_WORKSPACE_ID, type Db, type ReportVersionsTable } from "../db/schema";
import { holdWorkspace } from "../db/workspaceLock";
import { uuidv7 } from "../ids";

export const VERSION_INTERVAL_MS = 10 * 60 * 1000;

/** gc keeps every version this recent, and before it only the newest of each day. */
export const KEEP_EVERY_VERSION_MS = 30 * 86400_000;

export const MAX_VERSIONS_PER_REPORT = 50;
/** Past the caps, the newest of each day outlives anything older than this many, so a day of editing can't push out a month. */
export const RECENT_VERSIONS_KEPT = 20;
/** Always kept when trimming by JSON size so a restore can always be undone. */
export const MIN_VERSIONS_PER_REPORT = 2;
export const MAX_VERSION_JSON_BYTES = 10 * 1024 * 1024;

/** A newest version dated in the future (the clock went backwards) never blocks. */
export function isVersionDue(lastVersionAtMs: number | null, nowMs: number, intervalMs = VERSION_INTERVAL_MS): boolean {
  if (lastVersionAtMs === null) return true;
  const elapsed = nowMs - lastVersionAtMs;
  return elapsed < 0 || elapsed >= intervalMs;
}

export type VersionStoreOptions = {
  workspaceId?: string;
  now?: () => Date;
  intervalMs?: number;
  maxVersions?: number;
  maxJsonBytes?: number;
  /** Cap on bytes of blobs pinned exclusively by versions across the workspace; `null` is unlimited. */
  maxBlobBytes?: number | null | (() => Promise<number | null>);
};

export type VersionStore = ReturnType<typeof createVersionStore>;

async function deleteVersions(trx: Db, workspaceId: string, ids: readonly string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    await trx.deleteFrom("blob_refs").where("workspace_id", "=", workspaceId).where("owner_kind", "=", "version").where("owner_id", "in", chunk).execute();
    await trx.deleteFrom("report_versions").where("workspace_id", "=", workspaceId).where("id", "in", chunk).execute();
  }
}

/** Drops oldest versions whose exclusively-pinned blobs push the workspace past `maxBlobBytes`. */
async function trimVersionBlobs(trx: Db, workspaceId: string, maxBlobBytes: number): Promise<void> {
  const rows = await trx
    .selectFrom("blob_refs")
    .innerJoin("report_versions", (join) =>
      join
        .onRef("report_versions.workspace_id", "=", "blob_refs.workspace_id")
        .onRef("report_versions.id", "=", "blob_refs.owner_id"),
    )
    .innerJoin("blobs", (join) =>
      join
        .onRef("blobs.workspace_id", "=", "blob_refs.workspace_id")
        .onRef("blobs.sha256", "=", "blob_refs.sha256"),
    )
    .select(["report_versions.id as versionId", "blobs.sha256", "blobs.size"])
    .where("blob_refs.workspace_id", "=", workspaceId)
    .where("blob_refs.owner_kind", "=", "version")
    .where((eb) =>
      eb.not(
        eb.or([
          eb.exists(
            eb
              .selectFrom("blob_refs as live_ref")
              .select("live_ref.sha256")
              .whereRef("live_ref.workspace_id", "=", "blobs.workspace_id")
              .whereRef("live_ref.sha256", "=", "blobs.sha256")
              .where("live_ref.owner_kind", "=", "report"),
          ),
          eb.exists(
            eb
              .selectFrom("report_files")
              .select("report_files.sha256")
              .whereRef("report_files.workspace_id", "=", "blobs.workspace_id")
              .whereRef("report_files.sha256", "=", "blobs.sha256"),
          ),
          eb.exists(
            eb
              .selectFrom("sheet_bindings")
              .select("sheet_bindings.id")
              .whereRef("sheet_bindings.workspace_id", "=", "blobs.workspace_id")
              .whereRef("sheet_bindings.snapshot_hash", "=", "blobs.sha256"),
          ),
        ]),
      ),
    )
    .orderBy("report_versions.created_at", "desc")
    .orderBy("report_versions.rev", "desc")
    .orderBy("report_versions.id", "desc")
    .execute();
  if (rows.length === 0) return;
  const byVersion = new Map<string, { sha256: string; size: number }[]>();
  for (const row of rows) {
    const list = byVersion.get(row.versionId);
    const entry = { sha256: row.sha256, size: Number(row.size) };
    if (list) list.push(entry);
    else byVersion.set(row.versionId, [entry]);
  }
  const keptShas = new Set<string>();
  let usedBytes = 0;
  const doomed: string[] = [];
  for (const [versionId, blobs] of byVersion) {
    let added = 0;
    for (const blob of blobs) {
      if (!keptShas.has(blob.sha256)) added += blob.size;
    }
    if (usedBytes + added <= maxBlobBytes) {
      for (const blob of blobs) {
        if (!keptShas.has(blob.sha256)) {
          keptShas.add(blob.sha256);
          usedBytes += blob.size;
        }
      }
    } else {
      doomed.push(versionId);
    }
  }
  if (doomed.length > 0) await deleteVersions(trx, workspaceId, doomed);
}

export function createVersionStore(db: Db, options: VersionStoreOptions = {}) {
  const workspaceId = options.workspaceId ?? DEFAULT_WORKSPACE_ID;
  const now = options.now ?? (() => new Date());
  const intervalMs = options.intervalMs ?? VERSION_INTERVAL_MS;
  const maxVersions = Math.max(1, options.maxVersions ?? MAX_VERSIONS_PER_REPORT);
  const minKeep = Math.min(MIN_VERSIONS_PER_REPORT, maxVersions);
  const maxJsonBytes = options.maxJsonBytes ?? MAX_VERSION_JSON_BYTES;

  const newest = (reportId: string) =>
    db
      .selectFrom("report_versions")
      .select(["id", "rev", "kind", "created_at"])
      .where("workspace_id", "=", workspaceId)
      .where("report_id", "=", reportId)
      .orderBy("created_at", "desc")
      .orderBy("rev", "desc")
      .orderBy("id", "desc")
      .executeTakeFirst();

  async function snapshot(reportId: string, kind: ReportVersionsTable["kind"], opts: { replaceId?: string } = {}): Promise<boolean> {
    const maxBlobBytes = typeof options.maxBlobBytes === "function" ? await options.maxBlobBytes() : (options.maxBlobBytes ?? null);
    // Under the workspace lock gc deletes under, so the refs never name bytes gc is deleting.
    return db.transaction().execute(async (trx) => {
      if (!(await holdWorkspace(trx, workspaceId))) return false;
      const current = await trx
        .selectFrom("reports")
        .select(["rev", "json", "updated_by"])
        .where("workspace_id", "=", workspaceId)
        .where("id", "=", reportId)
        .executeTakeFirst();
      if (!current) return false;
      if (opts.replaceId) await deleteVersions(trx, workspaceId, [opts.replaceId]);
      const id = uuidv7();
      await trx
        .insertInto("report_versions")
        .values({
          id,
          workspace_id: workspaceId,
          report_id: reportId,
          rev: Number(current.rev),
          kind,
          created_at: now().toISOString(),
          json: current.json,
          updated_by: current.updated_by ?? null,
        })
        .execute();
      // Now: only `report_files` resolves images, and only for the present.
      await writeRefs(trx, workspaceId, reportId, { kind: "version", id }, current.json);

      const retained = await trx
        .selectFrom("report_versions")
        .select((eb) => ["id", "report_id", "created_at", eb.fn<number>("octet_length", ["json"]).as("size")])
        .where("workspace_id", "=", workspaceId)
        .where("report_id", "=", reportId)
        .orderBy("created_at", "desc")
        .orderBy("rev", "desc")
        .orderBy("id", "desc")
        .execute();
      let jsonBytes = 0;
      const doomed: string[] = [];
      const byWorth = inOrderOfWorth(retained);
      for (let i = 0; i < byWorth.length; i++) {
        const row = byWorth[i]!;
        const size = Number(row.size);
        if (i >= maxVersions || (i >= minKeep && jsonBytes + size > maxJsonBytes)) {
          doomed.push(row.id);
        } else {
          jsonBytes += size;
        }
      }
      if (doomed.length > 0) await deleteVersions(trx, workspaceId, doomed);
      if (maxBlobBytes !== null) await trimVersionBlobs(trx, workspaceId, maxBlobBytes);
      return true;
    });
  }

  /** Skipped when the latest revision already has a version, so a double close writes once. */
  async function recordCurrent(reportId: string, kind: ReportVersionsTable["kind"]): Promise<boolean> {
    const current = await db
      .selectFrom("reports")
      .select("rev")
      .where("workspace_id", "=", workspaceId)
      .where("id", "=", reportId)
      .executeTakeFirst();
    if (!current) return false;
    const last = await newest(reportId);
    if (last ? Number(last.rev) === Number(current.rev) : Number(current.rev) === 1) return false;
    // Rapid save+close cycles inside the edit interval replace the recent close version instead of multiplying copies.
    const replaceId =
      kind === "close" && last?.kind === "close" && !isVersionDue(Date.parse(last.created_at), now().getTime(), intervalMs)
        ? last.id
        : undefined;
    return snapshot(reportId, kind, replaceId ? { replaceId } : undefined);
  }

  return {
    async recordEdit(reportId: string): Promise<boolean> {
      const last = await newest(reportId);
      if (!isVersionDue(last ? Date.parse(last.created_at) : null, now().getTime(), intervalMs)) return false;
      return snapshot(reportId, "edit");
    },

    recordClose: (reportId: string) => recordCurrent(reportId, "close"),

    /** Before a restore overwrites the report, so what it replaces can be restored in turn. */
    recordBeforeRestore: (reportId: string) => recordCurrent(reportId, "edit"),

    recordRestore: (reportId: string) => snapshot(reportId, "restore"),

    /** Oldest first. */
    async list(reportId: string): Promise<ReportVersionsTable[]> {
      const rows = await db
        .selectFrom("report_versions")
        .selectAll()
        .where("workspace_id", "=", workspaceId)
        .where("report_id", "=", reportId)
        .orderBy("created_at", "asc")
        .orderBy("rev", "asc")
        .orderBy("id", "asc")
        .execute();
      return rows.map((row) => ({ ...row, rev: Number(row.rev) }));
    },

    /** Newest first, without the documents. */
    async summaries(reportId: string): Promise<ReportVersion[]> {
      const rows = await db
        .selectFrom("report_versions")
        .leftJoin("users", "users.id", "report_versions.updated_by")
        .select(["report_versions.id", "report_versions.rev", "report_versions.kind", "report_versions.created_at", "users.name", "users.email"])
        .where("report_versions.workspace_id", "=", workspaceId)
        .where("report_versions.report_id", "=", reportId)
        .orderBy("report_versions.created_at", "desc")
        .orderBy("report_versions.rev", "desc")
        .orderBy("report_versions.id", "desc")
        .execute();
      return rows.map((row) => ({ id: row.id, rev: Number(row.rev), kind: row.kind, createdAt: row.created_at, by: row.name || row.email || null }));
    },

    async get(reportId: string, versionId: string): Promise<(ReportVersion & { json: string }) | null> {
      const row = await db
        .selectFrom("report_versions")
        .leftJoin("users", "users.id", "report_versions.updated_by")
        .select(["report_versions.id", "report_versions.rev", "report_versions.kind", "report_versions.created_at", "report_versions.json", "users.name", "users.email"])
        .where("report_versions.workspace_id", "=", workspaceId)
        .where("report_versions.report_id", "=", reportId)
        .where("report_versions.id", "=", versionId)
        .executeTakeFirst();
      if (!row) return null;
      return { id: row.id, rev: Number(row.rev), kind: row.kind, createdAt: row.created_at, by: row.name || row.email || null, json: row.json };
    },
  };
}

type VersionAge = { id: string; report_id: string; created_at: string };

/** Of versions older than the keep-everything window, all but the newest of each report's day (UTC). */
export function versionsToPrune(older: readonly VersionAge[]): string[] {
  const kept = new Map<string, VersionAge>();
  for (const row of older) {
    const key = `${row.report_id}/${row.created_at.slice(0, 10)}`;
    const held = kept.get(key);
    if (!held || row.created_at > held.created_at || (row.created_at === held.created_at && row.id > held.id)) kept.set(key, row);
  }
  const keep = new Set([...kept.values()].map((row) => row.id));
  return older.filter((row) => !keep.has(row.id)).map((row) => row.id);
}

/** From versions newest first: the recent ones, then the newest of each day before them, then the rest. */
function inOrderOfWorth<T extends VersionAge>(newestFirst: readonly T[]): T[] {
  const older = newestFirst.slice(RECENT_VERSIONS_KEPT);
  const sameDay = new Set(versionsToPrune(older));
  return [...newestFirst.slice(0, RECENT_VERSIONS_KEPT), ...older.filter((v) => !sameDay.has(v.id)), ...older.filter((v) => sameDay.has(v.id))];
}

/** Their blob refs go with them, so bytes only old versions named become collectable. */
export async function pruneVersions(db: Db, nowMs = Date.now()): Promise<number> {
  const cutoff = new Date(nowMs - KEEP_EVERY_VERSION_MS).toISOString();
  const older = await db.selectFrom("report_versions").select(["id", "workspace_id", "report_id", "created_at"]).where("created_at", "<", cutoff).execute();
  const doomed = new Set(versionsToPrune(older));
  const byWorkspace = new Map<string, string[]>();
  for (const row of older) {
    if (doomed.has(row.id)) byWorkspace.set(row.workspace_id, [...(byWorkspace.get(row.workspace_id) ?? []), row.id]);
  }
  for (const [workspaceId, ids] of byWorkspace) {
    await db.transaction().execute(async (trx) => {
      if (!(await holdWorkspace(trx, workspaceId))) return;
      await deleteVersions(trx, workspaceId, ids);
    });
  }
  return doomed.size;
}
