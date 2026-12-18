import { createEmptyReport } from "../../src/document/factory";
import { parseReport, serializeReport } from "../../src/document/serialize";
import type { Report } from "../../src/document/types";
import type { ReportSummary, SaveResult } from "../../src/persistence/repositories";
import type { BlobStore } from "../blobs/blobStore";
import { blobKindOf } from "../blobs/kind";
import { deleteReportRefs, heldBlobs, holdBlobs, referencesOf, registered, writeRefs } from "../blobs/refs";
import { bindingsOfReport, dropRemovedSourceBindings, withBindingSnapshots } from "../bindings/store";
import { DEFAULT_WORKSPACE_ID, type BlobKind, type Db, type ReportsTable } from "../db/schema";
import { uuidv7 } from "../ids";
import type { WriteGuard } from "../limits";
import { PostgresAdapter } from "kysely";

/** The workspace was deleted, with its account, while a write to it was waiting. */
export class WorkspaceGone extends Error {}

export type StoredFile = { name: string; type: string; size: number; sha256: string };

export type PutFileResult = "ok" | "no-report" | "no-blob";

export type ReportStore = ReturnType<typeof createReportStore>;

export type StoredReportRow = ReportSummary & { report: Report };

export type ReportStoreOptions = {
  workspaceId?: string;
  now?: () => Date;
  blobs: Pick<BlobStore, "head" | "touch" | "copy">;
  /** Wraps every write that can add a report or bytes; see `createLimits().guardFor`. */
  guard?: WriteGuard | undefined;
};

const summaryOf = (row: ReportsTable): ReportSummary => ({
  id: row.id,
  name: row.name,
  rev: Number(row.rev),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(row.taken_down_at && { takenDown: true }),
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
  // Writes to one workspace take turns on its row, as SQLite's single writer already makes them, and so wait for
  // an account deletion that holds it rather than deadlocking with it.
  const guarded = <T>(write: (trx: Db) => Promise<T>): Promise<T> =>
    db.transaction().execute(async (trx) => {
      const held = await trx
        .selectFrom("workspaces")
        .select("id")
        .where("id", "=", workspaceId)
        .$if(trx.getExecutor().adapter instanceof PostgresAdapter, (query) => query.forNoKeyUpdate())
        .executeTakeFirst();
      if (!held) throw new WorkspaceGone();
      return options.guard ? options.guard(trx, () => write(trx)) : write(trx);
    });

  async function row(id: string): Promise<ReportsTable | undefined> {
    return inWorkspace(db.selectFrom("reports").selectAll()).where("id", "=", id).executeTakeFirst();
  }

  async function insert(report: Report, id: string, timestamp: string): Promise<ReportsTable | null> {
    const document: Report = { ...report, id };
    const values: ReportsTable = {
      id,
      workspace_id: workspaceId,
      name: document.name,
      owner: null,
      rev: 1,
      created_at: timestamp,
      updated_at: timestamp,
      json: serializeReport(document),
    };
    return guarded(async (trx) => {
      const result = await trx.insertInto("reports").values(values).onConflict((oc) => oc.column("id").doNothing()).executeTakeFirst();
      if (Number(result.numInsertedOrUpdatedRows ?? 0) === 0) return null;
      // Only someone who can read the whole workspace creates a report in it, so what it names is theirs to use.
      await holdBlobs(trx, workspaceId, id, await registered(trx, workspaceId, referencesOf(values.json).hashes));
      await writeRefs(trx, workspaceId, id, { kind: "report", id }, values.json);
      return values;
    });
  }

  return {
    async list(): Promise<ReportSummary[]> {
      const rows = await inWorkspace(db.selectFrom("reports").selectAll())
        .orderBy("updated_at", "desc")
        .orderBy("created_at", "desc")
        .orderBy("id", "asc")
        .execute();
      return rows.map(summaryOf);
    },

    async get(id: string): Promise<StoredReportRow | null> {
      const found = await row(id);
      return found ? { ...summaryOf(found), report: readReport(found) } : null;
    },

    async create(report: Report): Promise<StoredReportRow> {
      const timestamp = now().toISOString();
      let id = report.id || uuidv7();
      for (;;) {
        const inserted = await insert(report, id, timestamp);
        if (inserted) return { ...summaryOf(inserted), report: readReport(inserted) };
        id = uuidv7();
      }
    },

    /**
     * One compare-and-set UPDATE: of two saves from the same `baseRev`, exactly one matches the row. `restore`: the save
     * restores a version, so bindings of sources it removes wait out gc's grace.
     */
    async save(id: string, report: Report, baseRev: number, by: string | null = null, opts: { restore?: boolean } = {}): Promise<SaveResult> {
      const document: Report = { ...report, id };
      const at = now().toISOString();
      const updated = await guarded(async (trx) => {
        const previous = await inWorkspace(trx.selectFrom("reports").select("json"))
          .where("id", "=", id)
          .where("rev", "=", baseRev)
          .executeTakeFirst();
        const saved = await inWorkspace(trx.updateTable("reports"))
          .set({ name: document.name, rev: (eb) => eb("rev", "+", 1), updated_at: at, updated_by: by, json: serializeReport(document) })
          .where("id", "=", id)
          .where("rev", "=", baseRev)
          .returningAll()
          .executeTakeFirst();
        if (saved) {
          await writeRefs(trx, workspaceId, id, { kind: "report", id }, saved.json);
          await dropRemovedSourceBindings(trx, id, previous?.json ?? "{}", saved.json, opts.restore ? at : undefined);
        }
        return saved;
      });
      if (updated) return { ok: true, summary: summaryOf(updated) };
      const current = await row(id);
      if (!current) return { ok: false, reason: "not-found" };
      return { ok: false, reason: "conflict", currentRev: Number(current.rev) };
    },

    /** Last write wins, but still through a compare-and-set so the stored name and document never disagree. */
    async rename(id: string, name: string): Promise<ReportSummary | null> {
      for (;;) {
        const current = await row(id);
        if (!current) return null;
        const updated = await guarded(async (trx) => {
          const renamed = await inWorkspace(trx.updateTable("reports"))
            .set({ name, rev: (eb) => eb("rev", "+", 1), updated_at: now().toISOString(), json: serializeReport({ ...readReport(current), name }) })
            .where("id", "=", id)
            .where("rev", "=", current.rev)
            .returningAll()
            .executeTakeFirst();
          if (renamed) await writeRefs(trx, workspaceId, id, { kind: "report", id }, renamed.json);
          return renamed;
        });
        if (updated) return summaryOf(updated);
      }
    },

    async duplicate(id: string): Promise<ReportSummary | null> {
      return guarded(async (trx) => {
        const source = await trx.selectFrom("reports").selectAll().where("workspace_id", "=", workspaceId).where("id", "=", id).executeTakeFirst();
        if (!source) return null;
        // Bindings never travel: the copy keeps each bound source's last snapshot in its JSON instead.
        const bindings = await bindingsOfReport(trx, id);
        const copyId = uuidv7();
        const timestamp = now().toISOString();
        const document: Report = {
          ...createEmptyReport(),
          ...withBindingSnapshots(readReport(source), bindings),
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
        const files = await trx.selectFrom("report_files").selectAll().where("workspace_id", "=", workspaceId).where("report_id", "=", id).execute();
        for (const file of files) {
          await trx.insertInto("report_files").values({ ...file, size: Number(file.size), report_id: copyId, created_at: timestamp }).execute();
        }
        await holdBlobs(trx, workspaceId, copyId, [
          ...(await heldBlobs(trx, workspaceId, id, referencesOf(values.json).hashes)),
          ...files.map((file) => file.sha256),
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
      const source = await db.selectFrom("reports").selectAll().where("workspace_id", "=", from).where("id", "=", sourceId).executeTakeFirst();
      if (!source) return null;
      const bindings = await bindingsOfReport(db, sourceId);
      const copyId = uuidv7();
      const timestamp = now().toISOString();
      const document: Report = {
        ...createEmptyReport(),
        ...withBindingSnapshots(readReport(source), bindings),
        id: copyId,
        name: `Copy of ${source.name}`,
      };
      const copiedJson = serializeReport(document);
      // Only what the report references now: a copy never holds bytes its maker could not have read through the original.
      const { hashes: named, fileIds } = referencesOf(copiedJson);
      const hashes = await heldBlobs(db, from, sourceId, named);
      const files =
        fileIds.length === 0
          ? []
          : await db
              .selectFrom("report_files")
              .selectAll()
              .where("workspace_id", "=", from)
              .where("report_id", "=", sourceId)
              .where("file_id", "in", fileIds)
              .execute();
      const kinds = new Map<string, BlobKind>(hashes.map((sha) => [sha, "snapshot"]));
      for (const file of files) kinds.set(file.sha256, blobKindOf(file.type));
      // Bytes first, outside the transaction: a copy that fails later leaves unreferenced bytes for gc. Bytes already
      // gone from the original stay named in the copy, which asks for that data again just as the original would.
      const held = new Map<string, number>();
      for (const sha256 of kinds.keys()) {
        if (!(await options.blobs.copy({ workspaceId: from, sha256 }, workspaceId))) continue;
        const info = await options.blobs.head({ workspaceId, sha256 });
        if (info) held.set(sha256, info.size);
      }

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
      return guarded(async (trx) => {
        await trx.insertInto("reports").values(values).execute();
        for (const [sha256, size] of held) {
          await trx
            .insertInto("blobs")
            .values({ workspace_id: workspaceId, sha256, size, kind: kinds.get(sha256)!, created_at: timestamp })
            .onConflict((oc) => oc.columns(["workspace_id", "sha256"]).doNothing())
            .execute();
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
    },

    /** The blobs stay until gc finds nothing refers to them. */
    async delete(id: string): Promise<void> {
      await db.transaction().execute(async (trx) => {
        await deleteReportRefs(trx, workspaceId, id);
        await inWorkspace(trx.deleteFrom("reports")).where("id", "=", id).execute();
      });
    },

    /**
     * The report row is not touched, so this never conflicts with a save. `grantee`: the caller can open only this
     * report, so knowing the hash of data another one uses doesn't attach it here.
     */
    async putFile(reportId: string, fileId: string, file: Omit<StoredFile, "size">, by: string | null = null, opts: { grantee?: boolean } = {}): Promise<PutFileResult> {
      const stored = await options.blobs.head({ workspaceId, sha256: file.sha256 });
      if (!stored) return "no-blob";
      // Registering is a use: an old blob someone is re-registering must not be collected out from under them.
      await options.blobs.touch({ workspaceId, sha256: file.sha256 });
      return guarded(async (trx): Promise<PutFileResult> => {
        const owner = await trx.selectFrom("reports").select("id").where("workspace_id", "=", workspaceId).where("id", "=", reportId).executeTakeFirst();
        if (!owner) return "no-report";
        if (opts.grantee) {
          const known = await trx.selectFrom("blobs").select("kind").where("workspace_id", "=", workspaceId).where("sha256", "=", file.sha256).executeTakeFirst();
          if (known && known.kind !== "image" && (await heldBlobs(trx, workspaceId, reportId, [file.sha256])).length === 0) return "no-blob";
        }
        const timestamp = now().toISOString();
        await trx
          .insertInto("blobs")
          .values({ workspace_id: workspaceId, sha256: file.sha256, size: Number(stored.size), kind: blobKindOf(file.type), created_at: timestamp })
          .onConflict((oc) => oc.columns(["workspace_id", "sha256"]).doNothing())
          .execute();
        await holdBlobs(trx, workspaceId, reportId, [file.sha256]);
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
        return "ok";
      });
    },

    async getFile(reportId: string, fileId: string): Promise<StoredFile | null> {
      const found = await db
        .selectFrom("report_files")
        .select(["name", "type", "size", "sha256"])
        .where("workspace_id", "=", workspaceId)
        .where("report_id", "=", reportId)
        .where("file_id", "=", fileId)
        .executeTakeFirst();
      return found ? { name: found.name, type: found.type, size: Number(found.size), sha256: found.sha256 } : null;
    },

    async deleteFile(reportId: string, fileId: string): Promise<void> {
      await db.deleteFrom("report_files").where("workspace_id", "=", workspaceId).where("report_id", "=", reportId).where("file_id", "=", fileId).execute();
    },

    async listFiles(reportId: string): Promise<string[]> {
      const rows = await db.selectFrom("report_files").select("file_id").where("workspace_id", "=", workspaceId).where("report_id", "=", reportId).execute();
      return rows.map((r) => r.file_id);
    },
  };
}
