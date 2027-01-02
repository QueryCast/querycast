import { reloadChangedReport, saveChangedReportAsCopy, settleConflict } from "../app/boot";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { useUiStore } from "../ui/store";
import { Button } from "./ui/Button";
import { Notice } from "./ui/Notice";
import { Spinner } from "./ui/Spinner";
import { ModalShell } from "./datasource/ModalShell";

type ChoiceId = "mine" | "theirs" | "copy" | "reload";
type Choice = { id: ChoiceId; label: string; busyLabel: string; hint: string; run: () => Promise<void> };

const COPY: Choice = { id: "copy", label: "Save as copy", busyLabel: "Saving…", hint: "Keep both: my version goes to a new report.", run: saveChangedReportAsCopy };

// Everything else both sides changed is merged either way.
const MERGE_CHOICES: Choice[] = [
  { id: "mine", label: "Keep mine", busyLabel: "Saving…", hint: "Use my version of what is listed above.", run: () => settleConflict("local") },
  { id: "theirs", label: "Use theirs", busyLabel: "Loading…", hint: "Use the other version of what is listed above.", run: () => settleConflict("remote") },
  COPY,
];

// What this edit was made on isn't known, so there is nothing to merge with.
const CHOICES: Choice[] = [
  COPY,
  { id: "reload", label: "Reload", busyLabel: "Reloading…", hint: "Discard my changes and load the current report.", run: reloadChangedReport },
];

const SHOWN = 5;

// No close on Escape: the change is unsaved until a choice is made. Open exactly while the session holds a conflict,
// so a choice that conflicts again keeps it open.
export function ConflictDialog({ copies = true }: { copies?: boolean }) {
  const conflict = useUiStore((s) => s.saveConflict);
  const action = useAsyncAction<ChoiceId>();
  if (!conflict) return null;
  const { clashes } = conflict;
  const choices = (clashes ? MERGE_CHOICES : CHOICES).filter((choice) => copies || choice !== COPY);

  const choose = (choice: Choice) => {
    void action.run(() => choice.run(), { key: choice.id });
  };

  return (
    <ModalShell label="Changed elsewhere" className="max-w-md" onClose={() => undefined}>
      <div className="flex flex-col gap-3 p-5">
        <h2 className="text-sm font-semibold text-zinc-900">Changed elsewhere</h2>
        <p className="text-[13px] text-zinc-600">
          {clashes
            ? "You and someone else, another tab or an AI tool changed the same thing. Your latest changes are not saved yet."
            : "This report was saved from another tab or by someone else after you opened it. Your latest changes are not saved yet."}
        </p>
        {clashes && (
          <ul className="list-disc rounded-md bg-muted py-2 pr-3 pl-7 text-[13px] text-foreground">
            {clashes.slice(0, SHOWN).map((clash) => (
              <li key={clash} className="break-words">
                {clash}
              </li>
            ))}
            {clashes.length > SHOWN && <li>{clashes.length - SHOWN} more</li>}
          </ul>
        )}
        <div className="flex flex-col gap-2">
          {choices.map((choice) => {
            const active = action.isRunning(choice.id);
            return (
              <div key={choice.id} className="flex items-center justify-between gap-3">
                <span className="min-w-0 text-xs text-zinc-500">{choice.hint}</span>
                <Button
                  variant={choice === choices[0] ? "primary" : "secondary"}
                  className="w-32 shrink-0 whitespace-nowrap"
                  disabled={action.running}
                  aria-busy={active || undefined}
                  onClick={() => choose(choice)}
                >
                  {active ? (
                    <>
                      <Spinner size={12} className="shrink-0" /> {choice.busyLabel}
                    </>
                  ) : (
                    choice.label
                  )}
                </Button>
              </div>
            );
          })}
        </div>
        {action.outcome?.kind === "error" && <Notice tone="error">{action.outcome.message}</Notice>}
      </div>
    </ModalShell>
  );
}
