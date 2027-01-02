import { setPickerTokenSource, setRuntimeGoogleConfig } from "../data/googleDrive";
import { useDocumentStore } from "../document/store";
import type { LiveSourceKind, Report } from "../document/types";
import { createHttpFileRepository, createHttpReportRepository } from "../persistence/httpRepositories";
import { takeEarlyFetch } from "../persistence/earlyFetch";
import { createIdbStore } from "../persistence/kvStore";
import { UNSAVED_STORE } from "../persistence/idb";
import type { ReportSummary, SharedReportSummary, StoredReport } from "../persistence/repositories";
import { createUnsavedBuffer, type UnsavedRecord } from "../persistence/unsavedBuffer";
import { useUiStore } from "../ui/store";
import { deleteAccount, openAccountUrl, takeAccountDeletedNotice } from "./account";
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
import { checkSignIn, takeSignInError, type MeLimits, type SignInState } from "./signIn";

let config: ServerConfig | null = null;
export const hasSignIn = () => config?.auth === "accounts";
export const hasPersonalWorkspace = () => config?.signIn?.workspaces === "personal";
let signedInEmail: string | null = null;
export const accountEmail = () => signedInEmail;
let currentUsage: WorkspaceUsage | null = null;
let usageLoaded = false;
export const workspaceManageUrl = () => currentUsage?.manageUrl ?? null;

export function openPlanUrl(url: string): Promise<void> {
  return openAccountUrl(url, {
    fetch: (target, init) => fetch(target, init),
    navigate: (target) => window.location.assign(target),
    reload: () => window.location.reload(),
  });
}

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
export const serverAuthMode = (): ServerConfig["auth"] | null => config?.auth ?? null;
export const googleConnectOffered = (): boolean => config?.googleConnect === true && !isShareViewSession();
export const liveConnectorOffered = (kind: LiveSourceKind): boolean => config?.liveConnectors.includes(kind) === true && !isShareViewSession();
export const googleConnectionDeps = (): GoogleConnectionDeps => ({ fetch: (url, init) => fetch(url, init) });
export const bindingStatusDeps = (): BindingStatusDeps => ({
  fetch: (url, init) => fetch(url, init),
  shareToken: () => activeShareToken,
});
export function googleConnectFlow(purpose: GoogleConnectPurpose = "sheets"): ConnectFlow | null {
  const clientId = config?.google?.clientId;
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
let initialised: Promise<void> | null = null;

/** Rejects while the server can't be reached; the next call asks again. */
export function initLibrary(): Promise<void> {
  initialised ??= detectServer((url) => takeEarlyFetch("config") ?? fetch(url)).then(
    (found) => {
      config = found;
      setRuntimeGoogleConfig(found.google ?? null);
      setPickerTokenSource(found.googleConnect && found.google?.apiKey ? () => pickerAccessToken(googleConnectionDeps(), googleConnectFlow) : null);
    },
    (error: unknown) => {
      initialised = null;
      throw error;
    },
  );
  return initialised;
}

let ownLibrary = true;
export const hasOwnLibrary = (): boolean => ownLibrary;

const rewriteSearch = (search: string) =>
  window.history.replaceState(null, "", `${window.location.pathname}${search}${window.location.hash}`);

export const takeUrlSignInError = () => takeSignInError(window.location.search, rewriteSearch);

export async function resolveSignIn(): Promise<SignInState> {
  const state = await checkSignIn({
    auth: config?.auth ?? null,
    search: window.location.search,
    me: () => takeEarlyFetch("me") ?? fetch("/api/me"),
    rewrite: rewriteSearch,
  });
  if (state.kind === "ok") {
    ownLibrary = state.library;
    signedInEmail = state.email;
    currentUsage = state.limits ?? null;
    usageLoaded = config?.auth === "accounts";
  }
  return state;
}

/** From `GET /api/me` on a server that limits workspaces. `null` is no limit. */
export type WorkspaceUsage = MeLimits;

export type LibraryContents = { reports: ReportSummary[] | null; shared: SharedReportSummary[]; usage: WorkspaceUsage | null };

async function loadUsage(force = false): Promise<WorkspaceUsage | null> {
  if (config?.auth !== "accounts" || !ownLibrary) return null;
  if (!force && usageLoaded) return currentUsage;
  const res = await fetch("/api/me");
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as { limits?: WorkspaceUsage } | null;
  currentUsage = body?.limits ?? null;
  usageLoaded = true;
  return currentUsage;
}

export async function loadLibrary(options: { refreshUsage?: boolean } = {}): Promise<LibraryContents> {
  const [reports, shared, usage] = await Promise.all([
    ownLibrary ? reportRepository.list() : Promise.resolve(null),
    config?.auth === "accounts" ? reportRepository.listShared() : Promise.resolve([]),
    loadUsage(Boolean(options.refreshUsage)).catch(() => null),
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
  return reportRepository.saveCopy(reportId);
}

export const canSaveCopies = (): boolean => ownLibrary;

export const serverConfig = (): ServerConfig | null => config;

const repositoryOptions = { shareToken: () => activeShareToken };
export const fileRepository = createHttpFileRepository(repositoryOptions);
export const reportRepository = createHttpReportRepository(repositoryOptions);

export const unsavedBuffer = createUnsavedBuffer(createIdbStore<UnsavedRecord>(UNSAVED_STORE));

let takenInHandler: ((remote: StoredReport, before: Report) => void) | null = null;

/** Called once a save made elsewhere is in the open report, for what is kept beside the document. */
export function registerTakenIn(fn: (remote: StoredReport, before: Report) => void): void {
  takenInHandler = fn;
}

/** As `registerTakenIn`, for what an AI tool's change brought in. */
export const tookIn = (remote: StoredReport, before: Report): void => takenInHandler?.(remote, before);

export const reportSession = createReportSession({
  reports: reportRepository,
  files: fileRepository,
  buffer: unsavedBuffer,
  open: {
    current: () => useDocumentStore.getState().report,
    takeIn: (base, remote, merged) => {
      const before = useDocumentStore.getState().report;
      useDocumentStore.getState().takeInRemote(base, remote.report, merged);
      takenInHandler?.(remote, before);
    },
  },
  // A retry after an outage has no caller to tell; offline just keeps retrying quietly. "Changed elsewhere" is the
  // session's pending conflict (the dialog), not a toast.
  onBackgroundResult: (result) => {
    if (result.ok) useUiStore.getState().setAutosaveError(null);
    else if (result.reason !== "conflict" && (result.reason !== "error" || result.retryable === false)) {
      useUiStore.getState().setAutosaveError(result.error);
    }
  },
});

export function notifyReportClosed(reportId: string): void {
  const url = `/api/reports/${encodeURIComponent(reportId)}/close`;
  try {
    navigator.sendBeacon(url);
  } catch {
  }
}

export function readCachedFile(report: Pick<Report, "id">, fileId: string): Promise<File | null> {
  return reportSession.readFile(report, fileId).catch(() => null);
}

let flushHandler: (() => void) | null = null;

export function registerAutosaveFlush(fn: (() => void) | null): void {
  flushHandler = fn;
}

export function flushAutosave(): void {
  flushHandler?.();
}
