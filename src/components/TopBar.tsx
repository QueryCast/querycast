import { useEffect, useEffectEvent, useRef, useState } from "react";
import { applyInEditor, discardAiChange } from "../app/aiChanges";
import { changeMode, openReport } from "../app/boot";
import { formatExactTime } from "../app/formatTime";
import { printReport } from "../app/print";
import { canSaveCopies, readCachedFile, saveCopyOfOpenReport, serverAuthMode } from "../app/library";
import { copyTextToClipboard, viewLinkBaseUrl } from "../app/shareLinks";
import { useDocumentStore } from "../document/store";
import { exportReportWithData } from "../data/exportBundle";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { readBundle, isBundleFile } from "../persistence/bundle";
import { downloadReport, readReportFile } from "../persistence/fileIO";
import { buildUrlWithPresets } from "../query/urlPresets";
import { isShortcut } from "../ui/shortcuts";
import { useUiStore } from "../ui/store";
import { AccountMenu } from "./AccountMenu";
import { AiChangeNotice, useAiNotice } from "./AiChangeNotice";
import { CommandPalette } from "./CommandPalette";
import { ReportName } from "./ReportName";
import { ShareDialog } from "./ShareDialog";
import { VersionHistoryDialog } from "./VersionHistoryDialog";
import { UndoRedoButtons } from "./UndoRedoButtons";
import { PanelToggle } from "./PanelToggle";
import { RefreshFailureBanner, useCantRefreshSources } from "./RefreshFailureBanner";
import { ReportColumn } from "./ReportColumn";
import type { AiChange, ReportVersion } from "../persistence/repositories";
import { Button, IconButton, buttonVariants } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Popover } from "./ui/Popover";
import { Spinner } from "./ui/Spinner";

export type TopBarJob = "new" | "export" | "export-data" | "import" | "copy-link" | "copy-link-filters" | "save-copy" | "print";

const SHARE_AUTH_NONE_MESSAGE = "Turn on sign-in to share.";

export function TopBar() {
  const mode = useUiStore((s) => s.mode);
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);
  const cantRefresh = useCantRefreshSources();
  const aiChange = useAiNotice();
  // Share links are the owner's: someone editing a report shared with them gets no Share button.
  const canManage = useUiStore((s) => s.canManage);
  const autosaveError = useUiStore((s) => s.autosaveError);
  const setAutosaveError = useUiStore((s) => s.setAutosaveError);
  const imageError = useUiStore((s) => s.imageError);
  const setImageError = useUiStore((s) => s.setImageError);
  const reportId = useDocumentStore((s) => s.report.id);
  const name = useDocumentStore((s) => s.report.name);
  const importInput = useRef<HTMLInputElement>(null);
  const [importError, setImportError] = useState<string>();
  const [exportNotice, setExportNotice] = useState<string>();
  const [shareOpen, setShareOpen] = useState(false);
  const [shareNoticeAnchor, setShareNoticeAnchor] = useState<HTMLElement | null>(null);
  const [shareNoticeOpen, setShareNoticeOpen] = useState(false);
  const [copiedViewKind, setCopiedViewKind] = useState<"plain" | "filters" | null>(null);
  const [savedCopy, setSavedCopy] = useState<{ id: string; name: string } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const preview = useUiStore((s) => s.preview);
  const job = useAsyncAction<TopBarJob>();
  const authMode = serverAuthMode();
  const sharingDisabledOnNone = authMode === "none";
  const showAccountMenu = authMode === "accounts" && !shareViewOnly;

  const exporting = job.isRunning("export");
  const exportingData = job.isRunning("export-data");
  const importing = job.isRunning("import");
  const copyingLink = job.isRunning("copy-link");
  const copyingFilteredLink = job.isRunning("copy-link-filters");
  const savingCopy = job.isRunning("save-copy");
  const offerSaveCopy = !canManage && canSaveCopies();
  // The file input renders only where an Import button does.
  const offerImport = mode === "edit" || (!preview && !shareViewOnly);
  const printing = job.isRunning("print");

  const print = () =>
    void job.run(printReport, {
      key: "print",
      formatError: (err) => `Could not print: ${err instanceof Error ? err.message : String(err)}`,
    });

  // The browser's own print would capture the editor, so Ctrl/Cmd+P prints the report instead.
  const onPrintShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!isShortcut(event, "print")) return;
    event.preventDefault();
    print();
  });
  useEffect(() => {
    window.addEventListener("keydown", onPrintShortcut);
    return () => window.removeEventListener("keydown", onPrintShortcut);
  }, []);

  const saveCopy = () =>
    void job.run(
      async () => {
        setSavedCopy(null);
        const copy = await saveCopyOfOpenReport(reportId);
        setSavedCopy({ id: copy.id, name: copy.name });
      },
      {
        key: "save-copy",
        formatError: (err) => `Could not save a copy: ${err instanceof Error ? err.message : String(err)}`,
      },
    );

  useEffect(() => {
    if (!copiedViewKind) return;
    const timer = window.setTimeout(() => setCopiedViewKind(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedViewKind]);

  const copyViewLink = (withFilters: boolean) => {
    const base = viewLinkBaseUrl(window.location);
    const url = withFilters
      ? buildUrlWithPresets(base, useDocumentStore.getState().report, useUiStore.getState().filters)
      : base;
    void job.run(
      async () => {
        await copyTextToClipboard(url);
        setCopiedViewKind(withFilters ? "filters" : "plain");
      },
      {
        key: withFilters ? "copy-link-filters" : "copy-link",
        successMessage: "Link copied",
        formatError: (err) => `Could not copy link: ${err instanceof Error ? err.message : String(err)}`,
      },
    );
  };

  const importFile = (file: File) =>
    void job.run(
      async () => {
        setImportError(undefined);
        if (isBundleFile(file)) {
          const bundle = await readBundle(new Uint8Array(await file.arrayBuffer()).slice());
          if (bundle.ok) await openReport(bundle.report, bundle.files);
          else setImportError(bundle.error);
          return;
        }
        const result = await readReportFile(file);
        if (result.ok) await openReport(result.report);
        else setImportError(result.error);
      },
      { key: "import" },
    );

  const exportWithData = () =>
    void job.run(
      async () => {
        setExportNotice(undefined);
        const missing = await exportReportWithData(useDocumentStore.getState().report);
        if (missing.length > 0) {
          setExportNotice(
            `Exported without the data of ${missing.join(", ")}: it was not loaded or stored, so opening the bundle will ask for the file again.`,
          );
          return null;
        }
        return "Exported report with data";
      },
      {
        key: "export-data",
        successMessage: (msg) => msg,
        formatError: (err) => `Could not export with data: ${err instanceof Error ? err.message : String(err)}`,
      },
    );

  const exportCurrent = () =>
    void job.run(
      async () => {
        setExportNotice(undefined);
        const report = useDocumentStore.getState().report;
        await downloadReport(report, (fileId) => readCachedFile(report, fileId));
      },
      {
        key: "export",
        successMessage: "Exported report",
        formatError: (err) => `Could not export report: ${err instanceof Error ? err.message : String(err)}`,
      },
    );

  const hidden = (
    <input
      ref={importInput}
      type="file"
      accept=".json,.zip,application/json,application/zip"
      aria-label="Import report file"
      hidden
      onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void importFile(file);
      }}
    />
  );

  return (
    <>
      <CommandPalette
        actions={{
          running: job.runningKey,
          print,
          exportReport: exportCurrent,
          exportWithData: canManage ? exportWithData : undefined,
          importReport: offerImport ? () => importInput.current?.click() : undefined,
          share: canManage ? () => setShareOpen(true) : undefined,
          saveCopy: offerSaveCopy ? saveCopy : undefined,
          shareUnavailable: sharingDisabledOnNone ? SHARE_AUTH_NONE_MESSAGE : undefined,
          versionHistory: () => setHistoryOpen(true),
          copyLink: copyViewLink,
        }}
      />
      {mode === "edit" ? (
        <header className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-zinc-200 bg-white px-2 sm:gap-3 sm:px-3">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
            <a
              href="/"
              aria-label="QueryCast report library"
              title="Back to report library"
              className="inline-flex h-7 shrink-0 items-center gap-2 rounded-md px-1.5 text-zinc-900 transition-colors duration-200 hover:bg-zinc-100 active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none"
            >
              <picture>
                <source media="(min-width: 64rem)" srcSet="/wordmark.svg" />
                <img src="/icon.svg" alt="" className="h-6 w-auto" />
              </picture>
            </a>
            <span className="hidden shrink-0 text-zinc-300 lg:inline" aria-hidden="true">/</span>
            <ReportName />
            <SaveIndicator />
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            <UndoRedoButtons />
            <IconButton label="Version history" title="Version history" className="hidden sm:inline-flex" onClick={() => setHistoryOpen(true)}>
              <Icon name="clock" size={15} />
            </IconButton>
            <div className="hidden items-center gap-2 md:flex">
              <ExportControl
                exporting={exporting}
                exportingData={exportingData}
                printing={printing}
                withData={canManage}
                onExport={exportCurrent}
                onExportWithData={exportWithData}
                onPrint={print}
              />
              <Button variant="ghost" onClick={() => importInput.current?.click()} disabled={importing} aria-busy={importing || undefined}>
                {importing ? (
                  <>
                    <Spinner size={12} className="shrink-0 text-indigo-600" /> Importing…
                  </>
                ) : (
                  "Import"
                )}
              </Button>
            </div>
            <TopBarOverflowMenu
              exporting={exporting}
              exportingData={exportingData}
              importing={importing}
              printing={printing}
              onExport={exportCurrent}
              onExportWithData={exportWithData}
              onImport={() => importInput.current?.click()}
              onOpenHistory={() => setHistoryOpen(true)}
              onPrint={print}
              canExportWithData={canManage}
            />
            {canManage && (
              <span ref={setShareNoticeAnchor} className="inline-flex shrink-0">
                <Button
                  variant="secondary"
                  className="whitespace-nowrap"
                  aria-label="Share"
                  title={sharingDisabledOnNone ? SHARE_AUTH_NONE_MESSAGE : "Share report"}
                  aria-haspopup={sharingDisabledOnNone ? "dialog" : undefined}
                  aria-expanded={sharingDisabledOnNone ? shareNoticeOpen : undefined}
                  onClick={() => {
                    if (sharingDisabledOnNone) setShareNoticeOpen((o) => !o);
                    else setShareOpen(true);
                  }}
                >
                  <Icon name="link" size={14} className="shrink-0" />
                  <span className="hidden sm:inline">Share</span>
                </Button>
                {sharingDisabledOnNone && (
                  <Popover label="Sharing unavailable" anchor={shareNoticeAnchor} open={shareNoticeOpen} onClose={() => setShareNoticeOpen(false)} align="end" width={264}>
                    <div className="p-3 text-[13px] text-zinc-700">
                      <p className="font-medium text-zinc-900">{SHARE_AUTH_NONE_MESSAGE}</p>
                      <p className="mt-1 text-xs text-zinc-500">
                        Start the server with <code className="font-mono text-[11px]">QUERYCAST_AUTH=accounts</code> to create share links.
                      </p>
                    </div>
                  </Popover>
                )}
              </span>
            )}
            {offerSaveCopy && (
              <Button
                variant="secondary"
                className="whitespace-nowrap"
                title="Save a copy of this report to your own library"
                aria-label={savingCopy ? "Saving a copy…" : "Save a copy"}
                disabled={savingCopy}
                aria-busy={savingCopy || undefined}
                onClick={saveCopy}
              >
                {savingCopy ? <Spinner size={12} className="shrink-0 text-indigo-600" /> : <Icon name="copy" size={14} className="shrink-0" />}
                <span className="hidden sm:inline">{savingCopy ? "Saving a copy…" : "Save a copy"}</span>
              </Button>
            )}
            <div role="group" aria-label="Report mode" className="flex shrink-0 rounded-md border border-zinc-200 bg-zinc-100 p-0.5">
              <Button variant="secondary" size="sm-toggle" className="whitespace-nowrap" aria-pressed>Edit</Button>
              <Button variant="ghost" size="sm-toggle" className="whitespace-nowrap" aria-pressed={false} onClick={() => changeMode("view")}>View</Button>
            </div>
            <PanelToggle side="right" />
            {showAccountMenu && <AccountMenu compact />}
          </div>
          {hidden}
          {shareOpen && <ShareDialog reportId={reportId} reportName={name} editLinks={authMode === "accounts"} onClose={() => setShareOpen(false)} />}
          {historyOpen && (
            <VersionHistoryDialog
              reportId={reportId}
              onRestored={(message) => job.setOutcome({ kind: "success", message })}
              onClose={() => setHistoryOpen(false)}
            />
          )}
        </header>
      ) : preview ? (
        preview.kind === "proposal" ? (
          <ProposalPreviewHeader name={name} change={preview.change} />
        ) : (
          <VersionPreviewHeader name={name} reportId={reportId} version={preview} />
        )
      ) : (
        <header className="h-11 shrink-0 border-b border-[var(--qc-border)] bg-[var(--qc-surface)] text-[var(--qc-text)]">
          <ReportColumn className="h-full justify-between gap-2 sm:gap-3">
            <h1 className="min-w-0 truncate text-[13px] font-semibold">{name}</h1>
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              <div className="hidden items-center gap-1.5 md:flex">
                <Button
                  variant="report-ghost"
                  className="whitespace-nowrap"
                  disabled={copyingLink || copyingFilteredLink}
                  aria-busy={copyingLink || undefined}
                  onClick={() => copyViewLink(false)}
                >
                  {copyingLink ? (
                    <>
                      <Spinner size={12} className="shrink-0" /> Copying…
                    </>
                  ) : copiedViewKind === "plain" ? (
                    <>
                      <Icon name="check" size={13} className="shrink-0" /> Link copied
                    </>
                  ) : (
                    <>
                      <Icon name="copy" size={13} className="shrink-0" /> Copy link
                    </>
                  )}
                </Button>
                <Button
                  variant="report-ghost"
                  className="whitespace-nowrap"
                  disabled={copyingLink || copyingFilteredLink}
                  aria-busy={copyingFilteredLink || undefined}
                  onClick={() => copyViewLink(true)}
                >
                  {copyingFilteredLink ? (
                    <>
                      <Spinner size={12} className="shrink-0" /> Copying…
                    </>
                  ) : copiedViewKind === "filters" ? (
                    <>
                      <Icon name="check" size={13} className="shrink-0" /> Link copied
                    </>
                  ) : (
                    <>
                      <Icon name="filter" size={13} className="shrink-0" /> Copy link with current filters
                    </>
                  )}
                </Button>
              </div>
              <Button
                variant="report-ghost"
                className="whitespace-nowrap"
                title="Print or save as PDF"
                aria-label={printing ? "Preparing to print…" : "Print or save as PDF"}
                disabled={printing}
                aria-busy={printing || undefined}
                onClick={print}
              >
                {printing ? <Spinner size={12} className="shrink-0" /> : <Icon name="printer" size={14} className="shrink-0" />}
                <span className="hidden md:inline">{printing ? "Preparing…" : "Print"}</span>
              </Button>
              <ViewLinkOverflowMenu
                copyingLink={copyingLink}
                copyingFilteredLink={copyingFilteredLink}
                onCopyPlain={() => copyViewLink(false)}
                onCopyFiltered={() => copyViewLink(true)}
              />
              {!shareViewOnly && (
                <>
                  <Button variant="report-ghost" className="whitespace-nowrap" onClick={() => importInput.current?.click()} disabled={importing} aria-busy={importing || undefined}>
                    {importing ? (
                      <>
                        <Spinner size={12} className="shrink-0" /> Importing…
                      </>
                    ) : (
                      "Import"
                    )}
                  </Button>
                  <Button variant="report-secondary" className="whitespace-nowrap" onClick={() => changeMode("edit")}>Edit</Button>
                </>
              )}
              {showAccountMenu && <AccountMenu compact report />}
            </div>
          </ReportColumn>
          {!shareViewOnly && hidden}
        </header>
      )}
      {(importError || exportNotice || job.outcome || autosaveError || imageError || savedCopy || aiChange || cantRefresh.length > 0) && (
        <div className="fixed left-3 right-3 top-14 z-50 flex flex-col gap-2 sm:left-auto sm:max-w-md">
          <RefreshFailureBanner sources={cantRefresh} />
          {aiChange && <AiChangeNotice key={aiChange.id} change={aiChange} onDone={(message) => job.setOutcome({ kind: "success", message })} />}
          {savedCopy && (
            <div role="status" aria-live="polite" className="flex items-start gap-2 rounded-md border border-zinc-200 bg-white px-3 py-2 text-[13px] text-zinc-700 shadow-sm">
              <Icon name="check" size={16} className="mt-1.5 shrink-0 text-emerald-600" />
              <div className="min-w-0 flex-1 break-words py-1">Saved a copy to your library as “{savedCopy.name}”</div>
              <a
                href={`/r/${encodeURIComponent(savedCopy.id)}`}
                className="mt-0.5 shrink-0 rounded-md px-2 py-1 text-xs font-semibold text-indigo-600 transition-colors duration-200 hover:bg-indigo-50 hover:text-indigo-700"
              >
                Open copy
              </a>
              <IconButton label="Dismiss notice" className="shrink-0" onClick={() => setSavedCopy(null)}>
                <Icon name="x" size={14} />
              </IconButton>
            </div>
          )}
          {job.outcome && (
            <div
              role={job.outcome.kind === "error" ? "alert" : "status"}
              aria-live="polite"
              className={`flex items-start gap-2 rounded-md border px-3 py-2 text-[13px] shadow-sm ${
                job.outcome.kind === "error"
                  ? "border-red-200 bg-red-50 text-red-800"
                  : "border-zinc-200 bg-white text-zinc-700"
              }`}
            >
              <Icon
                name={job.outcome.kind === "error" ? "warning" : "check"}
                size={16}
                className={`mt-1.5 shrink-0 ${job.outcome.kind === "error" ? "text-red-600" : "text-emerald-600"}`}
              />
              <div className="min-w-0 flex-1 break-words py-1">{job.outcome.message}</div>
              <IconButton label="Dismiss notice" className="shrink-0" onClick={job.clearOutcome}>
                <Icon name="x" size={14} />
              </IconButton>
            </div>
          )}
          {importError && (
            <div role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-800 shadow-sm">
              <Icon name="warning" size={16} className="mt-1.5 shrink-0" />
              <div className="min-w-0 flex-1 break-words py-1">{importError}</div>
              <IconButton label="Dismiss import error" className="shrink-0" onClick={() => setImportError(undefined)}>
                <Icon name="x" size={14} />
              </IconButton>
            </div>
          )}
          {exportNotice && (
            <div role="alert" className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900 shadow-sm">
              <Icon name="warning" size={16} className="mt-1.5 shrink-0" />
              <div className="min-w-0 flex-1 break-words py-1">{exportNotice}</div>
              <IconButton label="Dismiss export notice" className="shrink-0" onClick={() => setExportNotice(undefined)}>
                <Icon name="x" size={14} />
              </IconButton>
            </div>
          )}
          {imageError && (
            <div role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-800 shadow-sm">
              <Icon name="warning" size={16} className="mt-1.5 shrink-0" />
              <div className="min-w-0 flex-1 break-words py-1">
                <div className="font-medium">Could not add image</div>
                <div className="mt-0.5 text-xs text-red-700">{imageError}</div>
              </div>
              <IconButton label="Dismiss image error" className="shrink-0" onClick={() => setImageError(null)}>
                <Icon name="x" size={14} />
              </IconButton>
            </div>
          )}
          {autosaveError && (
            <div role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-800 shadow-sm">
              <Icon name="warning" size={16} className="mt-1.5 shrink-0" />
              <div className="min-w-0 flex-1 break-words py-1">
                <div className="font-medium">Could not save draft</div>
                <div className="mt-0.5 text-xs text-red-700">{autosaveError}</div>
              </div>
              <IconButton label="Dismiss save error" className="shrink-0" onClick={() => setAutosaveError(null)}>
                <Icon name="x" size={14} />
              </IconButton>
            </div>
          )}
        </div>
      )}
    </>
  );
}

// Restoring happens from the editor's Version history, so the editor tab stays the one place that saves.
function VersionPreviewHeader({ name, reportId, version }: { name: string; reportId: string; version: ReportVersion }) {
  return (
    <header className="h-11 shrink-0 border-b border-[var(--qc-border)] bg-[var(--qc-surface)] text-[var(--qc-text)]">
      <ReportColumn className="h-full justify-between gap-2 sm:gap-3">
        <div className="flex min-w-0 flex-col sm:flex-row sm:items-baseline sm:gap-2">
          <h1 className="min-w-0 truncate text-[13px] font-semibold">{name}</h1>
          <span className="min-w-0 truncate text-xs text-[var(--qc-muted)]">
            Version from {formatExactTime(version.createdAt)}
            {version.by && ` by ${version.by}`}
          </span>
        </div>
        <a href={`/r/${encodeURIComponent(reportId)}`} className={`${buttonVariants({ variant: "report-secondary" })} shrink-0 whitespace-nowrap`}>
          <span className="sm:hidden">Open current</span>
          <span className="hidden sm:inline">Open current report</span>
        </a>
      </ReportColumn>
    </header>
  );
}

function ProposalPreviewHeader({ name, change }: { name: string; change: AiChange }) {
  const action = useAsyncAction<"apply" | "discard">();
  const failed = action.outcome?.kind === "error" ? action.outcome.message : null;
  const report = `/r/${encodeURIComponent(change.reportId)}`;
  const discard = () =>
    void action.run(
      async () => {
        await discardAiChange(change);
        window.location.assign(report);
      },
      { key: "discard", formatError: (err) => `Could not discard it: ${err instanceof Error ? err.message : String(err)}` },
    );
  return (
    <header className="shrink-0 border-b border-[var(--qc-border)] bg-[var(--qc-surface)] py-2 text-[var(--qc-text)]">
      <ReportColumn className="flex-wrap justify-between gap-2 sm:gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <h1 className="truncate text-[13px] font-semibold">Preview of {name}</h1>
          <p className="text-xs break-words text-[var(--qc-muted)]">
            {change.tool}: {change.summary}. Nothing changes until you apply it.
          </p>
          {failed && (
            <p role="alert" className="text-xs">
              {failed}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <a href={report} className={buttonVariants({ variant: "report-ghost" })}>
            Back
          </a>
          <Button variant="report-secondary" disabled={action.running} aria-busy={action.isRunning("discard") || undefined} onClick={discard}>
            {action.isRunning("discard") && <Spinner size={12} className="shrink-0" />}
            {action.isRunning("discard") ? "Discarding…" : "Discard"}
          </Button>
          <Button
            variant="primary"
            disabled={action.running}
            aria-busy={action.isRunning("apply") || undefined}
            onClick={() => void action.run(async () => applyInEditor(change), { key: "apply" })}
          >
            {action.isRunning("apply") && <Spinner size={12} className="shrink-0" />}
            {action.isRunning("apply") ? "Applying…" : "Apply"}
          </Button>
        </div>
      </ReportColumn>
    </header>
  );
}

const SAVE_LABELS = {
  saved: "Saved",
  saving: "Saving…",
  offline: "Offline: changes kept on this device",
  error: "Not saved",
} as const;

export function SaveIndicator() {
  const status = useUiStore((s) => s.saveStatus);
  const tone = status === "offline" ? "text-amber-700" : status === "error" ? "text-red-700" : "text-zinc-500";
  return (
    <span role="status" aria-live="polite" data-save-status={status} className={`min-w-0 truncate text-xs ${tone} hidden sm:inline`}>
      {SAVE_LABELS[status]}
    </span>
  );
}

// Export with data hands out every byte of the report's data, so only someone who can manage the report gets it.
function ExportControl({
  exporting,
  exportingData,
  printing,
  withData,
  onExport,
  onExportWithData,
  onPrint,
}: {
  exporting: boolean;
  exportingData: boolean;
  printing: boolean;
  withData: boolean;
  onExport: () => void;
  onExportWithData: () => void;
  onPrint: () => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const busy = exporting || exportingData || printing;
  const label = busy ? (
    <>
      <Spinner size={12} className="shrink-0 text-indigo-600" /> {printing ? "Preparing to print…" : "Exporting…"}
    </>
  ) : (
    "Export"
  );
  const item =
    "flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-zinc-100 disabled:opacity-50 disabled:hover:bg-transparent";
  const choose = (run: () => void) => () => {
    setOpen(false);
    run();
  };
  return (
    <>
      <span ref={setAnchor} className="inline-flex">
        <Button
          variant="ghost"
          aria-label="Export"
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => setOpen((o) => !o)}
        >
          {label}
          {!busy && <Icon name="chevronDown" size={12} className="shrink-0 text-zinc-400" />}
        </Button>
      </span>
      <Popover label="Export" anchor={anchor} open={open} onClose={() => setOpen(false)} align="end" width={280}>
        <div role="menu" aria-label="Export" className="flex flex-col p-1">
          <button type="button" role="menuitem" className={item} disabled={busy} onClick={choose(onExport)}>
            <Icon name="page" size={14} className="mt-0.5 shrink-0 text-zinc-500" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center justify-between gap-2 text-[13px] font-medium text-zinc-900">
                Report file <span className="rounded bg-zinc-100 px-1 font-mono text-[10px] font-normal text-zinc-500">.json</span>
              </span>
              <span className="block text-xs text-zinc-500">Layout and charts, no data</span>
            </span>
          </button>
          {withData && (
            <button type="button" role="menuitem" className={item} disabled={busy} onClick={choose(onExportWithData)}>
              <Icon name="database" size={14} className="mt-0.5 shrink-0 text-zinc-500" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2 text-[13px] font-medium text-zinc-900">
                  Report with data <span className="rounded bg-zinc-100 px-1 font-mono text-[10px] font-normal text-zinc-500">.zip</span>
                </span>
                <span className="block text-xs text-zinc-500">With its data snapshots and images</span>
              </span>
            </button>
          )}
          <button type="button" role="menuitem" className={item} disabled={busy} onClick={choose(onPrint)}>
            <Icon name="printer" size={14} className="mt-0.5 shrink-0 text-zinc-500" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center justify-between gap-2 text-[13px] font-medium text-zinc-900">
                Print or save as PDF <span className="rounded bg-zinc-100 px-1 font-mono text-[10px] font-normal text-zinc-500">.pdf</span>
              </span>
              <span className="block text-xs text-zinc-500">Every page with the current filters</span>
            </span>
          </button>
        </div>
      </Popover>
    </>
  );
}

function TopBarOverflowMenu({
  exporting,
  exportingData,
  importing,
  printing,
  onExport,
  onExportWithData,
  onImport,
  onOpenHistory,
  onPrint,
  canExportWithData,
}: {
  exporting: boolean;
  exportingData: boolean;
  importing: boolean;
  printing: boolean;
  onExport: () => void;
  onExportWithData: () => void;
  onImport: () => void;
  onOpenHistory?: () => void;
  onPrint: () => void;
  canExportWithData: boolean;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const canUndo = useDocumentStore((s) => s.canUndo);
  const canRedo = useDocumentStore((s) => s.canRedo);
  const undo = useDocumentStore((s) => s.undo);
  const redo = useDocumentStore((s) => s.redo);

  const itemClass =
    "flex h-8 w-full items-center gap-2 whitespace-nowrap rounded-md px-2 text-left text-[13px] text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 disabled:text-zinc-300 disabled:hover:bg-transparent";
  const anyBusy = exporting || exportingData || importing || printing;

  return (
    <>
      <span ref={setAnchor} className="inline-flex shrink-0 md:hidden">
        <IconButton label="More actions" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {anyBusy ? <Spinner size={14} className="text-indigo-600" /> : <Icon name="more" />}
        </IconButton>
      </span>
      <Popover label="More actions" anchor={anchor} open={open} onClose={() => setOpen(false)} align="end" width={176}>
        <div role="menu" className="min-h-0 flex-1 overflow-y-auto flex flex-col p-1">
          <button
            type="button"
            role="menuitem"
            disabled={!canUndo}
            onClick={() => {
              undo();
              setOpen(false);
            }}
            className={`${itemClass} sm:hidden`}
          >
            <Icon name="undo" size={14} className="shrink-0" /> Undo
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canRedo}
            onClick={() => {
              redo();
              setOpen(false);
            }}
            className={`${itemClass} sm:hidden`}
          >
            <Icon name="redo" size={14} className="shrink-0" /> Redo
          </button>
          {onOpenHistory && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenHistory();
              }}
              className={`${itemClass} sm:hidden`}
            >
              <Icon name="clock" size={14} className="shrink-0" /> Version history
            </button>
          )}
          <div className="my-1 border-t border-zinc-100 sm:hidden" />
          <button
            type="button"
            role="menuitem"
            disabled={exporting || exportingData}
            onClick={() => {
              setOpen(false);
              onExport();
            }}
            className={itemClass}
          >
            {exporting ? (
              <>
                <Spinner size={12} className="shrink-0 text-indigo-600" /> Exporting…
              </>
            ) : (
              "Export"
            )}
          </button>
          {canExportWithData && (
            <button
              type="button"
              role="menuitem"
              disabled={exporting || exportingData}
              onClick={() => {
                setOpen(false);
                onExportWithData();
              }}
              className={itemClass}
            >
              {exportingData ? (
                <>
                  <Spinner size={12} className="shrink-0 text-indigo-600" /> Exporting…
                </>
              ) : (
                "Export with data"
              )}
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            disabled={printing}
            onClick={() => {
              setOpen(false);
              onPrint();
            }}
            className={itemClass}
          >
            {printing ? (
              <>
                <Spinner size={12} className="shrink-0 text-indigo-600" /> Preparing to print…
              </>
            ) : (
              "Print or save as PDF"
            )}
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={importing}
            onClick={() => {
              setOpen(false);
              onImport();
            }}
            className={itemClass}
          >
            {importing ? (
              <>
                <Spinner size={12} className="shrink-0 text-indigo-600" /> Importing…
              </>
            ) : (
              "Import"
            )}
          </button>
        </div>
      </Popover>
    </>
  );
}

function ViewLinkOverflowMenu({
  copyingLink,
  copyingFilteredLink,
  onCopyPlain,
  onCopyFiltered,
}: {
  copyingLink: boolean;
  copyingFilteredLink: boolean;
  onCopyPlain: () => void;
  onCopyFiltered: () => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const busy = copyingLink || copyingFilteredLink;
  const itemClass =
    "flex h-8 w-full items-center gap-2 whitespace-nowrap rounded-md px-2 text-left text-[13px] text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 disabled:text-zinc-300 disabled:hover:bg-transparent";

  return (
    <>
      <span ref={setAnchor} className="inline-flex shrink-0 md:hidden">
        <IconButton
          tone="report"
          label="Copy link actions"
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={busy}
          onClick={() => setOpen((o) => !o)}
        >
          {busy ? <Spinner size={14} /> : <Icon name="link" size={15} />}
        </IconButton>
      </span>
      <Popover label="Copy link actions" anchor={anchor} open={open} onClose={() => setOpen(false)} align="end" width={236}>
        <div role="menu" className="flex flex-col p-1">
          <button
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              onCopyPlain();
            }}
            className={itemClass}
          >
            {copyingLink ? (
              <>
                <Spinner size={12} className="shrink-0 text-indigo-600" /> Copying…
              </>
            ) : (
              <>
                <Icon name="copy" size={14} className="shrink-0" /> Copy link
              </>
            )}
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              onCopyFiltered();
            }}
            className={itemClass}
          >
            {copyingFilteredLink ? (
              <>
                <Spinner size={12} className="shrink-0 text-indigo-600" /> Copying…
              </>
            ) : (
              <>
                <Icon name="filter" size={14} className="shrink-0" /> Copy link with current filters
              </>
            )}
          </button>
        </div>
      </Popover>
    </>
  );
}
