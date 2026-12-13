import { useState, type FormEvent } from "react";
import { addSampleData } from "../../data/actions";
import { SAMPLE_ROWS } from "../../data/sample";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { ChoiceList, type Choice } from "../ChoiceList";
import { ModalShell } from "../datasource/ModalShell";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Spinner } from "../ui/Spinner";

/** Sizes with their rough load time (generate + import, measured in a dev build); the small ones load in about a second. */
const SIZES: Choice<number>[] = [[10_000], [50_000], [250_000, "~2 s"], [1_000_000, "~5 s"]].map(([rows, hint]) => ({
  value: rows as number,
  label: `${(rows as number).toLocaleString("en-US")} rows`,
  hint: rows === SAMPLE_ROWS ? "default" : (hint as string | undefined),
}));

export function SampleDataDialog({ onClose }: { onClose: () => void }) {
  const [rows, setRows] = useState(SAMPLE_ROWS);
  const { running, run } = useAsyncAction();
  const close = () => {
    if (!running) onClose();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await addSampleData(rows);
      onClose();
    });
  };

  return (
    <ModalShell label="Add sample data" className="max-w-sm" onClose={close}>
      <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Icon name="sparkle" size={16} className="text-primary" />
            <h2 className="text-sm font-semibold text-foreground">Add sample data</h2>
          </div>
          <IconButton label="Close sample data dialog" disabled={running} onClick={close}>
            <Icon name="x" size={16} />
          </IconButton>
        </div>
        <div className="flex flex-col gap-2 px-5 py-4">
          <p className="text-xs text-muted-foreground">A generated sales table with regions, countries, products, channels, units and revenue.</p>
          <span id="sample-size-label" className="mt-1 text-xs font-medium text-secondary-foreground">
            Size
          </span>
          <ChoiceList labelledBy="sample-size-label" choices={SIZES} selected={rows} onSelect={setRows} disabled={running} />
        </div>
        <div className="flex justify-end gap-2 border-t border-border-subtle bg-canvas px-5 py-3">
          <Button type="button" size="lg" disabled={running} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="lg" className="whitespace-nowrap" autoFocus disabled={running} aria-busy={running || undefined}>
            {running ? (
              <>
                <Spinner size={12} className="shrink-0" /> Loading sample…
              </>
            ) : (
              "Load sample"
            )}
          </Button>
        </div>
      </form>
    </ModalShell>
  );
}
