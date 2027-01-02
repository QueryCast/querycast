/**
 * Enforces the limits `ServerExtensions.limitsFor` sets; with no extension there are none beyond --max-snapshot-mb.
 * Storage counts the distinct bytes currently held by saved reports, uploaded files, bound sheets and pending uploads.
 * Old versions also hold bytes, but nobody can see or delete them, so they don't count against a limit.
 */

import type { ExpressionBuilder } from "kysely";
import type { BlobStore } from "./blobs/blobStore";
import { referencesOf } from "./blobs/refs";
import type { Db, Schema } from "./db/schema";
import { holdWorkspace } from "./db/workspaceLock";
import type { ServerExtensions } from "./extensions";
import { uuidv7 } from "./ids";
import { keepersOf } from "./sources/links";
import type { Settings } from "./settings";

const MB = 1024 * 1024;

/** `null` is no limit. */
export type EffectiveLimits = {
  maxReports: number | null;
  storageBytes: number | null;
  maxUploadBytes: number;
  upgradeUrl?: string;
  manageUrl?: string;
};

export type WorkspaceUsage = EffectiveLimits & { reports: number; storageUsedBytes: number };

/** `limit` tells the client to show `error` as it is. */
export type Refusal = { status: 403 | 413 | 429; body: { error: string; limit: true; limitMb?: number; upgradeUrl?: string } };

/**
 * Runs `write` inside the caller's transaction, which already holds the workspace row, and can roll it back by
 * throwing `LimitExceeded`.
 */
export type WriteGuard = <T>(trx: Db, write: () => Promise<T>) => Promise<T>;

export type StagedBlob = { id: string; sha256: string };

export class LimitExceeded extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.body.error);
  }
}

const mb = (bytes: number) => `${Number((bytes / MB).toFixed(1))} MB`;

const liveBlob = (eb: ExpressionBuilder<Schema, "blobs">) =>
  eb.or([
    eb.exists(
      eb
        .selectFrom("blob_refs")
        .select("blob_refs.sha256")
        .whereRef("blob_refs.workspace_id", "=", "blobs.workspace_id")
        .whereRef("blob_refs.sha256", "=", "blobs.sha256")
        .where("blob_refs.owner_kind", "=", "report"),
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
  ]);

const refusal = (status: Refusal["status"], error: string, extra: { limitMb?: number; upgradeUrl?: string } = {}): Refusal => ({
  status,
  body: { error, limit: true, ...(extra.limitMb !== undefined && { limitMb: extra.limitMb }), ...(extra.upgradeUrl && { upgradeUrl: extra.upgradeUrl }) },
});

const UPLOAD_PREFIX = "upload:";
const STAGE_PREFIX = "stage:";
const DELETING_PREFIX = "deleting:";
const UPLOAD_PATTERN = `${UPLOAD_PREFIX}%`;
export const DELETING_PATTERN = `${DELETING_PREFIX}%`;
/** Well past the blob store's per-delete timeout so a crashed process's lock clears automatically. */
export const DELETING_TTL_MS = 60_000;

export const uploadPendingId = (workspaceId: string, sha256: string) => `${UPLOAD_PREFIX}${workspaceId}:${sha256}`;
export const deletingPendingId = (workspaceId: string, sha256: string) => `${DELETING_PREFIX}${workspaceId}:${sha256}`;

/** Thrown when a concurrent gc or cleanup delete is actively removing these bytes from the blob store. */
export class BlobDeleting extends Error {
  constructor() {
    super("This file is being cleaned up. Try again in a moment.");
  }
}

export async function isBlobDeleting(
  db: Db,
  workspaceId: string,
  sha256: string,
  now: () => Date = () => new Date(),
): Promise<boolean> {
  const staleIso = new Date(now().getTime() - DELETING_TTL_MS).toISOString();
  const row = await db
    .selectFrom("pending_uploads")
    .select("id")
    .where("id", "=", deletingPendingId(workspaceId, sha256))
    .where("created_at", ">", staleIso)
    .executeTakeFirst();
  return Boolean(row);
}

/**
 * Records bytes the server is about to put into or register from the blob store, so `unstageBlobs` and gc won't delete
 * a blob a concurrent write is using and gc cleans it up if the process crashes. Unlike client `upload:` reservations,
 * unadmitted `stage:` rows are not counted in `storageUsed`, so concurrent stages can never inflate a guard baseline.
 * `null`: the workspace is gone. Throws `BlobDeleting` if a delete of the same bytes is currently in flight.
 */
export async function stageBlobs(
  db: Db,
  workspaceId: string,
  entries: readonly { sha256: string; size: number }[],
  now: () => Date = () => new Date(),
): Promise<StagedBlob[] | null> {
  if (entries.length === 0) return [];
  const nowDate = now();
  const at = nowDate.toISOString();
  const staleDeletingIso = new Date(nowDate.getTime() - DELETING_TTL_MS).toISOString();
  const unique = new Map<string, number>();
  for (const entry of entries) unique.set(entry.sha256, Math.max(unique.get(entry.sha256) ?? 0, entry.size));
  const shas = [...unique.keys()];
  const staged = [...unique.entries()].map(([sha256, size]) => ({ id: `${STAGE_PREFIX}${uuidv7()}`, sha256, size }));
  return db.transaction().execute(async (trx) => {
    if (!(await holdWorkspace(trx, workspaceId))) return null;
    await trx
      .deleteFrom("pending_uploads")
      .where("workspace_id", "=", workspaceId)
      .where("sha256", "in", shas)
      .where("id", "like", DELETING_PATTERN)
      .where("created_at", "<=", staleDeletingIso)
      .execute();
    const activeDelete = await trx
      .selectFrom("pending_uploads")
      .select("id")
      .where("workspace_id", "=", workspaceId)
      .where("sha256", "in", shas)
      .where("id", "like", DELETING_PATTERN)
      .executeTakeFirst();
    if (activeDelete) throw new BlobDeleting();
    await trx
      .insertInto("pending_uploads")
      .values(staged.map(({ id, sha256, size }) => ({ id, workspace_id: workspaceId, sha256, size, created_at: at })))
      .execute();
    return staged.map(({ id, sha256 }) => ({ id, sha256 }));
  });
}

/**
 * Removes staged rows and deletes their bytes from the blob store only when nothing else holds or stages them. Blob
 * store I/O runs after the transaction commits, fenced by a short-lived `deleting:` row so concurrent writers wait or
 * retry rather than racing with an in-flight delete.
 */
export async function unstageBlobs(
  db: Db,
  blobs: Pick<BlobStore, "delete">,
  workspaceId: string,
  staged: readonly StagedBlob[],
  now: () => Date = () => new Date(),
): Promise<void> {
  if (staged.length === 0) return;
  const nowDate = now();
  const at = nowDate.toISOString();
  const staleDeletingIso = new Date(nowDate.getTime() - DELETING_TTL_MS).toISOString();
  const ids = staged.map((s) => s.id);
  const uniqueShas = [...new Set(staged.map((s) => s.sha256))];
  const toDelete = await db.transaction().execute(async (trx) => {
    if (!(await holdWorkspace(trx, workspaceId))) return [];
    await trx.deleteFrom("pending_uploads").where("id", "in", ids).execute();
    await trx
      .deleteFrom("pending_uploads")
      .where("workspace_id", "=", workspaceId)
      .where("sha256", "in", uniqueShas)
      .where("id", "like", DELETING_PATTERN)
      .where("created_at", "<=", staleDeletingIso)
      .execute();
    const doomed: { sha256: string; lockId: string }[] = [];
    for (const sha256 of uniqueShas) {
      const held =
        (await trx.selectFrom("blobs").select("sha256").where("workspace_id", "=", workspaceId).where("sha256", "=", sha256).executeTakeFirst()) ??
        (await trx.selectFrom("pending_uploads").select("id").where("workspace_id", "=", workspaceId).where("sha256", "=", sha256).executeTakeFirst());
      if (!held) {
        const lockId = deletingPendingId(workspaceId, sha256);
        await trx.insertInto("pending_uploads").values({ id: lockId, workspace_id: workspaceId, sha256, size: 0, created_at: at }).execute();
        doomed.push({ sha256, lockId });
      }
    }
    return doomed;
  });
  let firstError: unknown;
  for (const { sha256, lockId } of toDelete) {
    try {
      await blobs.delete({ workspaceId, sha256 });
    } catch (error) {
      firstError ??= error;
    } finally {
      await db.deleteFrom("pending_uploads").where("id", "=", lockId).where("created_at", "=", at).execute().catch(() => undefined);
    }
  }
  if (firstError !== undefined) throw firstError;
}

export type Limits = ReturnType<typeof createLimits>;

export function createLimits(db: Db, settings: Pick<Settings, "maxSnapshotMb">, extensions?: ServerExtensions, now: () => Date = () => new Date()) {
  const serverCap = Math.floor(settings.maxSnapshotMb * MB);

  async function limits(workspaceId: string): Promise<EffectiveLimits> {
    const own = extensions?.limitsFor ? await extensions.limitsFor(workspaceId) : null;
    const fileBytes = own?.maxFileBytes ?? null;
    return {
      maxReports: own?.maxReports ?? null,
      storageBytes: own?.storageBytes ?? null,
      maxUploadBytes: fileBytes === null ? serverCap : Math.min(serverCap, fileBytes),
      ...(own?.upgradeUrl && { upgradeUrl: own.upgradeUrl }),
      ...(own?.manageUrl && { manageUrl: own.manageUrl }),
    };
  }

  async function storageUsed(workspaceId: string, executor: Db = db): Promise<number> {
    const live = await executor
      .selectFrom("blobs")
      .select((eb) => eb.fn.sum<number | string | null>("size").as("bytes"))
      .where("workspace_id", "=", workspaceId)
      .where(liveBlob)
      .executeTakeFirst();
    const pendingBySha = executor
      .selectFrom("pending_uploads")
      .select((eb) => ["pending_uploads.sha256", eb.fn.max<number | string>("pending_uploads.size").as("size")])
      .where("pending_uploads.workspace_id", "=", workspaceId)
      .where("pending_uploads.id", "like", UPLOAD_PATTERN)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("blobs")
              .select("blobs.sha256")
              .whereRef("blobs.workspace_id", "=", "pending_uploads.workspace_id")
              .whereRef("blobs.sha256", "=", "pending_uploads.sha256")
              .where(liveBlob),
          ),
        ),
      )
      .groupBy("pending_uploads.sha256")
      .as("pending");
    const pending = await executor
      .selectFrom(pendingBySha)
      .select((eb) => eb.fn.sum<number | string | null>("pending.size").as("bytes"))
      .executeTakeFirst();
    return Number(live?.bytes ?? 0) + Number(pending?.bytes ?? 0);
  }

  async function isCounted(workspaceId: string, sha256: string, executor: Db = db): Promise<boolean> {
    const live = await executor
      .selectFrom("blobs")
      .select("sha256")
      .where("workspace_id", "=", workspaceId)
      .where("sha256", "=", sha256)
      .where(liveBlob)
      .executeTakeFirst();
    if (live) return true;
    const pending = await executor
      .selectFrom("pending_uploads")
      .select("id")
      .where("workspace_id", "=", workspaceId)
      .where("sha256", "=", sha256)
      .where("id", "like", UPLOAD_PATTERN)
      .executeTakeFirst();
    return Boolean(pending);
  }

  async function reportCount(workspaceId: string, executor: Db = db): Promise<number> {
    const row = await executor.selectFrom("reports").select((eb) => eb.fn.countAll<number | string>().as("n")).where("workspace_id", "=", workspaceId).where("kind", "=", "report").executeTakeFirst();
    return Number(row?.n ?? 0);
  }

  const storageRefusal = (bytes: number, used: number, storageBytes: number, upgradeUrl?: string) =>
    refusal(413, `This needs ${mb(bytes)}, but the workspace has ${mb(Math.max(0, storageBytes - used))} of its ${mb(storageBytes)} left. Delete reports or files to make room.`, { upgradeUrl });
  const reportsRefusal = (maxReports: number, upgradeUrl?: string) =>
    refusal(403, `This workspace holds up to ${maxReports} reports. Delete one to make room for another.`, { upgradeUrl });

  async function refuseStorage(workspaceId: string, bytes: number): Promise<Refusal | null> {
    const own = await limits(workspaceId);
    if (own.storageBytes === null) return null;
    const used = await storageUsed(workspaceId);
    return used + bytes <= own.storageBytes ? null : storageRefusal(bytes, used, own.storageBytes, own.upgradeUrl);
  }

  return {
    limits,
    isCounted,

    async usage(workspaceId: string): Promise<WorkspaceUsage> {
      const [own, reports, storageUsedBytes] = await Promise.all([limits(workspaceId), reportCount(workspaceId), storageUsed(workspaceId)]);
      return { ...own, reports, storageUsedBytes };
    },

    async refuseNewReport(workspaceId: string): Promise<Refusal | null> {
      const own = await limits(workspaceId);
      if (own.maxReports === null || (await reportCount(workspaceId)) < own.maxReports) return null;
      return reportsRefusal(own.maxReports, own.upgradeUrl);
    },

    /** One file's size: a file that is already stored needs no room, so `refuseStorage` is a separate step. */
    async refuseUploadSize(workspaceId: string, bytes: number, what = "This file is"): Promise<Refusal | null> {
      const own = await limits(workspaceId);
      if (bytes <= own.maxUploadBytes) return null;
      const limit = own.maxUploadBytes < serverCap ? `this workspace's ${mb(own.maxUploadBytes)} limit for one file` : `the ${mb(own.maxUploadBytes)} limit this server accepts`;
      return refusal(413, `${what} ${mb(bytes)}, over ${limit}.`, {
        limitMb: own.maxUploadBytes / MB,
        ...(own.maxUploadBytes < serverCap && { upgradeUrl: own.upgradeUrl }),
      });
    },

    refuseStorage,

    /**
     * Makes room for bytes a client uploads itself. They count from here until a report registers them or gc collects
     * them, so uploads that are never registered can't fill the server, and a reserved upload is never later refused.
     */
    async reserveUpload(workspaceId: string, sha256: string, size: number): Promise<Refusal | null> {
      const { storageBytes, upgradeUrl } = await limits(workspaceId);
      if (storageBytes === null) return null;
      const nowDate = now();
      const at = nowDate.toISOString();
      const staleDeletingIso = new Date(nowDate.getTime() - DELETING_TTL_MS).toISOString();
      const id = uploadPendingId(workspaceId, sha256);
      try {
        await db.transaction().execute(async (trx) => {
          if (!(await holdWorkspace(trx, workspaceId))) return;
          await trx
            .deleteFrom("pending_uploads")
            .where("workspace_id", "=", workspaceId)
            .where("sha256", "=", sha256)
            .where("id", "like", DELETING_PATTERN)
            .where("created_at", "<=", staleDeletingIso)
            .execute();
          const activeDelete = await trx
            .selectFrom("pending_uploads")
            .select("id")
            .where("workspace_id", "=", workspaceId)
            .where("sha256", "=", sha256)
            .where("id", "like", DELETING_PATTERN)
            .executeTakeFirst();
          if (activeDelete) throw new BlobDeleting();
          // Already live in this workspace: needs no reservation, and must not linger after that report is deleted.
          const live = await trx
            .selectFrom("blobs")
            .select("sha256")
            .where("workspace_id", "=", workspaceId)
            .where("sha256", "=", sha256)
            .where(liveBlob)
            .executeTakeFirst();
          if (live) {
            await trx.deleteFrom("pending_uploads").where("id", "=", id).execute();
            return;
          }
          const before = await storageUsed(workspaceId, trx);
          // The same bytes asked for again with a smaller size: the first signed URL still takes them all.
          const existing = await trx.selectFrom("pending_uploads").select("size").where("id", "=", id).executeTakeFirst();
          if (!existing) {
            const pendingCount = Number(
              (
                await trx
                  .selectFrom("pending_uploads")
                  .select((eb) => eb.fn.countAll().as("n"))
                  .where("workspace_id", "=", workspaceId)
                  .where("id", "like", UPLOAD_PATTERN)
                  .executeTakeFirstOrThrow()
              ).n,
            );
            if (pendingCount >= 100) {
              throw new LimitExceeded(refusal(429, "Too many unfinished uploads in this workspace. Finish or retry later."));
            }
          }
          const reserved = Math.max(size, Number(existing?.size ?? 0));
          await trx
            .insertInto("pending_uploads")
            .values({ id, workspace_id: workspaceId, sha256, size: reserved, created_at: at })
            .onConflict((oc) => oc.column("id").doUpdateSet({ size: reserved, created_at: at }))
            .execute();
          const after = await storageUsed(workspaceId, trx);
          if (after > before && after > storageBytes) throw new LimitExceeded(storageRefusal(after - before, before, storageBytes, upgradeUrl));
        });
        return null;
      } catch (err) {
        if (err instanceof LimitExceeded) return err.refusal;
        throw err;
      }
    },

    /**
     * Conservative early check before putting a refreshed sheet's bytes in the blob store: uses an upper bound on what
     * replacing this source can free, so it never refuses a refresh that `guardFor` would accept.
     */
    async refuseSheet(workspaceId: string, reportId: string, dataSourceId: string, next: { hash: string; size: number }): Promise<Refusal | null> {
      const { storageBytes, upgradeUrl } = await limits(workspaceId);
      if (storageBytes === null || (await isCounted(workspaceId, next.hash))) return null;
      const oldHashes = new Set<string>();
      const binding = await db
        .selectFrom("sheet_bindings")
        .select("snapshot_hash")
        .where("workspace_id", "=", workspaceId)
        .where("report_id", "=", reportId)
        .where("data_source_id", "=", dataSourceId)
        .executeTakeFirst();
      if (binding?.snapshot_hash) oldHashes.add(binding.snapshot_hash);
      const file = await db
        .selectFrom("report_files")
        .select("sha256")
        .where("workspace_id", "=", workspaceId)
        .where("report_id", "=", reportId)
        .where("file_id", "=", dataSourceId)
        .executeTakeFirst();
      if (file?.sha256) oldHashes.add(file.sha256);
      const report = await db.selectFrom("reports").select("json").where("workspace_id", "=", workspaceId).where("id", "=", reportId).executeTakeFirst();
      if (report) {
        for (const { sourceId, hash } of referencesOf(report.json).snapshots) {
          if (sourceId === dataSourceId) oldHashes.add(hash);
        }
      }
      let maxFreed = 0;
      if (oldHashes.size > 0) {
        const row = await db
          .selectFrom("blobs")
          .select((eb) => eb.fn.sum<number | string | null>("size").as("bytes"))
          .where("workspace_id", "=", workspaceId)
          .where("sha256", "in", [...oldHashes])
          .where(liveBlob)
          .executeTakeFirst();
        maxFreed = Number(row?.bytes ?? 0);
      }
      const used = await storageUsed(workspaceId);
      const minAfter = used - maxFreed + next.size;
      return minAfter > used && minAfter > storageBytes ? storageRefusal(next.size, Math.max(0, used - maxFreed), storageBytes, upgradeUrl) : null;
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
      const { storageBytes, upgradeUrl } = own;
      if (storageBytes === null && maxReports === null) return undefined;
      return async (trx, write) => {
        const before = storageBytes === null ? 0 : await storageUsed(workspaceId, trx);
        const result = await write();
        if (maxReports !== null && (await reportCount(workspaceId, trx)) > maxReports) throw new LimitExceeded(reportsRefusal(maxReports, upgradeUrl));
        if (storageBytes !== null) {
          const after = await storageUsed(workspaceId, trx);
          if (after > before && after > storageBytes) throw new LimitExceeded(storageRefusal(after - before, before, storageBytes, upgradeUrl));
        }
        return result;
      };
    },

    /** Bytes a copy of `reportId` would add to `to`: what the report uses now that `to` doesn't already count. */
    async bytesToCopy(from: string, reportId: string, to: string): Promise<number> {
      const report = await db.selectFrom("reports").select("json").where("id", "=", reportId).executeTakeFirst();
      const named = new Set(report && referencesOf(report.json).fileIds);
      // One removed from the report stays linked for undo, and isn't copied.
      const kept = [reportId, ...[...(await keepersOf(db, reportId))].flatMap(([sourceId, savedId]) => (savedId !== null && named.has(sourceId) ? [savedId] : []))];
      const row = await db
        .selectFrom("blobs as src")
        .select((eb) => eb.fn.sum<number | string | null>("src.size").as("bytes"))
        .where("src.workspace_id", "=", from)
        .where((eb) =>
          eb.or([
            eb.exists(
              eb
                .selectFrom("blob_refs")
                .select("blob_refs.sha256")
                .whereRef("blob_refs.sha256", "=", "src.sha256")
                .where("blob_refs.workspace_id", "=", from)
                .where("blob_refs.owner_kind", "=", "report")
                .where("blob_refs.owner_id", "in", kept),
            ),
            eb.exists(
              eb
                .selectFrom("report_files")
                .select("report_files.sha256")
                .whereRef("report_files.sha256", "=", "src.sha256")
                .where("report_files.workspace_id", "=", from)
                .where("report_files.report_id", "in", kept),
            ),
            eb.exists(
              eb
                .selectFrom("sheet_bindings")
                .select("sheet_bindings.id")
                .whereRef("sheet_bindings.snapshot_hash", "=", "src.sha256")
                .where("sheet_bindings.workspace_id", "=", from)
                .where("sheet_bindings.report_id", "in", kept),
            ),
          ]),
        )
        .where((eb) =>
          eb.not(
            eb.or([
              eb.exists(eb.selectFrom("blobs").select("blobs.sha256").whereRef("blobs.sha256", "=", "src.sha256").where("blobs.workspace_id", "=", to).where(liveBlob)),
              eb.exists(
                eb
                  .selectFrom("pending_uploads")
                  .select("pending_uploads.sha256")
                  .whereRef("pending_uploads.sha256", "=", "src.sha256")
                  .where("pending_uploads.workspace_id", "=", to)
                  .where("pending_uploads.id", "like", UPLOAD_PATTERN),
              ),
            ]),
          ),
        )
        .executeTakeFirst();
      return Number(row?.bytes ?? 0);
    },
  };
}
