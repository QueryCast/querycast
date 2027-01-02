// Keep free of React and DOM imports.
import type { Report } from "../document/types";
import type { BoundSources } from "./boundSources";

export type ReportSummary = {
  id: string;
  name: string;
  /** Starts at 1; incremented on every save or rename. Passed as baseRev for optimistic locking. */
  rev: number;
  createdAt: string;
  updatedAt: string;
  /** Count of broken sources on the reader's own Google connection. */
  brokenSources?: number;
  /** The operator took it down, so its links and grants don't open it. */
  takenDown?: boolean;
  /** A saved data source rather than a report: it opens on the Data page. */
  savedSource?: boolean;
};

export type StoredReport = ReportSummary & {
  report: Report;
  /** `manage` is false for shared-with-me editors. */
  access?: { role: "view" | "edit"; manage: boolean };
  bindings?: BoundSources;
  /** For an edit brought back from this device: the saved report it was made on, or `null` when that isn't known. */
  editedFrom?: Report | null;
};

export type SharedReportSummary = ReportSummary & { owner: string | null };

/** A saved earlier state of a report. `by`: who saved it, when the server knows. */
export type ReportVersion = { id: string; rev: number; kind: "edit" | "close" | "restore"; createdAt: string; by: string | null };

/** What a read-only page shows instead of the saved report. */
export type ReportPreview = ReportVersion | { kind: "proposal"; change: AiChange; sources: ProposedSources };

export type ReportVersionList = { currentRev: number; versions: ReportVersion[] };

export type SaveResult =
  | { ok: true; summary: ReportSummary }
  | { ok: false; reason: "conflict"; currentRev: number }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "error"; error: string; retryable?: boolean };

/** What an AI tool changed in a report, or wants to change (`proposed`). */
export type AiChange = { id: string; reportId: string; tool: string; status: "applied" | "proposed"; summary: string; createdAt: string; revAfter: number | null };

/** Saved data a proposal adds, by the source's id in the report. The report can read it only once the change is applied. */
export type ProposedSources = Record<string, string>;

export type AiChangeReports = { change: AiChange; before: Report; after: Report; sources: ProposedSources };

export type SaveOptions = {
  keepalive?: boolean;
};

export interface ReportRepository {
  list(): Promise<ReportSummary[]>;
  get(id: string): Promise<StoredReport | null>;
  /** Keeps `report.id` if free, otherwise assigns a fresh id; always read the id from the result. */
  create(report: Report): Promise<StoredReport>;
  /** Optimistic-locked by `baseRev`. Never rejects: failures return `{ ok: false }`. */
  save(id: string, report: Report, baseRev: number, options?: SaveOptions): Promise<SaveResult>;
  rename(id: string, name: string): Promise<ReportSummary | null>;
  duplicate(id: string): Promise<ReportSummary | null>;
  delete(id: string): Promise<void>;
  listShared(): Promise<SharedReportSummary[]>;
  saveCopy(id: string): Promise<ReportSummary>;
  /** For editors. Newest first. */
  listVersions(id: string): Promise<ReportVersionList>;
  getVersion(id: string, versionId: string): Promise<(StoredReport & { version: ReportVersion }) | null>;
  /** Saves the version's content (under the current name) as the newest revision, optimistic-locked by `baseRev`. */
  restoreVersion(id: string, versionId: string, baseRev: number): Promise<SaveResult>;
  /** For editors: the saved revision and what AI tools did, without the document. `null` when the server can't say. */
  sync(id: string): Promise<{ rev: number; changes: AiChange[] } | null>;
  /** `null` once it was applied, undone or turned down. */
  getAiChange(id: string, changeId: string): Promise<AiChangeReports | null>;
  settleAiChange(id: string, changeId: string): Promise<void>;
}

export interface FileRepository {
  put(reportId: string, fileId: string, file: File): Promise<void>;
  get(reportId: string, fileId: string): Promise<File | null>;
  delete(reportId: string, fileId: string): Promise<void>;
  list(reportId: string): Promise<string[]>;
  /** Whether the person's workspace stores these bytes. */
  has(sha256: string): Promise<boolean>;
  /** Reads exact content-addressed bytes by sha256; `reportId` scopes the workspace lookup. */
  getByHash(sha256: string, name: string, type: string, reportId?: string): Promise<File | null>;
}
