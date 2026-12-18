/** The throttle reads the server's clock, not the client's, so a client with a wrong clock cannot flood or starve it. */

import type { ReportVersion } from "../../src/persistence/repositories";
import { writeRefs } from "../blobs/refs";
import { DEFAULT_WORKSPACE_ID, type Db, type ReportVersionsTable } from "../db/schema";
import { holdWorkspace } from "../db/workspaceLock";
import { uuidv7 } from "../ids";

export const VERSION_INTERVAL_MS = 10 * 60 * 1000;

/** gc keeps every version this recent, and before it only the newest of each day. */
export const KEEP_EVERY_VERSION_MS = 30 * 86400_000;

/** A newest version dated in the future (the clock went backwards) never blocks. */
export function isVersionDue(lastVersionAtMs: number | null, nowMs: number, intervalMs = VERSION_INTERVAL_MS): boolean {
  if (lastVersionAtMs === null) return true;
  const elapsed = nowMs - lastVersionAtMs;
  return elapsed < 0 || elapsed >= intervalMs;
}

export type VersionStoreOptions = { workspaceId?: string; now?: () => Date; intervalMs?: number };

export type VersionStore = ReturnType<typeof createVersionStore>;

export function createVersionStore(db: Db, options: VersionStoreOptions = {}) {
  const workspaceId = options.workspaceId ?? DEFAULT_WORKSPACE_ID;
  const now = options.now ?? (() => new Date());
  const intervalMs = options.intervalMs ?? VERSION_INTERVAL_MS;

  const newest = (reportId: string) =>
    db
      .selectFrom("report_versions")
      .select(["rev", "created_at"])
      .where("workspace_id", "=", workspaceId)
      .where("report_id", "=", reportId)
      .orderBy("created_at", "desc")
      .orderBy("rev", "desc")
      .executeTakeFirst();

  async function snapshot(reportId: string, kind: ReportVersionsTable["kind"]): Promise<boolean> {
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
    return snapshot(reportId, kind);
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
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      await db.transaction().execute(async (trx) => {
        await trx.deleteFrom("blob_refs").where("workspace_id", "=", workspaceId).where("owner_kind", "=", "version").where("owner_id", "in", chunk).execute();
        await trx.deleteFrom("report_versions").where("workspace_id", "=", workspaceId).where("id", "in", chunk).execute();
      });
    }
  }
  return doomed.size;
}
