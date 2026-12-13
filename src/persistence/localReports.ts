import { createEmptyReport } from "../document/factory";
import { newReportId } from "../document/uuid";
import { parseReport, serializeReport } from "../document/serialize";
import type { Report } from "../document/types";
import { formatSaveError } from "./autosave";
import type { KeyValueStore } from "./kvStore";
import type {
  FileRepository,
  ReportRepository,
  ReportSummary,
  SaveResult,
  StoredReport,
} from "./repositories";

export type StoredReportRecord = ReportSummary & { json: string };

export type LocalReportRepositoryOptions = {
  store: KeyValueStore<StoredReportRecord>;
  files: FileRepository;
  now?: () => Date;
};

function summaryOf({ json: _json, ...summary }: StoredReportRecord): ReportSummary {
  return summary;
}

export function createLocalReportRepository(options: LocalReportRepositoryOptions): ReportRepository {
  const { store, files } = options;
  const now = options.now ?? (() => new Date());

  function toStored(record: StoredReportRecord): StoredReport {
    const parsed = parseReport(record.json);
    if (!parsed.ok) throw new Error(`Report "${record.name}" could not be read: ${parsed.error}`);
    return { ...summaryOf(record), report: parsed.report };
  }

  function withIdentity(report: Report, id: string): Report {
    return { ...report, id };
  }

  return {
    async list() {
      const all = await store.getAll();
      return all
        .map(summaryOf)
        .sort(
          (a, b) =>
            b.updatedAt.localeCompare(a.updatedAt) ||
            b.createdAt.localeCompare(a.createdAt) ||
            a.id.localeCompare(b.id),
        );
    },

    async get(id) {
      const record = await store.get(id);
      return record ? toStored(record) : null;
    },

    async create(report) {
      const timestamp = now().toISOString();
      let id = report.id;
      // Claim the id atomically; a taken id means a different report, so try a fresh one.
      for (;;) {
        const document = withIdentity(report, id);
        const record: StoredReportRecord = {
          id,
          name: document.name,
          rev: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
          json: serializeReport(document),
        };
        const claimed = await store.update<boolean>(id, (current) =>
          current ? { result: false } : { write: record, result: true },
        );
        if (claimed) return { ...summaryOf(record), report: document };
        id = newReportId();
      }
    },

    async save(id, report, baseRev): Promise<SaveResult> {
      let json: string;
      const document = withIdentity(report, id);
      try {
        json = serializeReport(document);
      } catch (err) {
        return { ok: false, reason: "error", error: formatSaveError(err) };
      }
      try {
        return await store.update<SaveResult>(id, (current) => {
          if (!current) return { result: { ok: false, reason: "not-found" } };
          if (current.rev !== baseRev) {
            return { result: { ok: false, reason: "conflict", currentRev: current.rev } };
          }
          const next: StoredReportRecord = {
            ...current,
            name: document.name,
            rev: current.rev + 1,
            updatedAt: now().toISOString(),
            json,
          };
          return { write: next, result: { ok: true, summary: summaryOf(next) } };
        });
      } catch (err) {
        return { ok: false, reason: "error", error: formatSaveError(err) };
      }
    },

    async rename(id, name) {
      return store.update<ReportSummary | null>(id, (current) => {
        if (!current) return { result: null };
        const parsed = parseReport(current.json);
        if (!parsed.ok) throw new Error(`Report "${current.name}" could not be read: ${parsed.error}`);
        const next: StoredReportRecord = {
          ...current,
          name,
          rev: current.rev + 1,
          updatedAt: now().toISOString(),
          json: serializeReport({ ...parsed.report, name }),
        };
        return { write: next, result: summaryOf(next) };
      });
    },

    async duplicate(id) {
      const source = await store.get(id);
      if (!source) return null;
      const parsed = parseReport(source.json);
      if (!parsed.ok) throw new Error(`Report "${source.name}" could not be read: ${parsed.error}`);
      const copy = await this.create({
        ...createEmptyReport(),
        ...parsed.report,
        id: newReportId(),
        name: `${source.name} (copy)`,
      });
      for (const fileId of await files.list(id)) {
        const file = await files.get(id, fileId);
        if (file) await files.put(copy.id, fileId, file);
      }
      return summaryOf({ ...copy, json: "" });
    },

    async delete(id) {
      await store.delete(id);
      for (const fileId of await files.list(id)) await files.delete(id, fileId);
    },
  };
}
