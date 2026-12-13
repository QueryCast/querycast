import { useState } from "react";
import type { Field } from "../../document/types";

const ISO = "__iso__";
const CUSTOM = "__custom__";

export const DATE_FORMATS: { value: string; label: string }[] = [
  { value: "%d/%m/%Y", label: "DD/MM/YYYY · 31/12/2024" },
  { value: "%m/%d/%Y", label: "MM/DD/YYYY · 12/31/2024" },
  { value: "%d.%m.%Y", label: "DD.MM.YYYY · 31.12.2024" },
  { value: "%d-%m-%Y", label: "DD-MM-YYYY · 31-12-2024" },
  { value: "%Y/%m/%d", label: "YYYY/MM/DD · 2024/12/31" },
  { value: "%d %b %Y", label: "D Mon YYYY · 31 Dec 2024" },
  { value: "%b %d, %Y", label: "Mon D, YYYY · Dec 31, 2024" },
  { value: "%d/%m/%Y %H:%M", label: "DD/MM/YYYY HH:MM" },
  { value: "%m/%d/%Y %H:%M", label: "MM/DD/YYYY HH:MM" },
  { value: "%d/%m/%Y %H:%M:%S", label: "DD/MM/YYYY HH:MM:SS" },
  { value: "%m/%d/%Y %I:%M %p", label: "MM/DD/YYYY hh:MM AM/PM" },
  { value: "%d.%m.%Y %H:%M", label: "DD.MM.YYYY HH:MM" },
];

const selectCls =
  "h-7 w-full rounded-md border border-zinc-200 bg-white px-1.5 text-[13px] text-zinc-800 outline-none hover:border-zinc-300 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100";

export function DateFormatControl({
  field,
  onChange,
}: {
  field: Field;
  onChange: (patch: Partial<Field>, coalesceKey?: string) => void;
}) {
  const known = field.dateFormat === undefined || DATE_FORMATS.some((f) => f.value === field.dateFormat);
  const [custom, setCustom] = useState(!known);
  const selectValue = custom ? CUSTOM : field.dateFormat ?? ISO;

  return (
    <div className="flex flex-col gap-1">
      <select
        className={selectCls}
        value={selectValue}
        aria-label={`Date format for ${field.name}`}
        onChange={(e) => {
          const v = e.target.value;
          if (v === CUSTOM) {
            setCustom(true);
            return;
          }
          setCustom(false);
          onChange({ dateFormat: v === ISO ? undefined : v, dateFormatAmbiguous: undefined });
        }}
      >
        <option value={ISO}>ISO · 2024-12-31 (auto)</option>
        {DATE_FORMATS.map((f) => (
          <option key={f.value} value={f.value}>
            {f.label}
          </option>
        ))}
        <option value={CUSTOM}>Custom…</option>
      </select>
      {custom && (
        <input
          className={`${selectCls} font-mono text-xs`}
          value={field.dateFormat ?? ""}
          placeholder="%d/%m/%Y %H:%M"
          spellCheck={false}
          aria-label={`Custom date format for ${field.name}`}
          onChange={(e) =>
            onChange({ dateFormat: e.target.value || undefined, dateFormatAmbiguous: undefined }, `field:${field.id}:format`)
          }
        />
      )}
      {field.dateFormatAmbiguous && (
        <span
          className="inline-flex w-fit items-center gap-1 rounded bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-700"
          title="Every sampled date has a day and month of 12 or less, so DD/MM and MM/DD cannot be told apart. Check the preview and pick the right format."
        >
          Ambiguous day/month order, check the format
        </span>
      )}
    </div>
  );
}
