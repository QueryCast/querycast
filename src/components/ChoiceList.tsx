import type { KeyboardEvent } from "react";

export type Choice<T> = { value: T; label: string; hint?: string };

/** A short single-choice list (radio group) with arrow-key movement. Rendered inline, so it works inside a popover or a dialog. */
export function ChoiceList<T extends string | number>({
  labelledBy,
  choices,
  selected,
  onSelect,
  disabled,
}: {
  labelledBy: string;
  choices: Choice<T>[];
  selected: T | undefined;
  onSelect: (value: T) => void;
  disabled?: boolean;
}) {
  const selectedIndex = Math.max(0, choices.findIndex((choice) => choice.value === selected));
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
    if (!step || disabled || choices.length === 0) return;
    e.preventDefault();
    const next = (selectedIndex + step + choices.length) % choices.length;
    onSelect(choices[next]!.value);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      onKeyDown={onKeyDown}
      className="max-h-44 overflow-y-auto rounded-md border border-zinc-200 bg-white p-1"
    >
      {choices.map((choice, i) => {
        const checked = i === selectedIndex;
        return (
          <button
            key={choice.value}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            disabled={disabled}
            onClick={() => onSelect(choice.value)}
            className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] transition-colors disabled:cursor-default ${
              checked ? "bg-indigo-50 text-indigo-900" : "text-zinc-800 hover:bg-zinc-50"
            } disabled:opacity-60`}
          >
            <span
              aria-hidden="true"
              className={`flex size-3.5 shrink-0 items-center justify-center rounded-full border ${
                checked ? "border-indigo-600 bg-indigo-600" : "border-zinc-300 bg-white"
              }`}
            >
              {checked && <span className="size-1.5 rounded-full bg-white" />}
            </span>
            <span className="min-w-0 flex-1 truncate">{choice.label}</span>
            {choice.hint && <span className="shrink-0 text-[11px] text-zinc-400">{choice.hint}</span>}
          </button>
        );
      })}
    </div>
  );
}
