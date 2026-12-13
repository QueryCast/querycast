import { reloadChangedReport, saveChangedReportAsCopy } from "../app/boot";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { useUiStore } from "../ui/store";
import { Button } from "./ui/Button";
import { Spinner } from "./ui/Spinner";
import { ModalShell } from "./datasource/ModalShell";

// No "Overwrite": nobody can see whose change they would wipe. Save as copy keeps both and is the default; collaboration
// replaces this dialog later.
const CHOICES = [
  { id: "copy", label: "Save as copy", busyLabel: "Saving…", hint: "Keep both: my version goes to a new report.", run: saveChangedReportAsCopy },
  { id: "reload", label: "Reload", busyLabel: "Reloading…", hint: "Discard my changes and load the current report.", run: reloadChangedReport },
] as const;

type ChoiceId = (typeof CHOICES)[number]["id"];

// No close on Escape: the change is unsaved until a choice is made. Open exactly while the session holds a conflict,
// so a choice that conflicts again keeps it open.
export function ConflictDialog() {
  const open = useUiStore((s) => s.saveConflict);
  const action = useAsyncAction<ChoiceId>();
  if (!open) return null;

  const choose = (choice: (typeof CHOICES)[number]) => {
    void action.run(() => choice.run(), { key: choice.id });
  };

  return (
    <ModalShell label="Changed elsewhere" className="max-w-md" onClose={() => undefined}>
      <div className="flex flex-col gap-3 p-5">
        <h2 className="text-sm font-semibold text-zinc-900">Changed elsewhere</h2>
        <p className="text-[13px] text-zinc-600">
          This report was saved from another tab or by someone else after you opened it. Your latest changes are not saved yet.
        </p>
        <div className="flex flex-col gap-2">
          {CHOICES.map((choice) => {
            const active = action.isRunning(choice.id);
            return (
              <div key={choice.id} className="flex items-center justify-between gap-3">
                <span className="min-w-0 text-xs text-zinc-500">{choice.hint}</span>
                <Button
                  variant={choice.id === "copy" ? "primary" : "secondary"}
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
      </div>
    </ModalShell>
  );
}
