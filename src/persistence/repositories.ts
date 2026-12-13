// Persistence contract shared by local (IndexedDB) and server (HTTP) repositories; keep free of React/DOM imports.
import type { Report } from "../document/types";
import type { BoundSources } from "./boundSources";

export type ReportSummary = {
  id: string;
  name: string;
  /** Starts at 1; incremented on every save or rename. Passed as baseRev for optimistic locking. */
  rev: number;
  createdAt: string;
  updatedAt: string;
  /** Server only: count of broken sources on the reader's own Google connection. */
  brokenSources?: number;
  /** Server only: the operator took it down, so its links and grants don't open it. */
  takenDown?: boolean;
};

export type StoredReport = ReportSummary & {
  report: Report;
  /** Server only: false `manage` for shared-with-me editors; omitted locally (full access). */
  access?: { role: "view" | "edit"; manage: boolean };
  bindings?: BoundSources;
};

export type SharedReportSummary = ReportSummary & { owner: string | null };

/** A saved earlier state of a report. `by`: who saved it, when the server knows. */
export type ReportVersion = { id: string; rev: number; kind: "edit" | "close" | "restore"; createdAt: string; by: string | null };

export type ReportVersionList = { currentRev: number; versions: ReportVersion[] };

export type SaveResult =
  | { ok: true; summary: ReportSummary }
  | { ok: false; reason: "conflict"; currentRev: number }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "error"; error: string };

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
  listShared?(): Promise<SharedReportSummary[]>;
  saveCopy?(id: string): Promise<ReportSummary>;
  /** Server only, for editors. Newest first. */
  listVersions?(id: string): Promise<ReportVersionList>;
  getVersion?(id: string, versionId: string): Promise<(StoredReport & { version: ReportVersion }) | null>;
  /** Saves the version's content (under the current name) as the newest revision, optimistic-locked by `baseRev`. */
  restoreVersion?(id: string, versionId: string, baseRev: number): Promise<SaveResult>;
}

export interface FileRepository {
  put(reportId: string, fileId: string, file: File): Promise<void>;
  get(reportId: string, fileId: string): Promise<File | null>;
  delete(reportId: string, fileId: string): Promise<void>;
  list(reportId: string): Promise<string[]>;
  /** Server only: reads exact content-addressed bytes by sha256; `reportId` scopes the workspace lookup. */
  getByHash?(sha256: string, name: string, type: string, reportId?: string): Promise<File | null>;
}
