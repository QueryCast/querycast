import type { SheetTab } from "../data/googleDrive";
import { ChoiceList } from "./ChoiceList";

// Rendered inline (no nested popover), so it works inside a popover or a dialog.
export function SheetTabFields({
  idPrefix,
  tabs,
  selected,
  onSelect,
  range,
  onRangeChange,
  disabled,
  hideTabLabel,
}: {
  idPrefix: string;
  tabs: SheetTab[];
  selected: number | undefined;
  onSelect: (sheetId: number) => void;
  range: string;
  onRangeChange: (range: string) => void;
  disabled?: boolean;
  /** The surrounding section is already headed "Tab": keep the label for screen readers only. */
  hideTabLabel?: boolean;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <span id={`${idPrefix}-tab-label`} className={hideTabLabel ? "sr-only" : "text-xs font-medium text-zinc-700"}>
          Tab
        </span>
        <ChoiceList
          labelledBy={`${idPrefix}-tab-label`}
          choices={tabs.map((tab) => ({ value: tab.sheetId, label: tab.title || "Untitled tab", hint: tab.hidden ? "Hidden" : undefined }))}
          selected={selected}
          onSelect={onSelect}
          disabled={disabled}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${idPrefix}-range`} className="text-xs font-medium text-zinc-700">
          Range <span className="font-normal text-zinc-400">(optional)</span>
        </label>
        <input
          id={`${idPrefix}-range`}
          disabled={disabled}
          value={range}
          onChange={(e) => onRangeChange(e.target.value)}
          placeholder="A1:F500"
          spellCheck={false}
          autoComplete="off"
          className="h-8 rounded-md border border-zinc-200 px-2 font-mono text-[13px] outline-none placeholder:font-sans focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 disabled:bg-zinc-50 disabled:text-zinc-400"
        />
        <p className="text-[11px] text-zinc-500">Leave blank to load the whole tab. The first row of the range is the header.</p>
      </div>
    </div>
  );
}
