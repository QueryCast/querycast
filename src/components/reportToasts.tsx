import { useEffect, useEffectEvent } from "react";
import { toast } from "@ui-sdk/react/toast";
import { discardAiChange, dismissAiChanges, undoAiChange, useAiChanges } from "../app/aiChanges";
import { proposalPreviewPath } from "../app/earlyStart";
import { formatClockTime, formatExactTime, formatRelativeTime } from "../app/formatTime";
import { useBoundSources } from "../app/sheetBindings";
import { applyBoundUpdates } from "../data/actions";
import { useDocumentStore } from "../document/store";
import { useNow } from "../hooks/useUntracked";
import type { AiChange } from "../persistence/repositories";
import { useUiStore } from "../ui/store";
import { toastOutcome, UNTIL_DISMISSED, type ToastLook } from "../ui/toasts";
import { Button } from "./ui/Button";

function Ago({ at }: { at: string }) {
  const now = useNow();
  return (
    <time dateTime={at} title={formatExactTime(at)}>
      {formatRelativeTime(at, now)}
    </time>
  );
}

/** Says how it ended in a toast of its own. What it throws keeps the toast it was pressed in open. */
async function settle(job: Promise<string>, failed: string): Promise<void> {
  try {
    toastOutcome({ kind: "success", message: await job });
  } catch (error) {
    toastOutcome({ kind: "error", message: `${failed}: ${error instanceof Error ? error.message : String(error)}` });
    throw error;
  }
}

function showAiChange(id: string, change: AiChange): void {
  const look = (pending: string): ToastLook => ({ icon: "sparkle", pending });
  if (change.status === "proposed") {
    toast(`${change.tool} wants to change this report`, {
      id,
      ...UNTIL_DISMISSED,
      description: `${change.summary}. Nothing changes until you apply it.`,
      action: { label: "Preview", href: proposalPreviewPath(change.reportId, change.id), dismiss: false },
      cancel: { label: "Discard", onCancel: () => settle(discardAiChange(change).then(() => "Change discarded."), "Could not discard it") },
      dismissible: false,
      data: look("Discarding…"),
    });
    return;
  }
  toast(`${change.tool} changed this report`, {
    id,
    ...UNTIL_DISMISSED,
    description: (
      <>
        {change.summary} · <Ago at={change.createdAt} />
      </>
    ),
    action: { label: "Undo change", onAction: () => settle(undoAiChange(change), "Could not undo it") },
    data: look("Undoing…"),
    onDismiss: ({ reason }) => {
      if (reason === "close-press" || reason === "swipe" || reason === "escape-key") dismissAiChanges();
    },
  });
}

/** What an AI tool did to the open report, until it is undone or dismissed. One waiting for approval comes before one already made. */
export function useAiChangeToast(): void {
  const editing = useUiStore((s) => s.mode === "edit" && !s.shareViewOnly);
  const changes = useAiChanges((s) => s.changes);
  const dismissed = useAiChanges((s) => s.dismissed);
  const change = editing ? (changes.find(({ status }) => status === "proposed") ?? changes.find(({ id }) => !dismissed.includes(id))) : undefined;
  const id = change && `ai-change:${change.id}`;
  const status = change?.status;
  const summary = change?.summary;
  const show = useEffectEvent((toastId: string) => change && showAiChange(toastId, change));
  useEffect(() => {
    if (id && status && summary !== undefined) show(id);
  }, [id, status, summary]);
  useEffect(() => (id ? () => toast.dismiss(id) : undefined), [id]);
}

const NEW_DATA = "new-data";

function showNewData(): void {
  const { updated, asOf } = applyBoundUpdates();
  if (updated > 0) toastOutcome({ kind: "success", message: asOf ? `Updated to ${formatClockTime(asOf)}` : "Updated" });
}

/** Offers data the server has read since the report opened. Dismissed, it is offered again once there is newer data. */
export function useNewDataToast(): void {
  const pending = useBoundSources((s) => Object.values(s.bound).flatMap((b) => b.pendingUpdate?.hash ?? []).join());
  useEffect(() => {
    if (!pending) return;
    const look: ToastLook = { icon: "refresh" };
    toast("New data available", { id: NEW_DATA, ...UNTIL_DISMISSED, action: { label: "Update", onAction: showNewData }, data: look });
    return () => toast.dismiss(NEW_DATA);
  }, [pending]);
}

const REFRESH_FAILURE = "refresh-failure";

// Empty for viewers: the server tells editors only.
function useCantRefreshSources() {
  const bound = useBoundSources((s) => s.bound);
  const sources = useDocumentStore((s) => s.report.dataSources);
  return sources.filter((ds) => bound[ds.id]?.failure?.kind === "broken");
}

function CantRefreshSources() {
  const openDataSource = useUiStore((s) => s.openDataSource);
  const sources = useCantRefreshSources();
  const oldest = sources.flatMap((ds) => ds.snapshot?.createdAt ?? []).sort()[0];
  return (
    <>
      {oldest && (
        <>
          Data as of <Ago at={oldest} />.
        </>
      )}
      <span className="mt-2 flex flex-wrap gap-2">
        {sources.map((ds) => (
          <Button key={ds.id} className="max-w-full" onClick={() => openDataSource(ds.id)}>
            <span className="truncate">Open {ds.name}</span>
          </Button>
        ))}
      </span>
    </>
  );
}

export function useRefreshFailureToast(): void {
  const editing = useUiStore((s) => s.mode === "edit" && !s.shareViewOnly);
  // Out of the way while a source is open in the data editor (which says why, and what to do).
  const sourceOpen = useUiStore((s) => s.activeDataSourceId !== null);
  const dismissed = useBoundSources((s) => s.bannerDismissed);
  const broken = useCantRefreshSources().length;
  const count = editing && !sourceOpen && !dismissed ? broken : 0;
  useEffect(() => {
    if (count === 0) return;
    toast.warning(count === 1 ? "1 data source can't refresh" : `${count} data sources can't refresh`, {
      id: REFRESH_FAILURE,
      ...UNTIL_DISMISSED,
      description: <CantRefreshSources />,
      onDismiss: ({ reason }) => {
        if (reason !== "imperative") useBoundSources.getState().dismissBanner();
      },
    });
    return () => toast.dismiss(REFRESH_FAILURE);
  }, [count]);
}

const SAVE_ERROR = "save-error";

export function useSaveErrorToast(): void {
  const error = useUiStore((s) => s.autosaveError);
  useEffect(() => {
    if (!error) return;
    toast.error("Could not save draft", {
      id: SAVE_ERROR,
      ...UNTIL_DISMISSED,
      description: error,
      onDismiss: ({ reason }) => {
        if (reason !== "imperative") useUiStore.getState().setAutosaveError(null);
      },
    });
    return () => toast.dismiss(SAVE_ERROR);
  }, [error]);
}
