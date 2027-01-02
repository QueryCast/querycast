import { useEffect, useRef, useState } from "react";
import {
  isEmbedRoute,
  loadInitialReport,
  parseProposalRoute,
  parseReportRouteId,
  parseSavedSourceRouteId,
  parseShareRouteToken,
  parseVersionRoute,
  prefetchInitialQueries,
  reportHasECharts,
  type InitialReportLoad,
} from "../app/earlyStart";
import { openDatabase } from "../persistence/idb";
import { preloadECharts } from "../widgets/charts/EChart";
import { createInFlightGuard } from "../app/inFlight";
import {
  accountJustDeleted,
  canSaveCopies,
  hasOwnLibrary,
  hasSignIn,
  initLibrary,
  loadLibrary,
  reportRepository,
  reportSession,
  resolveSignIn,
  takeUrlSignInError,
  serverConfig,
  setActiveShareToken,
  type LibraryContents,
} from "../app/library";
import { loadProposal } from "../app/aiChanges";
import { readConnectRequest, type ConnectRequest } from "../app/aiConnections";
import { listSavedSources, savedSourcePath } from "../app/savedSources";
import { joinEditLink, resolveShareLink } from "../app/shareLinks";
import { createEmptyReport } from "../document/factory";
import type { ReportPreview } from "../persistence/repositories";
import type { SavedSourceView } from "../persistence/savedSources";
import { SAMPLE_REPORT_HASH, SAMPLE_REPORT_NAME } from "../data/sampleReport";
import { useUiStore } from "../ui/store";
import { App, ReportLoadingShell } from "./App";
import { ConnectToolPage } from "./ConnectToolPage";
import { DataPage } from "./DataPage";
import { LibraryError, LibraryLoading, LibraryNotFound, LibraryPage, ShareLinkStatusPage } from "./LibraryPage";
import { SavedDataPage } from "./SavedDataPage";
import { NotAllowedPage, SetPasswordPage, SignInPage } from "./SignInPage";

type Page =
  | { kind: "loading" }
  | ({ kind: "library" } & LibraryContents)
  | {
      kind: "report";
      initialReport: InitialReportLoad;
      shareViewOnly: boolean;
      preview?: ReportPreview;
      madeWithBadge?: boolean;
      abuseEmail?: string | null;
      embedded?: boolean;
    }
  | { kind: "data"; sources: SavedSourceView[] }
  | { kind: "saved-source"; id: string; initialReport: InitialReportLoad }
  | { kind: "share-expired" }
  | { kind: "share-removed" }
  | { kind: "share-inactive" }
  | { kind: "missing"; data?: true }
  | { kind: "error" }
  | { kind: "signin"; error?: string; editing?: string; connecting?: boolean }
  | { kind: "connect-tool"; request: ConnectRequest | null }
  | { kind: "not-allowed"; email: string | null }
  | { kind: "set-password" };

async function joinThroughEditLink(token: string, reportName: string): Promise<Page | "leaving"> {
  if (serverConfig()?.auth !== "accounts") return { kind: "share-inactive" };
  const joined = await joinEditLink(token);
  switch (joined.kind) {
    case "ok":
      window.location.replace(`/r/${encodeURIComponent(joined.reportId)}`);
      return "leaving";
    case "signin": {
      const error = takeUrlSignInError();
      return error ? { kind: "signin", editing: reportName, error } : { kind: "signin", editing: reportName };
    }
    case "not-allowed":
      return { kind: "not-allowed", email: null };
    case "expired":
      return { kind: "share-expired" };
    case "removed":
      return { kind: "share-removed" };
    case "inactive":
      return { kind: "share-inactive" };
  }
}

async function resolveRoute(): Promise<Page | "leaving"> {
  const shareToken = parseShareRouteToken(window.location.pathname);
  const savedId = parseSavedSourceRouteId(window.location.pathname);
  const reportId = savedId ?? parseReportRouteId(window.location.pathname);
  if (reportId !== null) void openDatabase().catch(() => undefined);
  // Share links can resolve their report in parallel with /api/config to save a full network round trip.
  const sharePromise = shareToken !== null ? resolveShareLink(shareToken) : null;
  sharePromise?.catch(() => undefined);
  await initLibrary();
  if (window.location.pathname === "/set-password" && serverConfig()?.auth === "accounts") return { kind: "set-password" };
  if (shareToken === null) {
    const signIn = await resolveSignIn();
    const connecting = window.location.pathname === "/connect" && serverConfig()?.auth === "accounts";
    if (signIn.kind !== "ok") return signIn.kind === "signin" ? { ...signIn, connecting } : signIn;
    if (connecting) return { kind: "connect-tool", request: readConnectRequest(window.location.search) };
  }
  let next: Page;
  if (shareToken !== null) {
    const resolved = await sharePromise!;
    if (resolved.kind === "edit") {
      setActiveShareToken(null);
      return joinThroughEditLink(shareToken, resolved.name);
    }
    if (resolved.kind === "ok") {
      setActiveShareToken(shareToken);
      next = {
        kind: "report",
        initialReport: { stored: resolved.report, offline: false },
        shareViewOnly: true,
        madeWithBadge: resolved.madeWithBadge,
        abuseEmail: resolved.abuseEmail,
        embedded: isEmbedRoute(window.location.pathname),
      };
    } else {
      setActiveShareToken(null);
      next = { kind: `share-${resolved.kind}` };
    }
  } else {
    setActiveShareToken(null);
    useUiStore.getState().setShareViewOnly(false);
    const versionRoute = parseVersionRoute(window.location.pathname);
    if (versionRoute !== null) {
      const found = await reportRepository.getVersion(versionRoute.reportId, versionRoute.versionId);
      if (!found) return { kind: "missing" };
      const { version, ...stored } = found;
      return { kind: "report", initialReport: { stored, offline: false }, shareViewOnly: true, preview: version };
    }
    const proposalRoute = parseProposalRoute(window.location.pathname);
    if (proposalRoute !== null) {
      const found = await loadProposal(proposalRoute.reportId, proposalRoute.changeId);
      if (!found) {
        window.location.replace(`/r/${encodeURIComponent(proposalRoute.reportId)}`);
        return "leaving";
      }
      return { kind: "report", initialReport: { stored: found.stored, offline: false }, shareViewOnly: true, preview: { kind: "proposal", change: found.change, sources: found.sources } };
    }
    if (reportId !== null) {
      const initialReport = await loadInitialReport(reportId, {
        getReport: (id) => reportRepository.get(id),
        recoverOffline: (id) => reportSession.recoverOffline(id),
      });
      const isSaved = initialReport?.stored.savedSource === true;
      if (initialReport && !initialReport.offline && isSaved !== (savedId !== null)) {
        window.location.replace(isSaved ? savedSourcePath(reportId) : `/r/${encodeURIComponent(reportId)}`);
        return "leaving";
      }
      useUiStore.getState().setCanManage(initialReport?.stored.access?.manage ?? true);
      if (!initialReport) next = { kind: "missing", ...(savedId !== null && { data: true }) };
      else next = savedId === null ? { kind: "report", initialReport, shareViewOnly: false } : { kind: "saved-source", id: savedId, initialReport };
    } else if (window.location.pathname === "/data" && hasOwnLibrary()) {
      next = { kind: "data", sources: await listSavedSources() };
    } else if (window.location.pathname === "/") {
      next = { kind: "library", ...(await loadLibrary()) };
    } else {
      next = { kind: "missing" };
    }
  }
  return next;
}

function applyResolvedPage(next: Page) {
  if (next.kind === "saved-source") useUiStore.getState().setDraftLoading(true);
  if (next.kind === "report") {
    if (next.shareViewOnly) useUiStore.getState().setShareViewOnly(true);
    useUiStore.getState().setPreview(next.preview ?? null);
    useUiStore.getState().setDraftLoading(true);
    if (reportHasECharts(next.initialReport.stored.report)) void preloadECharts();
    if (!next.initialReport.offline) {
      prefetchInitialQueries(next.initialReport.stored.report, next.initialReport.stored.id, {
        shareViewOnly: next.shareViewOnly,
        preview: next.preview ?? null,
      });
    }
  }
}

export function Routes() {
  const [page, setPage] = useState<Page>({ kind: "loading" });
  const [retrying, setRetrying] = useState(false);
  const generation = useRef(0);
  const retryGuard = useRef(createInFlightGuard());

  useEffect(() => {
    const run = ++generation.current;
    void resolveRoute().then(
      (next) => {
        if (generation.current !== run || next === "leaving") return;
        applyResolvedPage(next);
        setPage(next);
      },
      () => {
        if (generation.current === run) setPage({ kind: "error" });
      },
    );
    return () => {
      generation.current += 1;
    };
  }, []);

  const retry = async () => {
    const run = ++generation.current;
    setRetrying(true);
    const next = await resolveRoute()
      .then((resolved) => {
        if (generation.current !== run || resolved === "leaving") return null;
        applyResolvedPage(resolved);
        return resolved;
      })
      .catch(() => "failed" as const);
    if (generation.current !== run) return;
    setRetrying(false);
    if (next === "failed") setPage({ kind: "error" });
    else if (next) setPage(next);
  };

  const refreshLibrary = async () => {
    setPage({ kind: "library", ...(await loadLibrary({ refreshUsage: true })) });
  };

  if (page.kind === "report") {
    return (
      <App
        initialReport={page.initialReport}
        shareViewOnly={page.shareViewOnly}
        madeWithBadge={page.madeWithBadge}
        abuseEmail={page.abuseEmail}
        embedded={page.embedded}
      />
    );
  }
  if (page.kind === "data") return <DataPage initial={page.sources} showSignOut={hasSignIn()} />;
  if (page.kind === "saved-source") return <SavedDataPage id={page.id} initial={page.initialReport} />;
  if (page.kind === "loading") {
    const { pathname } = window.location;
    const opensReport =
      parseReportRouteId(pathname) !== null || parseShareRouteToken(pathname) !== null || parseVersionRoute(pathname) !== null || parseProposalRoute(pathname) !== null;
    return opensReport ? <ReportLoadingShell /> : <LibraryLoading />;
  }
  if (page.kind === "share-expired") return <ShareLinkStatusPage status="expired" />;
  if (page.kind === "share-removed") return <ShareLinkStatusPage status="removed" />;
  if (page.kind === "share-inactive") return <ShareLinkStatusPage status="inactive" />;
  if (page.kind === "set-password") return <SetPasswordPage />;
  if (page.kind === "signin") {
    const methods = serverConfig()?.signIn ?? { password: false, google: false, microsoft: false, oidc: false, workspaces: "shared" as const };
    return (
      <SignInPage
        methods={methods}
        error={page.error}
        editing={page.editing}
        connecting={page.connecting}
        accountDeleted={accountJustDeleted()}
      />
    );
  }
  if (page.kind === "connect-tool") return <ConnectToolPage request={page.request} />;
  if (page.kind === "not-allowed") return <NotAllowedPage email={page.email} />;
  // A share link's page may sit in another site's frame, where an account menu must never appear.
  const accountMenu = hasSignIn() && parseShareRouteToken(window.location.pathname) === null;
  if (page.kind === "missing") return <LibraryNotFound showSignOut={accountMenu} data={page.data} />;
  if (page.kind === "error") {
    return (
      <LibraryError
        showSignOut={accountMenu}
        retrying={retrying}
        onRetry={() => void retryGuard.current.run("retry", retry)}
      />
    );
  }

  return (
    <LibraryPage
      reports={page.reports}
      shared={page.shared}
      usage={page.usage}
      showSignOut={hasSignIn()}
      onCreate={async () => {
        const stored = await reportRepository.create(createEmptyReport());
        window.location.assign(`/r/${encodeURIComponent(stored.id)}`);
      }}
      onCreateSample={async () => {
        const stored = await reportRepository.create(createEmptyReport(SAMPLE_REPORT_NAME));
        window.location.assign(`/r/${encodeURIComponent(stored.id)}${SAMPLE_REPORT_HASH}`);
      }}
      onRename={async (id, name) => {
        await reportRepository.rename(id, name);
        await refreshLibrary();
      }}
      onDuplicate={async (id) => {
        const copy = await reportRepository.duplicate(id);
        await refreshLibrary();
        return copy;
      }}
      onDelete={async (id) => {
        await reportRepository.delete(id);
        await refreshLibrary();
      }}
      onSaveCopy={
        canSaveCopies()
          ? async (id) => {
              const copy = await reportRepository.saveCopy(id);
              await refreshLibrary();
              return copy;
            }
          : undefined
      }
    />
  );
}
