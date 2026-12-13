import type { NumberFormat, NumberFormatSettings } from "../../document/types";
import { currencyCodeInput } from "../../document/fieldSemantics";
import { Select } from "./Select";

export const NUMBER_FORMAT_OPTIONS: { value: NumberFormat; label: string; hint: string }[] = [
  { value: "auto", label: "Auto", hint: "" },
  { value: "compact", label: "Compact", hint: "1.2K" },
  { value: "integer", label: "Integer", hint: "1,235" },
  { value: "decimal2", label: "2 decimals", hint: "1,234.57" },
  { value: "percent", label: "Percent", hint: "12.3%" },
  { value: "currency", label: "Currency", hint: "$1,234.50" },
];

export function NumberFormatSelect({
  settings,
  forLabel,
  inheritLabel,
  onChange,
}: {
  settings: NumberFormatSettings;
  forLabel: string;
  inheritLabel: string;
  onChange: (next: NumberFormatSettings, typingCurrency?: boolean) => void;
}) {
  return (
    <div className="flex min-w-0 gap-1.5">
      <Select<NumberFormat | "inherit">
        value={settings.numberFormat ?? "inherit"}
        ariaLabel={`Number format for ${forLabel}`}
        options={[{ value: "inherit", label: inheritLabel }, ...NUMBER_FORMAT_OPTIONS]}
        className="min-w-0 flex-1"
        width={200}
        onChange={(value) => onChange({
          numberFormat: value === "inherit" ? undefined : value,
          currency: value === "currency" ? settings.currency : undefined,
        })}
      />
      {settings.numberFormat === "currency" && (
        <input
          aria-label={`Currency for ${forLabel}`}
          className="h-7 w-14 rounded-md border border-zinc-200 bg-white px-2 text-xs"
          placeholder="USD"
          maxLength={3}
          value={settings.currency ?? ""}
          onChange={(e) => onChange({ numberFormat: "currency", currency: currencyCodeInput(e.target.value) }, true)}
        />
      )}
    </div>
  );
}

export function formatTag(settings: NumberFormatSettings): string | null {
  switch (settings.numberFormat) {
    case undefined:
      return null;
    case "auto":
      return "Auto";
    case "compact":
      return "1.2K";
    case "integer":
      return "1,235";
    case "decimal2":
      return "0.00";
    case "percent":
      return "%";
    case "currency":
      return settings.currency ?? "$";
  }
}
