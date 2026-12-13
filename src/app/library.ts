import { setPickerTokenSource, setRuntimeGoogleConfig } from "../data/googleDrive";
import { useDocumentStore } from "../document/store";
import type { Report } from "../document/types";
import { createHttpFileRepository, createHttpReportRepository, type HttpRepositoryOptions } from "../persistence/httpRepositories";
import { createIdbStore } from "../persistence/kvStore";
import { createLocalFileRepository, type FileRecord } from "../persistence/localFiles";
import { createSnapshotCache, withSnapshotCache, type SnapshotCacheValue } from "../persistence/snapshotCache";
import { createLocalReportRepository, type StoredReportRecord } from "../persistence/localReports";
import { FILE_CACHE_STORE, REPORT_STORE, UNSAVED_STORE } from "../persistence/idb";
import { createLegacyFileCache } from "../persistence/migrateDraft";
import type { FileRepository, ReportRepository, ReportSummary, SharedReportSummary } from "../persistence/repositories";
import { readFileByHash, type ExpectedFile } from "../persistence/fileByHash";
import { createUnsavedBuffer, type UnsavedRecord } from "../persistence/unsavedBuffer";
import { useUiStore } from "../ui/store";
import { deleteAccount, takeAccountDeletedNotice } from "./account";
import { createReportSession } from "./session";
import { detectServer, type ServerConfig } from "./serverConfig";
import {
  BIGQUERY_CONNECT_SCOPE,
  gisPopupFlow,
  loadGoogleConnection,
  pickerAccessToken,
  preloadGoogleSignIn,
  type ConnectFlow,
  type GoogleConnectPurpose,
  type GoogleConnectionDeps,
} from "./googleConnection";
import type { BindingStatusDeps } from "./sheetBindings";
import { checkSignIn, takeSignInError, type SignInState } from "./signIn";

// Repositories chosen once at boot from /api/config (server or local IndexedDB, never mixed).
export type LibraryMode = "local" | "server";

const idbFiles = createIdbStore<FileRecord>(FILE_CACHE_STORE);
const localFiles = createLocalFileRepository(idbFiles);
const snapshotCache = createSnapshotCache({ store: createIdbStore<SnapshotCacheValue>(FILE_CACHE_STORE) });
const localReports = createLocalReportRepository({ store: createIdbStore<StoredReportRecord>(REPORT_STORE), files: localFiles });

let chosen: { mode: LibraryMode; reports: ReportRepository; files: FileRepository; config: ServerConfig | null } = {
  mode: "local",
  config: null,
  reports: localReports,
  files: localFiles,
};
export const hasSignIn = () => chosen.config?.auth === "accounts";
export const hasPersonalWorkspace = () => chosen.config?.signIn?.workspaces === "personal";
let signedInEmail: string | null = null;
export const accountEmail = () => signedInEmail;

export function deleteSignedInAccount(): Promise<void> {
  return deleteAccount({ fetch: (url, init) => fetch(url, init), storage: sessionStore(), leave: () => window.location.assign("/") });
}

function sessionStore(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  try {
    return window.sessionStorage;
  } catch {
    return { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  }
}

let deletedNotice: boolean | null = null;
export function accountJustDeleted(): boolean {
  if (deletedNotice === null) {
    deletedNotice = takeAccountDeletedNotice(sessionStore());
  }
  return deletedNotice;
}

let activeShareToken: string | null = null;
export const setActiveShareToken = (token: string | null): void => {
  activeShareToken = token;
};
export const getActiveShareToken = (): string | null => activeShareToken;
export const isShareViewSession = (): boolean => activeShareToken !== null;
export const serverAuthMode = (): ServerConfig["auth"] | null => chosen.config?.auth ?? null;
export const googleConnectOffered = (): boolean => chosen.config?.googleConnect === true && !isShareViewSession();
export const postgresOffered = (): boolean => chosen.config?.postgres === true && !isShareViewSession();
export const googleConnectionDeps = (): GoogleConnectionDeps => ({ fetch: (url, init) => fetch(url, init) });
export const bindingStatusDeps = (): BindingStatusDeps => ({
  fetch: (url, init) => fetch(url, init),
  shareToken: () => activeShareToken,
});
export function googleConnectFlow(purpose: GoogleConnectPurpose = "sheets"): ConnectFlow | null {
  const clientId = chosen.config?.google?.clientId;
  if (!clientId) return null;
  return purpose === "bigquery"
    ? gisPopupFlow(clientId, { scope: BIGQUERY_CONNECT_SCOPE, includeGrantedScopes: true })
    : gisPopupFlow(clientId, { includeGrantedScopes: true });
}
export function warmGoogleConnect(): void {
  if (!googleConnectOffered()) return;
  preloadGoogleSignIn();
  void loadGoogleConnection(googleConnectionDeps()).catch(() => undefined);
}
let initialised: Promise<LibraryMode> | null = null;

export function initLibrary(): Promise<LibraryMode> {
  initialised ??= detectServer().then(async (config) => {
    if (config) {
      const auth: HttpRepositoryOptions = { shareToken: () => activeShareToken };
      chosen = {
        mode: "server",
        reports: createHttpReportRepository(auth),
        files: withSnapshotCache(createHttpFileRepository(auth), snapshotCache),
        config,
      };
      setRuntimeGoogleConfig(config.google ?? null);
      setPickerTokenSource(config.googleConnect && config.google?.apiKey ? () => pickerAccessToken(googleConnectionDeps(), googleConnectFlow) : null);
    }
    return chosen.mode;
  });
  return initialised;
}

let ownLibrary = true;
export const hasOwnLibrary = (): boolean => ownLibrary;

const rewriteSearch = (search: string) =>
  window.history.replaceState(null, "", `${window.location.pathname}${search}${window.location.hash}`);

export const takeUrlSignInError = () => takeSignInError(window.location.search, rewriteSearch);

export async function resolveSignIn(): Promise<SignInState> {
  const state = await checkSignIn({
    auth: chosen.config?.auth ?? null,
    search: window.location.search,
    me: () => fetch("/api/me"),
    rewrite: rewriteSearch,
  });
  if (state.kind === "ok") {
    ownLibrary = state.library;
    signedInEmail = state.email;
  }
  return state;
}

/** From `GET /api/me` on a server that limits workspaces. `null` is no limit. */
export type WorkspaceUsage = {
  reports: number;
  maxReports: number | null;
  storageUsedBytes: number;
  storageBytes: number | null;
  /** Where the workspace's owner raises the limits. */
  upgradeUrl?: string;
};

export type LibraryContents = { reports: ReportSummary[] | null; shared: SharedReportSummary[]; usage: WorkspaceUsage | null };

async function loadUsage(): Promise<WorkspaceUsage | null> {
  if (chosen.config?.auth !== "accounts" || !ownLibrary) return null;
  const res = await fetch("/api/me");
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as { limits?: WorkspaceUsage } | null;
  return body?.limits ?? null;
}

export async function loadLibrary(): Promise<LibraryContents> {
  const repository = chosen.reports;
  const [reports, shared, usage] = await Promise.all([
    ownLibrary ? repository.list() : Promise.resolve(null),
    repository.listShared && chosen.config?.auth === "accounts" ? repository.listShared() : Promise.resolve([]),
    loadUsage().catch(() => null),
  ]);
  return { reports, shared, usage };
}

export async function saveCopyOfOpenReport(reportId: string): Promise<ReportSummary> {
  flushAutosave();
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (reportSession.status() === "saving") {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop();
        resolve();
      };
      const timer = setTimeout(done, 15_000);
      const stop = reportSession.subscribeStatus((status) => {
        if (status !== "saving") done();
      });
    });
  }
  return reportRepository.saveCopy!(reportId);
}

export const canSaveCopies = (): boolean => chosen.mode === "server" && ownLibrary && Boolean(chosen.reports.saveCopy);

export const libraryMode = (): LibraryMode => chosen.mode;

export const serverConfig = (): ServerConfig | null => chosen.config;

export const snapshotsEnabled = (): boolean => chosen.mode === "server";

export const snapshotLimitMb = (): number | null => chosen.config?.maxSnapshotMb ?? null;

export const fileRepository: FileRepository = {
  put: (reportId, fileId, file) => chosen.files.put(reportId, fileId, file),
  get: (reportId, fileId) => chosen.files.get(reportId, fileId),
  delete: (reportId, fileId) => chosen.files.delete(reportId, fileId),
  list: (reportId) => chosen.files.list(reportId),
};

const VERSIONS_NEED_SERVER = "Version history needs a server.";

export const reportRepository: ReportRepository = {
  list: () => chosen.reports.list(),
  get: (id) => chosen.reports.get(id),
  create: (report) => chosen.reports.create(report),
  save: (id, report, baseRev, options) => chosen.reports.save(id, report, baseRev, options),
  rename: (id, name) => chosen.reports.rename(id, name),
  duplicate: (id) => chosen.reports.duplicate(id),
  delete: (id) => chosen.reports.delete(id),
  listShared: () => chosen.reports.listShared?.() ?? Promise.resolve([]),
  saveCopy: (id) => chosen.reports.saveCopy?.(id) ?? Promise.reject(new Error("Saving a copy needs a server.")),
  listVersions: (id) => chosen.reports.listVersions?.(id) ?? Promise.reject(new Error(VERSIONS_NEED_SERVER)),
  getVersion: (id, versionId) => chosen.reports.getVersion?.(id, versionId) ?? Promise.reject(new Error(VERSIONS_NEED_SERVER)),
  restoreVersion: (id, versionId, baseRev) =>
    chosen.reports.restoreVersion?.(id, versionId, baseRev) ?? Promise.resolve({ ok: false, reason: "error", error: VERSIONS_NEED_SERVER }),
};

/** The browser-only library keeps no versions. */
export const hasVersionHistory = (): boolean => chosen.mode === "server" && Boolean(chosen.reports.listVersions);

export const unsavedBuffer = createUnsavedBuffer(createIdbStore<UnsavedRecord>(UNSAVED_STORE));

export const reportSession = createReportSession({
  reports: reportRepository,
  files: fileRepository,
  buffer: () => (chosen.mode === "server" ? unsavedBuffer : null),
  // A retry after an outage has no caller to tell; offline just keeps retrying quietly. "Changed elsewhere" is the
  // session's pending conflict (the dialog), not a toast.
  onBackgroundResult: (result) => {
    if (!result.ok && result.reason !== "error" && result.reason !== "conflict") useUiStore.getState().setAutosaveError(result.error);
  },
});

export function notifyReportClosed(reportId: string): void {
  if (chosen.mode !== "server") return;
  const url = `/api/reports/${encodeURIComponent(reportId)}/close`;
  try {
    navigator.sendBeacon(url);
  } catch {
  }
}

export const legacyFileCache = createLegacyFileCache(idbFiles);

export function cacheFile(fileId: string, file: File, report: Report = useDocumentStore.getState().report): void {
  void reportSession.cacheFile(report, fileId, file).catch(() => undefined);
}

export function storeFile(fileId: string, file: File, report: Report = useDocumentStore.getState().report): Promise<void> {
  return reportSession.cacheFile(report, fileId, file);
}

export function readCachedFile(report: Pick<Report, "id">, fileId: string): Promise<File | null> {
  return reportSession.readFile(report, fileId).catch(() => null);
}

export function readFileWithHash(report: Pick<Report, "id">, fileId: string, expected: ExpectedFile): Promise<File | null> {
  const files = chosen.files; // only a server's repository reads by hash
  const getByHash = files.getByHash ? (sha256: string, name: string, type: string) => files.getByHash!(sha256, name, type, report.id) : undefined;
  return readFileByHash({ getByHash, getById: () => readCachedFile(report, fileId) }, expected);
}

let flushHandler: (() => void) | null = null;

export function registerAutosaveFlush(fn: (() => void) | null): void {
  flushHandler = fn;
}

export function flushAutosave(): void {
  flushHandler?.();
}
