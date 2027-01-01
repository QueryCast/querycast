import { discardAiChange, dismissAiChange, undoAiChange, useAiChanges } from "../app/aiChanges";
import { proposalPreviewPath } from "../app/earlyStart";
import { formatExactTime, formatRelativeTime } from "../app/formatTime";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { useNow } from "../hooks/useUntracked";
import type { AiChange } from "../persistence/repositories";
import { useUiStore } from "../ui/store";
import { Button, IconButton, buttonVariants } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Spinner";

/** A change waiting for approval comes before one already made. */
export function useAiNotice(): AiChange | null {
  const editing = useUiStore((s) => s.mode === "edit" && !s.shareViewOnly);
  const changes = useAiChanges((s) => s.changes);
  const dismissed = useAiChanges((s) => s.dismissed);
  if (!editing) return null;
  return changes.find((change) => change.status === "proposed") ?? changes.find((change) => !dismissed.includes(change.id)) ?? null;
}

export function AiChangeNotice({ change, onDone }: { change: AiChange; onDone: (message: string) => void }) {
  const now = useNow();
  const action = useAsyncAction();
  const proposed = change.status === "proposed";
  const failed = action.outcome?.kind === "error" ? action.outcome.message : null;
  const run = () =>
    void action.run(
      async () => {
        if (proposed) {
          await discardAiChange(change);
          onDone("Change discarded.");
        } else {
          onDone(await undoAiChange(change));
        }
      },
      { formatError: (err) => `Could not ${proposed ? "discard" : "undo"} it: ${err instanceof Error ? err.message : String(err)}` },
    );
  return (
    <div role="status" aria-live="polite" data-testid="ai-change-notice" className="flex items-start gap-2 rounded-md border border-border bg-background px-3 py-2 text-[13px] text-secondary-foreground shadow-sm">
      <Icon name="sparkle" size={16} className="mt-1.5 shrink-0 text-primary" />
      <div className="min-w-0 flex-1 py-1">
        <div className="break-words">
          <span className="font-medium text-foreground">{change.tool}</span> {proposed ? "wants to change" : "changed"} this report
          <span className="text-muted-foreground">
            {" · "}
            <time dateTime={change.createdAt} title={formatExactTime(change.createdAt)}>
              {formatRelativeTime(change.createdAt, now)}
            </time>
          </span>
        </div>
        <div className="mt-0.5 break-words text-xs text-muted-foreground">
          {change.summary}.{proposed && " Nothing changes until you apply it."}
        </div>
        {failed && (
          <div role="alert" className="mt-1 break-words text-xs text-destructive">
            {failed}
          </div>
        )}
        <div className="mt-2 flex flex-wrap gap-2">
          {proposed && (
            <a href={proposalPreviewPath(change.reportId, change.id)} className={buttonVariants({ variant: "primary" })}>
              Preview
            </a>
          )}
          <Button disabled={action.running} aria-busy={action.running || undefined} onClick={run}>
            {action.running && <Spinner size={12} className="shrink-0" />}
            {action.running ? (proposed ? "Discarding…" : "Undoing…") : proposed ? "Discard" : "Undo change"}
          </Button>
        </div>
      </div>
      {!proposed && (
        <IconButton label="Dismiss notice" className="shrink-0" disabled={action.running} onClick={() => dismissAiChange(change.id)}>
          <Icon name="x" size={14} />
        </IconButton>
      )}
    </div>
  );
}
