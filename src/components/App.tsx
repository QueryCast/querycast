import { useEffectEvent, useLayoutEffect } from "react";
import { bootApp } from "../app/boot";
import type { InitialReportLoad } from "../app/earlyStart";
import { useHistoryShortcuts } from "../hooks/useHistoryShortcuts";
import { useImagePaste } from "../hooks/useImagePaste";
import { usePanelLayout } from "../hooks/usePanelLayout";
import { useWidgetShortcuts } from "../hooks/useWidgetShortcuts";
import { useDocumentStore } from "../document/store";
import { serializeReport } from "../document/serialize";
import { useDataStatus } from "../data/status";
import { useQueryStore } from "../query/store";
import { usePrintStore } from "../ui/print";
import { useUiStore } from "../ui/store";
import { Canvas } from "./Canvas";
import { PrintView } from "./canvas/PrintView";
import { ConflictDialog } from "./ConflictDialog";
import { DataSourceEditor } from "./datasource/DataSourceEditor";
import { ConnectorHost } from "./connectors/ConnectorHost";
import { GlobalDropTarget } from "./GlobalDropTarget";
import { WorkbookSheetDialog } from "./WorkbookSheetDialog";
import { PropertyPanel } from "./panel/PropertyPanel";
import { ReplaceGoogleAccountPrompt } from "./ReplaceGoogleAccountPrompt";
import { TopBar } from "./TopBar";
import { themeVars } from "./themeVars";

type AppProps = {
  initialReport?: InitialReportLoad;
  shareViewOnly?: boolean;
  /** The server's extensions asked for it on this workspace's view links. */
  madeWithBadge?: boolean;
  /** Set by the server's operator; view links show a "Report abuse" link to it. */
  abuseEmail?: string | null;
};

function reportAbuseHref(email: string): string {
  const subject = encodeURIComponent("Report abuse");
  const body = encodeURIComponent(`Report: ${window.location.href}\n\nWhat's wrong with it:\n`);
  return `mailto:${email}?subject=${subject}&body=${body}`;
}

export function App({ initialReport, shareViewOnly = false, madeWithBadge = false, abuseEmail = null }: AppProps = {}) {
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
    // VITE_PERF_HANDLE=1 keeps the handle in a production build for scripts/perf-1m.mjs --prod.
    if (import.meta.env.DEV || import.meta.env.VITE_PERF_HANDLE === "1") {
      Object.assign(window, {
        __qc: {
          doc: useDocumentStore,
          ui: useUiStore,
          dataStatus: useDataStatus,
          query: useQueryStore,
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
      <TopBar />
      <div className="relative flex min-h-0 flex-1">
        <Canvas key={`canvas:${reportId}`} />
        {editing && hasSource && inspectorOpen && <PropertyPanel />}
      </div>
      {editing && <EditorActions />}
      {printing && <PrintView />}
      <ConflictDialog />
      {!shareViewOnly && <ReplaceGoogleAccountPrompt />}
      {shareViewOnly && (madeWithBadge || abuseEmail) && (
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

function ReportLoadingShell() {
  return (
    <div className="flex h-full flex-col bg-zinc-50" aria-busy="true">
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-zinc-200 bg-white px-3">
        <div className="flex items-center gap-2">
          <img src="/icon.svg" alt="" className="h-6 w-auto shrink-0" />
          <div className="h-4 w-36 animate-pulse rounded bg-zinc-200 motion-reduce:animate-none" />
        </div>
        <div className="h-6 w-24 animate-pulse rounded-md bg-zinc-100 motion-reduce:animate-none" />
      </header>
      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 px-4 py-8 sm:px-6">
        <span className="sr-only">Loading report</span>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2" aria-hidden="true">
          <div className="h-40 animate-pulse rounded-xl border border-zinc-200 bg-white motion-reduce:animate-none" />
          <div className="h-40 animate-pulse rounded-xl border border-zinc-200 bg-white motion-reduce:animate-none" />
        </div>
        <div className="h-64 animate-pulse rounded-xl border border-zinc-200 bg-white motion-reduce:animate-none" aria-hidden="true" />
      </main>
    </div>
  );
}
