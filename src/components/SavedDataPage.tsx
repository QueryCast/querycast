import { Fragment, useEffect, useEffectEvent, useLayoutEffect, useState } from "react";
import { bootApp } from "../app/boot";
import type { InitialReportLoad } from "../app/earlyStart";
import { hasSignIn, reportSession } from "../app/library";
import { listSavedSources, renameSavedSource, shareSavedSource } from "../app/savedSources";
import { attachFile } from "../data/actions";
import { addFiles } from "../data/files";
import { useDataStatus } from "../data/status";
import { useDocumentStore } from "../document/store";
import { isLiveSource, type DataSource } from "../document/types";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { useHistoryShortcuts } from "../hooks/useHistoryShortcuts";
import type { SavedSourceView } from "../persistence/savedSources";
import { useUiStore } from "../ui/store";
import { AccountMenu } from "./AccountMenu";
import { ConflictDialog } from "./ConflictDialog";
import { ConnectorHost } from "./connectors/ConnectorHost";
import { DataSourceSettings, SOURCE_NAME_INPUT } from "./datasource/DataSourceEditor";
import { AddDataCard } from "./DropZone";
import { GlobalDropTarget } from "./GlobalDropTarget";
import { StopSharingDialog } from "./DataPage";
import { LoadingCard } from "./LoadingCard";
import { ReplaceGoogleAccountPrompt } from "./ReplaceGoogleAccountPrompt";
import { useNewDataToast } from "./reportToasts";
import { SaveIndicator } from "./TopBar";
import { Button, buttonVariants } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Notice } from "./ui/Notice";
import { Spinner } from "./ui/Spinner";
import { UndoRedoButtons } from "./UndoRedoButtons";
import { WorkbookSheetDialog } from "./WorkbookSheetDialog";

/** Undo stops at the source itself: removing it is Delete on the Data page, which says what loses its data. */
const canUndo = () => (useDocumentStore.getState().history.past.at(-1)?.dataSources.length ?? 0) > 0;

/** One saved source, edited as the document it is: no canvas, just its data. */
export function SavedDataPage({ id, initial }: { id: string; initial: InitialReportLoad }) {
  const loading = useUiStore((s) => s.draftLoading);
  const ds = useDocumentStore((s) => s.report.dataSources[0]);
  const adding = useDataStatus((s) => Object.values(s.sources).find((status) => status.state === "loading"));
  const autosaveError = useUiStore((s) => s.autosaveError);
  const undoable = useDocumentStore((s) => (s.history.past.at(-1)?.dataSources.length ?? 0) > 0);
  const boot = useEffectEvent(() => bootApp(initial));
  useLayoutEffect(() => boot(), []);
  useHistoryShortcuts(canUndo);
  useNewDataToast();

  const refusal = loading || adding ? "Wait for the data to load first" : ds && (isLiveSource(ds) || ds.sheet) ? "A file can’t replace this data" : null;
  const takeFile = async ([file]: File[]) => {
    if (!file || refusal) return;
    await (ds ? attachFile(ds, file, { replaces: true }) : addFiles([file]));
  };

  return (
    <div className="flex h-full flex-col bg-canvas">
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-2 sm:px-3">
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
          <a href="/" aria-label="QueryCast report library" className="inline-flex h-7 shrink-0 items-center rounded-md px-1.5 transition-colors duration-200 hover:bg-muted motion-reduce:transition-none">
            <picture>
              <source media="(min-width: 64rem)" srcSet="/wordmark.svg" />
              <img src="/icon.svg" alt="" className="h-6 w-auto" />
            </picture>
          </a>
          <span className="shrink-0 text-disabled-foreground" aria-hidden="true">
            /
          </span>
          <a href="/data" className="inline-flex h-7 items-center rounded-md px-1.5 text-[13px] font-medium text-secondary-foreground transition-colors duration-200 hover:bg-muted motion-reduce:transition-none">
            Data
          </a>
          {ds && <SaveIndicator />}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {ds && <UndoRedoButtons canUndo={undoable} />}
          {hasSignIn() && <AccountMenu compact />}
        </div>
      </header>
      <main aria-busy={loading || undefined} className="min-h-0 flex-1 overflow-auto">
        {loading ? null : ds ? (
          <div className="mx-auto flex min-h-full w-full max-w-5xl flex-col gap-3 p-3 sm:p-6">
            <BackToData />
            {autosaveError && <Notice tone="error">Your last change isn’t saved: {autosaveError}</Notice>}
            <Standing id={id} />
            <section aria-label={`Data source: ${ds.name}`} className="flex flex-col overflow-hidden rounded-xl border border-border bg-background shadow-xs">
              <DataSourceSettings ds={ds} section="fields" name={<SavedName key={ds.name} id={id} ds={ds} />} />
            </section>
          </div>
        ) : (
          <div className="mx-auto flex min-h-full w-full max-w-5xl flex-col p-3 sm:p-6">
            <BackToData />
            <div className="flex flex-1 flex-col items-center justify-center gap-4 py-4">{adding ? <LoadingCard status={adding} /> : <AddDataCard />}</div>
          </div>
        )}
      </main>
      <GlobalDropTarget onFiles={takeFile} refusal={refusal} label={ds ? "Drop a file to replace this data" : "Drop a file to add data"} />
      <ConnectorHost singleFile />
      <WorkbookSheetDialog />
      <ConflictDialog copies={false} />
      <ReplaceGoogleAccountPrompt />
    </div>
  );
}

function BackToData() {
  return (
    <a href="/data" className={`${buttonVariants({ variant: "ghost" })} -ml-2 self-start`}>
      <Icon name="arrowLeft" size={14} />
      All data
    </a>
  );
}

/** Saved on its own rather than with the rest: the server refuses a name that is already taken. */
function SavedName({ id, ds }: { id: string; ds: DataSource }) {
  const [draft, setDraft] = useState(ds.name);
  const rename = useAsyncAction();
  const commit = () => {
    const name = draft.trim();
    if (!name || name === ds.name) {
      setDraft(ds.name);
      rename.clearOutcome();
      return;
    }
    void rename.run(async () => {
      await renameSavedSource(id, name);
      await reportSession.sync();
    });
  };
  return (
    <>
      <span className="flex items-center gap-1.5">
        <input
          value={draft}
          disabled={rename.running}
          aria-busy={rename.running || undefined}
          aria-label="Data source name"
          data-draft
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            else if (e.key === "Escape") setDraft(ds.name);
          }}
          className={SOURCE_NAME_INPUT}
        />
        {rename.running && <Spinner size={12} className="shrink-0 text-primary" />}
      </span>
      {rename.outcome?.kind === "error" && (
        <span role="alert" className="block px-1 text-xs text-destructive-strong">
          {rename.outcome.message}
        </span>
      )}
    </>
  );
}

/** Who can use it and which reports do. Asked again after each save, as the first one is what puts it on the list, and after sharing. */
function Standing({ id }: { id: string }) {
  const [saved, setSaved] = useState<SavedSourceView | null>(null);
  const saveStatus = useUiStore((s) => s.saveStatus);
  const share = useAsyncAction();
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (saveStatus !== "saved" || share.running) return;
    let current = true;
    void listSavedSources().then(
      (all) => current && setSaved((shown) => all.find((source) => source.id === id) ?? shown),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [id, saveStatus, share.running]);
  if (!saved) return null;

  const setShared = (shared: boolean) =>
    void share.run(async () => {
      await shareSavedSource(id, shared).finally(() => setConfirming(false));
      setSaved({ ...saved, access: shared ? "shared" : "private" });
    });
  return (
    <section aria-label="Where it is used" className="flex flex-col gap-2 rounded-xl border border-border bg-background px-4 py-3 text-[13px] text-ghost-foreground shadow-xs">
      <div className="flex items-start gap-1.5">
        <Icon name="bar" size={14} className="mt-[3px] shrink-0 text-subtle-foreground" />
        {saved.reports.length === 0 ? (
          <span>Not used in a report yet. It is under “Saved data” when you add data to one.</span>
        ) : (
          <div className="min-w-0">
            <p className="break-words">
              Used in{" "}
              {saved.reports.map((report, i) => (
                <Fragment key={report.id}>
                  {i > 0 && ", "}
                  <a href={`/r/${encodeURIComponent(report.id)}`} className="font-medium text-primary-strong hover:underline">
                    {report.name}
                  </a>
                </Fragment>
              ))}
            </p>
            <p className="text-muted-foreground">New data shows in every report. Changes to names, fields and formulas apply to new reports only.</p>
          </div>
        )}
      </div>
      {saved.access !== "everyone" && (
        <div className="flex flex-col items-start gap-2 min-[480px]:flex-row min-[480px]:items-center">
          <span className="flex min-w-0 flex-1 items-start gap-1.5">
            <Icon name={saved.access === "private" ? "lock" : "link"} size={14} className="mt-[3px] shrink-0 text-subtle-foreground" />
            {!saved.mine
              ? `Shared by ${saved.owner ?? "someone in your workspace"}, and read with their access.`
              : saved.access === "private"
                ? "Only you can use this data. Sharing lets everyone in the workspace use it with your access."
                : "Everyone in the workspace can use this data with your access."}
          </span>
          {saved.mine && (
            <Button className="shrink-0 whitespace-nowrap" disabled={share.running} aria-busy={share.running || undefined} onClick={() => (saved.access === "shared" && saved.reports.length > 0 ? setConfirming(true) : setShared(saved.access === "private"))}>
              {share.running && <Spinner size={12} className="shrink-0 text-primary" />}
              {saved.access === "private" ? (share.running ? "Sharing…" : "Share with workspace") : share.running ? "Stopping…" : "Stop sharing"}
            </Button>
          )}
        </div>
      )}
      {share.outcome?.kind === "error" && <Notice tone="error">{share.outcome.message}</Notice>}
      {confirming && <StopSharingDialog name={saved.name} busy={share.running} onConfirm={() => setShared(false)} onCancel={() => setConfirming(false)} />}
    </section>
  );
}
