import { createEmptyReport } from "../document/factory";
import { parseReport, serializeReport } from "../document/serialize";
import type { Report } from "../document/types";
import { newReportId } from "../document/uuid";
import type { FileRepository, ReportRepository, ReportSummary, StoredReport } from "../persistence/repositories";

type ReportRecord = ReportSummary & { json: string };

const missing = (method: string) => () => Promise.reject(new Error(`The in-memory report store has no ${method}.`));

/** Stands in for the server's reports and files, keeping what `describeRepositoryContract` asserts. */
export function createMemoryRepositories() {
  const reportStore = new Map<string, ReportRecord>();
  const fileStore = new Map<string, File>();
  const now = () => new Date().toISOString();
  const summaryOf = ({ json: _json, ...summary }: ReportRecord): ReportSummary => summary;
  const read = ({ json }: ReportRecord): Report => {
    const parsed = parseReport(json);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.report;
  };
  const write = (record: ReportRecord, report: Report): ReportSummary => {
    const next = { ...record, name: report.name, rev: record.rev + 1, updatedAt: now(), json: serializeReport(report) };
    reportStore.set(record.id, next);
    return summaryOf(next);
  };

  const files: FileRepository = {
    put: async (reportId, fileId, file) => void fileStore.set(`${reportId}/${fileId}`, file),
    get: async (reportId, fileId) => fileStore.get(`${reportId}/${fileId}`) ?? null,
    delete: async (reportId, fileId) => void fileStore.delete(`${reportId}/${fileId}`),
    list: async (reportId) => [...fileStore.keys()].filter((key) => key.startsWith(`${reportId}/`)).map((key) => key.slice(reportId.length + 1)),
    getByHash: missing("getByHash"),
    has: missing("has"),
  };

  const reports: ReportRepository = {
    async list() {
      const all = [...reportStore.values()].map(summaryOf);
      return all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    },
    async get(id) {
      const record = reportStore.get(id);
      return record ? { ...summaryOf(record), report: read(record) } : null;
    },
    async create(given): Promise<StoredReport> {
      const id = reportStore.has(given.id) ? newReportId() : given.id;
      const report = { ...given, id };
      const at = now();
      const record = { id, name: report.name, rev: 1, createdAt: at, updatedAt: at, json: serializeReport(report) };
      reportStore.set(id, record);
      return { ...summaryOf(record), report };
    },
    async save(id, report, baseRev) {
      const record = reportStore.get(id);
      if (!record) return { ok: false, reason: "not-found" };
      if (record.rev !== baseRev) return { ok: false, reason: "conflict", currentRev: record.rev };
      return { ok: true, summary: write(record, { ...report, id }) };
    },
    async rename(id, name) {
      const record = reportStore.get(id);
      return record ? write(record, { ...read(record), name }) : null;
    },
    async duplicate(id) {
      const record = reportStore.get(id);
      if (!record) return null;
      const { report: _report, ...copy } = await reports.create({ ...createEmptyReport(), ...read(record), id: newReportId(), name: `${record.name} (copy)` });
      for (const fileId of await files.list(id)) await files.put(copy.id, fileId, (await files.get(id, fileId))!);
      return copy;
    },
    async delete(id) {
      reportStore.delete(id);
      for (const fileId of await files.list(id)) await files.delete(id, fileId);
    },
    listShared: missing("listShared"),
    async saveCopy(id) {
      const record = reportStore.get(id);
      if (!record) throw new Error("Report not found");
      const { report: _report, ...copy } = await reports.create({ ...createEmptyReport(), ...read(record), id: newReportId(), name: `Copy of ${record.name}` });
      for (const fileId of await files.list(id)) await files.put(copy.id, fileId, (await files.get(id, fileId))!);
      return copy;
    },
    listVersions: missing("listVersions"),
    getVersion: missing("getVersion"),
    restoreVersion: missing("restoreVersion"),
    async sync(id) {
      const record = reportStore.get(id);
      return record ? { rev: record.rev, changes: [] } : null;
    },
    getAiChange: missing("getAiChange"),
    settleAiChange: missing("settleAiChange"),
  };

  return { reports, files, reportStore, fileStore };
}
