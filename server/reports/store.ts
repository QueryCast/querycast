import { createHash } from "node:crypto";
import { createEmptyReport } from "../../src/document/factory";
import { parseReport, serializeReport } from "../../src/document/serialize";
import type { DataSource, Report } from "../../src/document/types";
import type { ReportSummary, SaveResult } from "../../src/persistence/repositories";
import { SHA256_PATTERN, type BlobStore } from "../blobs/blobStore";
import { blobKindOf } from "../blobs/kind";
import { deleteReportRefs, heldBlobs, holdBlobs, readableBlobs, referencesOf, registered, writeRefs } from "../blobs/refs";
import { bindingsOfReport, keepRemovedSourceBindings, withBindingSnapshots } from "../bindings/store";
import { keeperOf, keepersOf, readThrough, withSavedData } from "../sources/links";
import { changeSaved, copyLinks, keepAlike, linkAll, linkSame, saveSources, settleKeeper, settleSaved, type SourceChange } from "../sources/saved";
import { DEFAULT_WORKSPACE_ID, type BlobKind, type Db, type ReportsTable } from "../db/schema";
import { holdWorkspace } from "../db/workspaceLock";
import { uuidv7 } from "../ids";
import { BlobDeleting, stageBlobs, unstageBlobs, uploadPendingId, type WriteGuard } from "../limits";

/** The workspace was deleted, with its account, while a write to it was waiting. */
export class WorkspaceGone extends Error {}

export type StoredFile = { name: string; type: string; size: number; sha256: string };

/** `unproved`: these bytes are someone's data that the caller can't read, so they have to show that they have them. */
export type PutFileResult = "ok" | "no-report" | "no-blob" | "unproved";

/** Who registers bytes by naming their hash. Left out when the server read the bytes itself. */
export type Registrant = {
  person: string | null;
  /** Can open only this report. */
  guest: boolean;
  /** The sha256 of the report's id followed by the bytes. */
  proof?: string;
  /** Stops checking the proof. */
  signal?: AbortSignal;
};

export type ReportStore = ReturnType<typeof createReportStore>;

export type SavedRevision = { rev: number; previousJson: string; json: string };

export type StoredReportRow = ReportSummary & { report: Report };

export type ReportStoreOptions = {
  workspaceId?: string;
  now?: () => Date;
  blobs: Pick<BlobStore, "head" | "touch" | "copy" | "delete" | "stream">;
  /** Wraps every write that can add a report or bytes; see `createLimits().guardFor`. */
  guard?: WriteGuard | undefined;
};

export type CreateOptions = {
  /** Saved sources the report names, which `by` may use. */
  links?: readonly string[];
  /** Makes a saved source rather than a report; whose it is until it is known to be everyone's. */
  savedSourceOf?: string;
};

export type SaveExtras = {
  /** Saved sources the report is gaining, which `by` may use. */
  links?: readonly string[];
  /** Runs in the same transaction once the row is written, and stops the save by throwing. */
  within?: (trx: Db, saved: SavedRevision) => Promise<void>;
};

/** An upload for a data source, which goes wherever the source is kept by the time it is stored. */
export type SourceUpload = Pick<SourceChange, "person" | "manage" | "fits"> & { data: Pick<DataSource, "snapshot" | "rowCount"> & Partial<Pick<DataSource, "fileName" | "workbookSheet">> };

/** What the report's own data is: a saved source's is the saved source's, and goes when that does. */
async function ownSnapshots(db: Db, reportId: string, json: string): Promise<string[]> {
  const keepers = await keepersOf(db, reportId);
  return [...new Set(referencesOf(json).snapshots.filter(({ sourceId }) => !keepers.has(sourceId)).map(({ hash }) => hash))];
}

const SUMMARY_COLUMNS = ["id", "name", "rev", "created_at", "updated_at", "taken_down_at", "kind"] as const;
type SummaryRow = Pick<ReportsTable, (typeof SUMMARY_COLUMNS)[number]>;

const summaryOf = (row: SummaryRow): ReportSummary => ({
  id: row.id,
  name: row.name,
  rev: Number(row.rev),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(row.taken_down_at && { takenDown: true }),
  ...(row.kind === "data" && { savedSource: true }),
});

function readReport(row: ReportsTable): Report {
  const parsed = parseReport(row.json);
  if (!parsed.ok) throw new Error(`Report "${row.name}" could not be read: ${parsed.error}`);
  return parsed.report;
}

export function createReportStore(db: Db, options: ReportStoreOptions) {
  const workspaceId = options.workspaceId ?? DEFAULT_WORKSPACE_ID;
  const now = options.now ?? (() => new Date());
  const inWorkspace = <Q extends { where: (...args: any[]) => Q }>(query: Q): Q => query.where("workspace_id", "=", workspaceId);
  const guarded = <T>(write: (trx: Db) => Promise<T>): Promise<T> =>
    db.transaction().execute(async (trx) => {
      if (!(await holdWorkspace(trx, workspaceId))) throw new WorkspaceGone();
      return options.guard ? options.guard(trx, () => write(trx)) : write(trx);
    });

  async function row(id: string): Promise<ReportsTable | undefined> {
    const found = await inWorkspace(db.selectFrom("reports").selectAll()).where("id", "=", id).executeTakeFirst();
    return found && { ...found, json: await withSavedData(db, id, found.json) };
  }

  async function proofOf(reportId: string, sha256: string, signal?: AbortSignal): Promise<string | null> {
    const bytes = await options.blobs.stream({ workspaceId, sha256 });
    if (!bytes) return null;
    const hash = createHash("sha256").update(reportId);
    for await (const chunk of bytes as unknown as AsyncIterable<Uint8Array>) {
      if (signal?.aborted) return null;
      hash.update(chunk);
    }
    return hash.digest("hex");
  }

  async function insert(report: Report, id: string, timestamp: string, by: string | null, opts: CreateOptions): Promise<ReportsTable | null> {
    const document: Report = { ...report, id };
    const values: ReportsTable = {
      id,
      workspace_id: workspaceId,
      name: document.name,
      owner: null,
      rev: 1,
      created_at: timestamp,
      updated_at: timestamp,
      updated_by: by,
      json: serializeReport(document),
      ...(opts.savedSourceOf !== undefined && { kind: "data" as const, owner: opts.savedSourceOf }),
    };
    return guarded(async (trx) => {
      const result = await trx.insertInto("reports").values(values).onConflict((oc) => oc.column("id").doNothing()).executeTakeFirst();
      if (Number(result.numInsertedOrUpdatedRows ?? 0) === 0) return null;
      await linkAll(trx, { workspaceId, reportId: id, by, at: timestamp }, opts.links ?? []);
      await linkSame(trx, { workspaceId, reportId: id, by, at: timestamp }, document);
      await holdBlobs(trx, workspaceId, id, await readableBlobs(trx, workspaceId, by, await registered(trx, workspaceId, await ownSnapshots(trx, id, values.json))));
      await writeRefs(trx, workspaceId, id, { kind: "report", id }, values.json);
      return values;
    });
  }

  return {
    async list(): Promise<ReportSummary[]> {
      const rows = await inWorkspace(db.selectFrom("reports").select(SUMMARY_COLUMNS))
        .where("kind", "=", "report")
        .orderBy("updated_at", "desc")
        .orderBy("created_at", "desc")
        .orderBy("id", "asc")
        .execute();
      return rows.map(summaryOf);
    },

    async summary(id: string): Promise<ReportSummary | null> {
      const found = await inWorkspace(db.selectFrom("reports").select(SUMMARY_COLUMNS)).where("id", "=", id).executeTakeFirst();
      return found ? summaryOf(found) : null;
    },

    /** The document as stored, left unread until asked. */
    async stored(id: string): Promise<{ summary: ReportSummary; json: string; read(): Report } | null> {
      const found = await row(id);
      return found ? { summary: summaryOf(found), json: found.json, read: () => readReport(found) } : null;
    },

    async get(id: string): Promise<StoredReportRow | null> {
      const found = await row(id);
      return found ? { ...summaryOf(found), report: readReport(found) } : null;
    },

    async create(report: Report, by: string | null = null, opts: CreateOptions = {}): Promise<StoredReportRow> {
      const timestamp = now().toISOString();
      let id = report.id || uuidv7();
      for (;;) {
        const inserted = await insert(report, id, timestamp, by, opts);
        if (inserted) return { ...summaryOf(inserted), report: readReport(inserted) };
        id = uuidv7();
      }
    },

    /** One compare-and-set UPDATE: of two saves from the same `baseRev`, exactly one matches the row. */
    async save(id: string, report: Report, baseRev: number, by: string | null = null, { links = [], within }: SaveExtras = {}): Promise<SaveResult> {
      const at = now().toISOString();
      const updated = await guarded(async (trx) => {
        const previous = await inWorkspace(trx.selectFrom("reports").select(["json", "kind", "name"]))
          .where("id", "=", id)
          .where("rev", "=", baseRev)
          .executeTakeFirst();
        await linkAll(trx, { workspaceId, reportId: id, by, at }, previous ? links : []);
        const saving: Report = { ...report, id };
        const document = previous?.kind === "data" ? await settleSaved(trx, { workspaceId, id, by }, previous, saving) : saving;
        const nextJson = serializeReport(document);
        const saved = await inWorkspace(trx.updateTable("reports"))
          .set({ name: document.name, rev: (eb) => eb("rev", "+", 1), updated_at: at, updated_by: by, json: nextJson })
          .where("id", "=", id)
          .where("rev", "=", baseRev)
          .returning(SUMMARY_COLUMNS)
          .executeTakeFirst();
        if (saved) {
          await writeRefs(trx, workspaceId, id, { kind: "report", id }, nextJson);
          await keepRemovedSourceBindings(trx, id, previous!.json, nextJson, at);
          if (previous!.kind !== "data") {
            await saveSources(trx, { workspaceId, reportId: id, by, at }, document);
            const before = parseReport(previous!.json);
            if (before.ok) await keepAlike(trx, { workspaceId, reportId: id, by, at }, before.report, document);
          }
          await within?.(trx, { rev: Number(saved.rev), previousJson: previous!.json, json: nextJson });
        }
        return saved;
      });
      if (updated) return { ok: true, summary: summaryOf(updated) };
      const current = await inWorkspace(db.selectFrom("reports").select("rev")).where("id", "=", id).executeTakeFirst();
      if (!current) return { ok: false, reason: "not-found" };
      return { ok: false, reason: "conflict", currentRev: Number(current.rev) };
    },

    /** Serialised with other workspace writes under `holdWorkspace`, so rename never overwrites a concurrent snapshot preservation. */
    async rename(id: string, name: string): Promise<ReportSummary | null> {
      return guarded(async (trx) => {
        const current = await inWorkspace(trx.selectFrom("reports").selectAll()).where("id", "=", id).executeTakeFirst();
        if (!current) return null;
        const nextJson = serializeReport({ ...readReport(current), name });
        const renamed = await inWorkspace(trx.updateTable("reports"))
          .set({ name, rev: (eb) => eb("rev", "+", 1), updated_at: now().toISOString(), json: nextJson })
          .where("id", "=", id)
          .where("rev", "=", current.rev)
          .returning(SUMMARY_COLUMNS)
          .executeTakeFirst();
        if (renamed) await writeRefs(trx, workspaceId, id, { kind: "report", id }, nextJson);
        return renamed ? summaryOf(renamed) : null;
      });
    },

    /** `by`: whose saved sources the copy goes on using. */
    async duplicate(id: string, by: string | null = null): Promise<ReportSummary | null> {
      return guarded(async (trx) => {
        const source = await trx.selectFrom("reports").selectAll().where("workspace_id", "=", workspaceId).where("id", "=", id).where("kind", "=", "report").executeTakeFirst();
        if (!source) return null;
        // Bindings never travel: the copy keeps each bound source's last snapshot in its JSON instead.
        const bindings = await bindingsOfReport(trx, id);
        const copyId = uuidv7();
        const timestamp = now().toISOString();
        const document: Report = {
          ...createEmptyReport(),
          ...withBindingSnapshots(readReport({ ...source, json: await withSavedData(trx, id, source.json) }), bindings),
          id: copyId,
          name: `${source.name} (copy)`,
        };
        const values: ReportsTable = {
          id: copyId,
          workspace_id: workspaceId,
          name: document.name,
          owner: source.owner,
          rev: 1,
          created_at: timestamp,
          updated_at: timestamp,
          json: serializeReport(document),
        };
        await trx.insertInto("reports").values(values).execute();
        const { fileIds } = referencesOf(values.json);
        await copyLinks(trx, id, { workspaceId, reportId: copyId, by, at: timestamp }, fileIds);
        const files = await trx.selectFrom("report_files").selectAll().where("workspace_id", "=", workspaceId).where("report_id", "=", id).execute();
        for (const file of files.filter((candidate) => fileIds.includes(candidate.file_id))) {
          await trx.insertInto("report_files").values({ ...file, size: Number(file.size), report_id: copyId, created_at: timestamp }).execute();
        }
        await holdBlobs(trx, workspaceId, copyId, [
          ...(await heldBlobs(trx, workspaceId, id, await ownSnapshots(trx, id, values.json))),
          ...files.filter((file) => fileIds.includes(file.file_id)).map((file) => file.sha256),
        ]);
        await writeRefs(trx, workspaceId, copyId, { kind: "report", id: copyId }, values.json);
        return summaryOf(values);
      });
    },

    /**
     * Blobs are per workspace, so the bytes the copy names are copied here first. Versions, share links, grants and
     * bindings stay with the original.
     */
    async copyFrom(from: string, sourceId: string, by: string | null = null): Promise<ReportSummary | null> {
      const source = await db.selectFrom("reports").selectAll().where("workspace_id", "=", from).where("id", "=", sourceId).where("kind", "=", "report").executeTakeFirst();
      if (!source) return null;
      const bindings = await bindingsOfReport(db, sourceId);
      const kept = await readThrough(db, sourceId);
      const copyId = uuidv7();
      const timestamp = now().toISOString();
      const document: Report = {
        ...createEmptyReport(),
        ...withBindingSnapshots(readReport({ ...source, json: await withSavedData(db, sourceId, source.json) }), bindings),
        id: copyId,
        name: `Copy of ${source.name}`,
      };
      const copiedJson = serializeReport(document);
      // Only what the report references now: a copy never holds bytes its maker could not have read through the original.
      const { hashes: named, fileIds } = referencesOf(copiedJson);
      const hashes = await heldBlobs(db, from, kept, named);
      const files =
        fileIds.length === 0
          ? []
          : await db
              .selectFrom("report_files")
              .selectAll()
              .where("workspace_id", "=", from)
              .where("report_id", "in", kept)
              .where("file_id", "in", fileIds)
              .execute();
      const kinds = new Map<string, BlobKind>(hashes.map((sha) => [sha, "snapshot"]));
      for (const file of files) kinds.set(file.sha256, blobKindOf(file.type));
      const allShas = [...kinds.keys()];
      const sourceSizes =
        allShas.length === 0
          ? []
          : await db.selectFrom("blobs").select(["sha256", "size"]).where("workspace_id", "=", from).where("sha256", "in", allShas).execute();
      const sizeBySha = new Map(sourceSizes.map((row) => [row.sha256, Number(row.size)]));
      const staged = await stageBlobs(
        db,
        workspaceId,
        allShas.map((sha256) => ({ sha256, size: sizeBySha.get(sha256) ?? 0 })),
        now,
      );
      if (!staged) throw new WorkspaceGone();

      const held = new Map<string, number>();
      const values: ReportsTable = {
        id: copyId,
        workspace_id: workspaceId,
        name: document.name,
        owner: null,
        rev: 1,
        created_at: timestamp,
        updated_at: timestamp,
        updated_by: by,
        json: copiedJson,
      };
      try {
        // Bytes first, outside the transaction. Bytes already gone from the original stay named in the copy, which asks
        // for that data again just as the original would.
        for (const sha256 of allShas) {
          if (!(await options.blobs.copy({ workspaceId: from, sha256 }, workspaceId))) continue;
          const info = await options.blobs.head({ workspaceId, sha256 });
          if (info) held.set(sha256, info.size);
        }
        const summary = await guarded(async (trx) => {
          await trx.insertInto("reports").values(values).execute();
          for (const [sha256, size] of held) {
            await trx
              .insertInto("blobs")
              .values({ workspace_id: workspaceId, sha256, size, kind: kinds.get(sha256)!, created_at: timestamp })
              .onConflict((oc) => oc.columns(["workspace_id", "sha256"]).doNothing())
              .execute();
          }
          const copiedStageIds = staged.filter((s) => held.has(s.sha256)).map((s) => s.id);
          if (copiedStageIds.length > 0) {
            await trx.deleteFrom("pending_uploads").where("id", "in", copiedStageIds).execute();
          }
          await holdBlobs(trx, workspaceId, copyId, [...held.keys()]);
          for (const file of files) {
            if (!held.has(file.sha256)) continue;
            await trx
              .insertInto("report_files")
              .values({ ...file, workspace_id: workspaceId, size: Number(file.size), report_id: copyId, created_at: timestamp, created_by: by })
              .execute();
          }
          await writeRefs(trx, workspaceId, copyId, { kind: "report", id: copyId }, values.json);
          return summaryOf(values);
        });
        const missing = staged.filter((s) => !held.has(s.sha256));
        if (missing.length > 0) await unstageBlobs(db, options.blobs, workspaceId, missing, now).catch(() => undefined);
        return summary;
      } catch (error) {
        await unstageBlobs(db, options.blobs, workspaceId, staged, now).catch(() => undefined);
        throw error;
      }
    },

    /** The blobs stay until gc finds nothing refers to them. */
    async delete(id: string): Promise<void> {
      await db.transaction().execute(async (trx) => {
        if (!(await holdWorkspace(trx, workspaceId))) return;
        await deleteReportRefs(trx, workspaceId, id);
        await inWorkspace(trx.deleteFrom("reports")).where("id", "=", id).where("kind", "=", "report").execute();
      });
    },

    /** The report row is not touched, so this never conflicts with a save. */
    async putFile(
      toReport: string,
      fileId: string,
      file: Omit<StoredFile, "size">,
      by: string | null = null,
      opts: { from?: Registrant; stagedIds?: readonly string[]; source?: SourceUpload } = {},
    ): Promise<PutFileResult> {
      const key = { workspaceId, sha256: file.sha256 };
      let ownStageId: string | null = null;
      if (!opts.stagedIds?.length) {
        // Reserve before touching the blob store so gc and `unstageBlobs` can't delete the bytes while we check them.
        let staged;
        try {
          staged = await stageBlobs(db, workspaceId, [{ sha256: file.sha256, size: 0 }], now);
        } catch (error) {
          if (error instanceof BlobDeleting) return "no-blob";
          throw error;
        }
        if (!staged) throw new WorkspaceGone();
        ownStageId = staged[0]!.id;
      }
      try {
        const stored = await options.blobs.head(key);
        if (!stored) return "no-blob";
        // Registering is a use: an old blob someone is re-registering must not be collected out from under them.
        await options.blobs.touch(key);
        const { from } = opts;
        const mayName = async (within: Db) => {
          if (!from) return true;
          const known = await within.selectFrom("blobs").select("kind").where("workspace_id", "=", workspaceId).where("sha256", "=", file.sha256).executeTakeFirst();
          if (!known || known.kind === "image") return true;
          const readable = from.guest ? await heldBlobs(within, workspaceId, await readThrough(within, toReport), [file.sha256]) : await readableBlobs(within, workspaceId, from.person, [file.sha256]);
          return readable.length > 0;
        };
        // Checking a proof reads all the bytes, so only when one is needed, and before the workspace is held.
        const proved = from?.proof !== undefined && SHA256_PATTERN.test(from.proof) && !(await mayName(db)) && from.proof === (await proofOf(toReport, file.sha256, from.signal));
        let retiredInTx = false;
        const result = await guarded(async (trx): Promise<PutFileResult> => {
          retiredInTx = false;
          const owner = await trx.selectFrom("reports").select("json").where("workspace_id", "=", workspaceId).where("id", "=", toReport).executeTakeFirst();
          if (!owner) return "no-report";
          const reportId = opts.source ? await settleKeeper(trx, { workspaceId, reportId: toReport, dataSourceId: fileId, ...opts.source }) : toReport;
          if (!proved && !(await mayName(trx))) return "unproved";
          if (from) {
            const keeper = await keeperOf(trx, toReport, fileId);
            if (keeper !== null && keeper !== toReport && (await heldBlobs(trx, workspaceId, keeper, [file.sha256])).length > 0) return "ok";
          }
          const timestamp = now().toISOString();
          await trx
            .insertInto("blobs")
            .values({ workspace_id: workspaceId, sha256: file.sha256, size: Number(stored.size), kind: blobKindOf(file.type), created_at: timestamp })
            .onConflict((oc) => oc.columns(["workspace_id", "sha256"]).doNothing())
            .execute();
          await holdBlobs(trx, workspaceId, reportId, [file.sha256]);
          const retireIds = ownStageId ? [ownStageId, uploadPendingId(workspaceId, file.sha256)] : [...opts.stagedIds!];
          await trx.deleteFrom("pending_uploads").where("id", "in", retireIds).execute();
          retiredInTx = true;
          const values = {
            workspace_id: workspaceId,
            report_id: reportId,
            file_id: fileId,
            name: file.name,
            type: file.type,
            size: stored.size,
            sha256: file.sha256,
            created_at: timestamp,
            created_by: by,
          };
          await trx
            .insertInto("report_files")
            .values(values)
            .onConflict((oc) =>
              oc.columns(["report_id", "file_id"]).doUpdateSet({ name: values.name, type: values.type, size: values.size, sha256: values.sha256, created_at: values.created_at, created_by: by }),
            )
            .execute();
          if (opts.source) await changeSaved(trx, reportId, timestamp, (ds) => ({ ...ds, ...opts.source!.data }));
          // An import's files come after the report that names them, and nothing may save it again.
          const named = from && !from.guest && blobKindOf(file.type) === "snapshot" ? parseReport(owner.json) : null;
          if (named?.ok) await saveSources(trx, { workspaceId, reportId, by, at: timestamp }, named.report);
          return "ok";
        });
        if (result === "ok" && retiredInTx) ownStageId = null;
        return result;
      } finally {
        if (ownStageId) {
          await db.deleteFrom("pending_uploads").where("id", "=", ownStageId).execute().catch(() => undefined);
        }
      }
    },

    async getFile(reportId: string, fileId: string): Promise<StoredFile | null> {
      const keeper = await keeperOf(db, reportId, fileId);
      const found = keeper && (await db
        .selectFrom("report_files")
        .select(["name", "type", "size", "sha256"])
        .where("workspace_id", "=", workspaceId)
        .where("report_id", "=", keeper)
        .where("file_id", "=", fileId)
        .executeTakeFirst());
      return found ? { name: found.name, type: found.type, size: Number(found.size), sha256: found.sha256 } : null;
    },

    async deleteFile(reportId: string, fileId: string): Promise<void> {
      await db.deleteFrom("report_files").where("workspace_id", "=", workspaceId).where("report_id", "=", reportId).where("file_id", "=", fileId).execute();
    },

    /** An editor deletes the listed files its report doesn't name, so one that only an AI change names is left out. */
    async listFiles(reportId: string): Promise<string[]> {
      const rows = await db.selectFrom("report_files").select("file_id").where("workspace_id", "=", workspaceId).where("report_id", "=", reportId).execute();
      const changes = await db.selectFrom("ai_changes").select(["before_json", "after_json"]).where("report_id", "=", reportId).execute();
      const kept = new Set(changes.flatMap((change) => [change.before_json, change.after_json]).flatMap((json) => (json ? referencesOf(json).fileIds : [])));
      return rows.map((r) => r.file_id).filter((fileId) => !kept.has(fileId));
    },
  };
}
