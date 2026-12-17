/**
 * Enforces the limits `ServerExtensions.limitsFor` sets; with no extension there are none beyond --max-snapshot-mb.
 * Storage counts the bytes reports and bound sheets use now. Old versions also hold bytes, but nobody can see or delete
 * them, so they don't count against a limit.
 */

import type { ExpressionBuilder } from "kysely";
import type { Db, Schema } from "./db/schema";
import { holdWorkspace } from "./db/workspaceLock";
import type { ServerExtensions } from "./extensions";
import type { Settings } from "./settings";

const MB = 1024 * 1024;

/** `null` is no limit. */
export type EffectiveLimits = { maxReports: number | null; storageBytes: number | null; maxUploadBytes: number; upgradeUrl?: string };

export type WorkspaceUsage = EffectiveLimits & { reports: number; storageUsedBytes: number };

/** `limit` tells the client to show `error` as it is. */
export type Refusal = { status: 403 | 413; body: { error: string; limit: true; limitMb?: number } };

/**
 * Runs `write` inside the caller's transaction, which already holds the workspace row, and can roll it back by
 * throwing `LimitExceeded`.
 */
export type WriteGuard = <T>(trx: Db, write: () => Promise<T>) => Promise<T>;

export class LimitExceeded extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.body.error);
  }
}

const mb = (bytes: number) => `${Number((bytes / MB).toFixed(1))} MB`;

/** A sheet binding, as it was before a refresh. */
export type Replaced = { id: string; reportId: string; snapshotHash: string | null };

/** `besides`: leaves out the snapshot this binding holds, and its report's reference to it. */
const usedNow = (besides?: Replaced) => (eb: ExpressionBuilder<Schema, "blobs">) =>
  eb.or([
    eb.exists(
      eb
        .selectFrom("blob_refs")
        .select("blob_refs.sha256")
        .whereRef("blob_refs.workspace_id", "=", "blobs.workspace_id")
        .whereRef("blob_refs.sha256", "=", "blobs.sha256")
        .where("blob_refs.owner_kind", "=", "report")
        .where((ref) =>
          ref.not(
            ref.exists(
              ref
                .selectFrom("sheet_bindings as newer")
                .select("newer.id")
                .whereRef("newer.id", "=", "blob_refs.superseded_by")
                .whereRef("newer.snapshot_hash", "!=", "blob_refs.sha256"),
            ),
          ),
        )
        .$if(Boolean(besides?.snapshotHash), (query) => query.where((own) => own.not(own.and([own("blob_refs.owner_id", "=", besides!.reportId), own("blob_refs.sha256", "=", besides!.snapshotHash!)])))),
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
        .whereRef("sheet_bindings.snapshot_hash", "=", "blobs.sha256")
        .$if(besides !== undefined, (query) => query.where("sheet_bindings.id", "!=", besides!.id)),
    ),
  ]);

const refusal = (status: Refusal["status"], error: string, extra: { limitMb?: number } = {}): Refusal => ({ status, body: { error, limit: true, ...extra } });

export type Limits = ReturnType<typeof createLimits>;

export function createLimits(db: Db, settings: Pick<Settings, "maxSnapshotMb">, extensions?: ServerExtensions) {
  const serverCap = Math.floor(settings.maxSnapshotMb * MB);

  async function limits(workspaceId: string): Promise<EffectiveLimits> {
    const own = extensions?.limitsFor ? await extensions.limitsFor(workspaceId) : null;
    const fileBytes = own?.maxFileBytes ?? null;
    return {
      maxReports: own?.maxReports ?? null,
      storageBytes: own?.storageBytes ?? null,
      maxUploadBytes: fileBytes === null ? serverCap : Math.min(serverCap, fileBytes),
      ...(own?.upgradeUrl && { upgradeUrl: own.upgradeUrl }),
    };
  }

  async function storageUsed(workspaceId: string, executor: Db = db, besides?: Replaced): Promise<number> {
    const row = await executor
      .selectFrom("blobs")
      .select((eb) => eb.fn.sum<number | string | null>("size").as("bytes"))
      .where("workspace_id", "=", workspaceId)
      .where(usedNow(besides))
      .executeTakeFirst();
    return Number(row?.bytes ?? 0);
  }

  async function isUsed(workspaceId: string, sha256: string, besides?: Replaced): Promise<boolean> {
    return Boolean(await db.selectFrom("blobs").select("sha256").where("workspace_id", "=", workspaceId).where("sha256", "=", sha256).where(usedNow(besides)).executeTakeFirst());
  }

  async function reportCount(workspaceId: string, executor: Db = db): Promise<number> {
    const row = await executor.selectFrom("reports").select((eb) => eb.fn.countAll<number | string>().as("n")).where("workspace_id", "=", workspaceId).executeTakeFirst();
    return Number(row?.n ?? 0);
  }

  const storageRefusal = (bytes: number, used: number, storageBytes: number) =>
    refusal(413, `This needs ${mb(bytes)}, but the workspace has ${mb(Math.max(0, storageBytes - used))} of its ${mb(storageBytes)} left. Delete reports or files to make room.`);
  const reportsRefusal = (maxReports: number) => refusal(403, `This workspace holds up to ${maxReports} reports. Delete one to make room for another.`);

  async function refuseStorage(workspaceId: string, bytes: number): Promise<Refusal | null> {
    const own = await limits(workspaceId);
    if (own.storageBytes === null) return null;
    const used = await storageUsed(workspaceId);
    return used + bytes <= own.storageBytes ? null : storageRefusal(bytes, used, own.storageBytes);
  }

  return {
    limits,

    async usage(workspaceId: string): Promise<WorkspaceUsage> {
      const [own, reports, storageUsedBytes] = await Promise.all([limits(workspaceId), reportCount(workspaceId), storageUsed(workspaceId)]);
      return { ...own, reports, storageUsedBytes };
    },

    async refuseNewReport(workspaceId: string): Promise<Refusal | null> {
      const own = await limits(workspaceId);
      if (own.maxReports === null || (await reportCount(workspaceId)) < own.maxReports) return null;
      return reportsRefusal(own.maxReports);
    },

    /** One file's size: a file that is already stored needs no room, so `refuseStorage` is a separate step. */
    async refuseUploadSize(workspaceId: string, bytes: number, what = "This file is"): Promise<Refusal | null> {
      const own = await limits(workspaceId);
      if (bytes <= own.maxUploadBytes) return null;
      const limit = own.maxUploadBytes < serverCap ? `this workspace's ${mb(own.maxUploadBytes)} limit for one file` : `the ${mb(own.maxUploadBytes)} limit this server accepts`;
      return refusal(413, `${what} ${mb(bytes)}, over ${limit}.`, { limitMb: own.maxUploadBytes / MB });
    },

    refuseStorage,

    /**
     * Makes room for bytes a client uploads itself. They count from here until the report that uses them registers them
     * or gc collects them, so uploads that are never registered can't fill the server.
     */
    async reserveUpload(workspaceId: string, sha256: string, size: number): Promise<Refusal | null> {
      const own = await limits(workspaceId);
      const { storageBytes } = own;
      if (storageBytes === null) return null;
      if (await isUsed(workspaceId, sha256)) {
        await db.deleteFrom("pending_uploads").where("workspace_id", "=", workspaceId).where("sha256", "=", sha256).execute();
        return null;
      }
      const at = new Date().toISOString();
      return db.transaction().execute(async (trx) => {
        if (!(await holdWorkspace(trx, workspaceId))) return null;
        // The same bytes asked for again with a smaller size: the first signed URL still takes them all.
        const asked = await trx.selectFrom("pending_uploads").select("size").where("workspace_id", "=", workspaceId).where("sha256", "=", sha256).executeTakeFirst();
        const reserved = Math.max(size, Number(asked?.size ?? 0));
        const waiting = await trx
          .selectFrom("pending_uploads")
          .select((eb) => eb.fn.sum<number | string | null>("size").as("bytes"))
          .where("workspace_id", "=", workspaceId)
          .where("sha256", "!=", sha256)
          .executeTakeFirst();
        const used = (await storageUsed(workspaceId, trx)) + Number(waiting?.bytes ?? 0);
        if (used + reserved > storageBytes) return storageRefusal(reserved, used, storageBytes);
        await trx
          .insertInto("pending_uploads")
          .values({ workspace_id: workspaceId, sha256, size: reserved, created_at: at })
          .onConflict((oc) => oc.columns(["workspace_id", "sha256"]).doUpdateSet({ size: reserved, created_at: at }))
          .execute();
        return null;
      });
    },

    /** Whether a sheet's new snapshot fits once it replaces the one `binding` holds. `guardFor` still decides. */
    async refuseSheet(workspaceId: string, binding: Replaced, next: { hash: string; size: number }): Promise<Refusal | null> {
      const { storageBytes } = await limits(workspaceId);
      if (storageBytes === null || (await isUsed(workspaceId, next.hash, binding))) return null;
      const [before, others] = await Promise.all([storageUsed(workspaceId), storageUsed(workspaceId, db, binding)]);
      const after = others + next.size;
      return after > before && after > storageBytes ? storageRefusal(next.size, others, storageBytes) : null;
    },

    /**
     * The enforcing check, for every write that can add a report or count new bytes. Early checks like `refuseStorage`
     * only give a clear answer sooner: requests sent together each pass them. The guard runs inside the write's
     * transaction, after the write, and rolls it back with `LimitExceeded` if it went over. A write that adds nothing
     * passes even over a limit. The extension is asked first, outside the transaction, since it may use the database.
     */
    async guardFor(workspaceId: string, opts: { newReport?: boolean } = {}): Promise<WriteGuard | undefined> {
      const own = await limits(workspaceId);
      const maxReports = opts.newReport ? own.maxReports : null;
      const { storageBytes } = own;
      if (storageBytes === null && maxReports === null) return undefined;
      return async (trx, write) => {
        const before = storageBytes === null ? 0 : await storageUsed(workspaceId, trx);
        const result = await write();
        if (maxReports !== null && (await reportCount(workspaceId, trx)) > maxReports) throw new LimitExceeded(reportsRefusal(maxReports));
        if (storageBytes !== null) {
          const after = await storageUsed(workspaceId, trx);
          if (after > before && after > storageBytes) throw new LimitExceeded(storageRefusal(after - before, before, storageBytes));
        }
        return result;
      };
    },

    /** Bytes a copy of `reportId` would add to `to`: what the report uses now that `to` doesn't hold yet. */
    async bytesToCopy(from: string, reportId: string, to: string): Promise<number> {
      const row = await db
        .selectFrom("blobs")
        .select((eb) => eb.fn.sum<number | string | null>("size").as("bytes"))
        .where("workspace_id", "=", from)
        .where((eb) =>
          eb.or([
            eb.exists(eb.selectFrom("blob_refs").select("sha256").whereRef("blob_refs.sha256", "=", "blobs.sha256").where("blob_refs.workspace_id", "=", from).where("blob_refs.owner_kind", "=", "report").where("blob_refs.owner_id", "=", reportId)),
            eb.exists(eb.selectFrom("report_files").select("sha256").whereRef("report_files.sha256", "=", "blobs.sha256").where("report_files.workspace_id", "=", from).where("report_files.report_id", "=", reportId)),
          ]),
        )
        .where((eb) => eb.not(eb.exists(eb.selectFrom("blobs as held").select("held.sha256").whereRef("held.sha256", "=", "blobs.sha256").where("held.workspace_id", "=", to))))
        .executeTakeFirst();
      return Number(row?.bytes ?? 0);
    },
  };
}
