import { useEffectEvent, useLayoutEffect } from "react";
import { bootApp } from "../app/boot";
import { isEmbedRoute, parseShareRouteToken, parseVersionRoute, type InitialReportLoad } from "../app/earlyStart";
import { viewLinkBaseUrl } from "../app/shareLinks";
import { useHistoryShortcuts } from "../hooks/useHistoryShortcuts";
import { useImagePaste } from "../hooks/useImagePaste";
import { usePanelLayout } from "../hooks/usePanelLayout";
import { useWidgetShortcuts } from "../hooks/useWidgetShortcuts";
import { useDocumentStore } from "../document/store";
import { serializeReport } from "../document/serialize";
import { useLiveQueryStore } from "../data/liveQuery";
import { useDataStatus } from "../data/status";
import { buildUrlWithPresets } from "../query/urlPresets";
import { usePrintStore } from "../ui/print";
import { useUiStore } from "../ui/store";
import { Canvas } from "./Canvas";
import { FilterSummary } from "./canvas/FilterBar";
import { ReportColumn } from "./ReportColumn";
import { PrintView } from "./canvas/PrintView";
import { ConflictDialog } from "./ConflictDialog";
import { DataSourceEditor } from "./datasource/DataSourceEditor";
import { ConnectorHost } from "./connectors/ConnectorHost";
import { GlobalDropTarget } from "./GlobalDropTarget";
import { WorkbookSheetDialog } from "./WorkbookSheetDialog";
import { PropertyPanel } from "./panel/PropertyPanel";
import { ReplaceGoogleAccountPrompt } from "./ReplaceGoogleAccountPrompt";
import { TopBar } from "./TopBar";
import { Icon } from "./ui/Icon";
import { themeVars } from "./themeVars";

type AppProps = {
  initialReport?: InitialReportLoad;
  shareViewOnly?: boolean;
  /** The server's extensions asked for it on this workspace's view links. */
  madeWithBadge?: boolean;
  /** Set by the server's operator; view links show a "Report abuse" link to it. */
  abuseEmail?: string | null;
  /** A view link's embed page: no top bar, and one bar at the bottom for pages and a link to the full report. */
  embedded?: boolean;
};

function reportAbuseHref(email: string): string {
  const subject = encodeURIComponent("Report abuse");
  const body = encodeURIComponent(`Report: ${window.location.href}\n\nWhat's wrong with it:\n`);
  return `mailto:${email}?subject=${subject}&body=${body}`;
}

export function App({ initialReport, shareViewOnly = false, madeWithBadge = false, abuseEmail = null, embedded = false }: AppProps = {}) {
  useWidgetShortcuts();
  usePanelLayout();
  useImagePaste();
  const loading = useUiStore((s) => s.draftLoading);
  const hasSource = useDocumentStore((s) => s.report.dataSources.length > 0);
  const editing = useUiStore((s) => s.mode === "edit");
  const reportId = useDocumentStore((s) => s.report.id);
  const theme = useDocumentStore((s) => s.report.theme);
  const printing = usePrintStore((s) => s.printing);
  const inspectorOpen = useUiStore((s) => s.windowNarrow ? s.inspectorOverlay : s.inspectorOpen);
  const runBoot = useEffectEvent(() => bootApp(initialReport, { shareViewOnly }));
  useLayoutEffect(() => {
    runBoot();
    // VITE_PERF_HANDLE=1 keeps the handle in a production build for scripts/perf-1m.mjs.
    if (import.meta.env.DEV || import.meta.env.VITE_PERF_HANDLE === "1") {
      Object.assign(window, {
        __qc: {
          doc: useDocumentStore,
          ui: useUiStore,
          dataStatus: useDataStatus,
          queries: useLiveQueryStore,
          serialize: () => serializeReport(useDocumentStore.getState().report),
        },
      });
    }
  }, []);

  if (loading) return <ReportLoadingShell />;

  return (
    // The report theme is exposed as --qc-* variables on the root: the canvas, and in view mode the header, filter bar
    // and page tabs around it, read them. The editor chrome (Data menu, panel, edit-mode top bar) stays neutral.
    <div
      className="flex h-full flex-col"
      style={{
        ...themeVars(theme),
        ...(editing ? null : { background: "var(--qc-bg)", color: "var(--qc-text)", fontFamily: "var(--qc-font)" }),
      }}
    >
      {!embedded && <TopBar />}
      <div className="relative flex min-h-0 flex-1">
        <Canvas key={`canvas:${reportId}`} embedBar={embedded ? <EmbedBarActions madeWithBadge={madeWithBadge} abuseEmail={abuseEmail} /> : undefined} />
        {editing && hasSource && inspectorOpen && <PropertyPanel />}
      </div>
      {editing && <EditorActions />}
      {printing && <PrintView />}
      <ConflictDialog />
      {!shareViewOnly && <ReplaceGoogleAccountPrompt />}
      {shareViewOnly && !embedded && (madeWithBadge || abuseEmail) && (
        <div className="fixed right-3 bottom-3 z-10 flex items-center gap-2 rounded-full border border-zinc-200 bg-white/90 px-2.5 py-1 text-xs font-medium text-zinc-600 shadow-xs backdrop-blur-sm">
          {madeWithBadge && (
            <a href="/" target="_blank" rel="noopener" className="inline-flex items-center gap-1.5 hover:text-foreground">
              <img src="/icon.svg" alt="" className="size-4" />
              Made with QueryCast
            </a>
          )}
          {madeWithBadge && abuseEmail && <span aria-hidden className="text-zinc-300">·</span>}
          {abuseEmail && (
            <a href={reportAbuseHref(abuseEmail)} className="text-zinc-500 transition-colors duration-200 hover:text-zinc-900">
              Report abuse
            </a>
          )}
        </div>
      )}
    </div>
  );
}

function EmbedBarActions({ madeWithBadge, abuseEmail }: { madeWithBadge: boolean; abuseEmail: string | null }) {
  const report = useDocumentStore((s) => s.report);
  const filters = useUiStore((s) => s.filters);
  const fullReport = buildUrlWithPresets(viewLinkBaseUrl(window.location), report, filters);
  return (
    <>
      <FilterSummary />
      {abuseEmail && (
        <a
          href={reportAbuseHref(abuseEmail)}
          target="_blank"
          rel="noopener"
          title="Report abuse"
          className="text-[var(--qc-muted)] transition-colors hover:text-[var(--qc-text)]"
        >
          <Icon name="warning" size={13} className="md:hidden" />
          <span className="sr-only md:not-sr-only">Report abuse</span>
        </a>
      )}
      {madeWithBadge && (
        <a
          href="/"
          target="_blank"
          rel="noopener"
          aria-label="Made with QueryCast"
          className="inline-flex items-center gap-1.5 whitespace-nowrap font-medium text-[var(--qc-text)] hover:underline"
        >
          <QueryCastMark />
          <span>
            <span className="hidden md:inline">Made with </span>QueryCast
          </span>
        </a>
      )}
      <a
        href={fullReport}
        target="_blank"
        rel="noopener"
        title="Open the full report in a new tab"
        className="inline-flex items-center gap-1.5 text-[var(--qc-muted)] transition-colors hover:text-[var(--qc-text)]"
      >
        <Icon name="external" size={13} />
        <span className="sr-only md:not-sr-only">Open full report</span>
      </a>
    </>
  );
}

// public/icon.svg with its ring in the text colour, so the mark shows on dark report themes too.
function QueryCastMark() {
  return (
    <svg viewBox="0 0 64 64" fill="currentColor" aria-hidden className="size-3.5">
      <path fill="#4F39F6" transform="translate(3 -2)" d="M43.253 6.477A27 27 0 0 1 56.953 28.400L43.405 28.400A13.5 13.5 0 0 0 37.314 18.653Z" />
      <path d="M56.953 31.600A27 27 0 0 1 52.644 44.705L63 58H46L43.500 53.383A27 27 0 0 1 31.600 56.953L31.600 43.405A13.5 13.5 0 0 0 43.405 31.600Z" />
      <path d="M28.400 56.953A27 27 0 1 1 40.377 5.074L34.438 17.250A13.5 13.5 0 1 0 28.400 43.405Z" />
    </svg>
  );
}

function EditorActions() {
  useHistoryShortcuts();
  return (
    <>
      <DataSourceEditor />
      <GlobalDropTarget />
      <ConnectorHost />
      <WorkbookSheetDialog />
    </>
  );
}

const BONE = "animate-pulse rounded-md motion-reduce:animate-none";

export function ReportLoadingShell() {
  const { pathname } = window.location;
  const view =
    useUiStore((s) => s.mode === "view" || s.shareViewOnly || s.versionPreview !== null) ||
    parseShareRouteToken(pathname) !== null ||
    parseVersionRoute(pathname) !== null;
  return (
    <div className="flex h-full flex-col" aria-busy="true">
      <span className="sr-only">Loading report</span>
      {isEmbedRoute(pathname) ? null : view ? (
        <header className="h-11 shrink-0 border-b border-zinc-200 bg-white" aria-hidden="true">
          <ReportColumn className="h-full justify-between gap-2 sm:gap-3">
            <div className={`h-4 w-32 ${BONE} bg-zinc-200`} />
            <div className={`h-7 w-24 ${BONE} bg-zinc-100`} />
          </ReportColumn>
        </header>
      ) : (
        <header className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-zinc-200 bg-white px-2 sm:gap-3 sm:px-3" aria-hidden="true">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
            <span className="inline-flex h-7 shrink-0 items-center px-1.5">
              <picture>
                <source media="(min-width: 64rem)" srcSet="/wordmark.svg" />
                <img src="/icon.svg" alt="" className="h-6 w-auto" />
              </picture>
            </span>
            <span className="hidden shrink-0 text-zinc-300 lg:inline">/</span>
            <div className={`h-4 w-32 ${BONE} bg-zinc-200`} />
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            <div className={`hidden h-7 w-16 sm:block ${BONE} bg-zinc-100`} />
            <div className={`hidden h-7 w-36 md:block ${BONE} bg-zinc-100`} />
            <div className={`size-7 md:hidden ${BONE} bg-zinc-100`} />
            <div className={`h-[30px] w-[104px] ${BONE} bg-zinc-100`} />
          </div>
        </header>
      )}
      <main className="flex-1 bg-zinc-50" />
    </div>
  );
}
