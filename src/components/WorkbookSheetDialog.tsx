import { useEffect, useState, type FormEvent } from "react";
import { useWorkbookSheetPrompt } from "../ui/workbookSheetPrompt";
import { ChoiceList } from "./ChoiceList";
import { ModalShell } from "./datasource/ModalShell";
import { Button } from "./ui/Button";

export function WorkbookSheetDialog() {
  const prompt = useWorkbookSheetPrompt((s) => s.prompt);
  useEffect(() => () => useWorkbookSheetPrompt.getState().prompt?.answer(null), []);
  return prompt ? <SheetChoice key={prompt.id} prompt={prompt} /> : null;
}

function SheetChoice({ prompt }: { prompt: NonNullable<ReturnType<typeof useWorkbookSheetPrompt.getState>["prompt"]> }) {
  const [selected, setSelected] = useState(() => (prompt.sheets.find((sheet) => !sheet.hidden) ?? prompt.sheets[0])?.name);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (selected !== undefined) prompt.answer(selected);
  };
  return (
    <ModalShell label="Choose a sheet" className="max-w-sm" onClose={() => prompt.answer(null)}>
      <form onSubmit={submit} className="flex min-h-0 flex-col">
        <div className="min-h-0 overflow-y-auto px-5 pb-4 pt-5">
          <h2 className="text-[15px] font-semibold text-zinc-900 text-balance">Choose a sheet</h2>
          <p id="workbook-sheet-label" className="mt-1.5 text-[13px] leading-5 text-zinc-600 text-pretty">
            <span className="break-all font-medium text-zinc-800">{prompt.fileName}</span> has {prompt.sheets.length} sheets. Pick the one
            to add as a data source.
          </p>
          <div className="mt-3">
            <ChoiceList
              labelledBy="workbook-sheet-label"
              choices={prompt.sheets.map((sheet) => ({ value: sheet.name, label: sheet.name || "Untitled sheet", hint: sheet.hidden ? "Hidden" : undefined }))}
              selected={selected}
              onSelect={setSelected}
            />
          </div>
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50 px-5 py-3">
          <Button variant="secondary" size="lg" onClick={() => prompt.answer(null)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="lg" disabled={selected === undefined}>
            Add sheet
          </Button>
        </div>
      </form>
    </ModalShell>
  );
}
