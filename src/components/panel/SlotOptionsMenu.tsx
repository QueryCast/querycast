import { useId, useRef, useState, type ReactNode, type Ref } from "react";
import type { MetricCalculation, MetricRef, NumberFormat, NumberFormatSettings } from "../../document/types";
import { currencyCodeInput } from "../../document/fieldSemantics";
import { Icon } from "../ui/Icon";
import { ListPopover } from "../ui/ListPopover";
import { formatTag, NUMBER_FORMAT_OPTIONS } from "../ui/NumberFormatSelect";
import { Select } from "../ui/Select";
import { Popover } from "../ui/Popover";
import { TextInput } from "./controls";

type NameProps = {
  label: string | undefined;
  /** The name the chart shows when this one is empty. */
  defaultLabel: string;
  onLabelChange: (label: string) => void;
};

export function MetricOptionsMenu({
  settings,
  onCalculationChange,
  forLabel,
  inheritLabel,
  onChange,
  ...name
}: NameProps & {
  settings: MetricRef;
  onCalculationChange?: (showAs: MetricCalculation | undefined) => void;
  forLabel: string;
  inheritLabel: string;
  onChange: (next: NumberFormatSettings, typingCurrency?: boolean) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const draft = useNameDraft(name);
  const close = () => {
    draft.commit();
    setOpen(false);
    anchor?.focus({ preventScroll: true });
  };
  const value = settings.numberFormat ?? "inherit";
  const tag = formatTag(settings);
  return (
    <>
      <OptionsButton
        ref={setAnchor}
        open={open}
        marked={!!settings.showAs || !!tag || !!name.label?.trim()}
        title={tag ? `Number format: ${value === "currency" ? `Currency (${tag})` : (NUMBER_FORMAT_OPTIONS.find((o) => o.value === value)?.label ?? tag)}` : "Metric options"}
        ariaLabel={`Options for ${forLabel}`}
        popup="listbox"
        onClick={() => setOpen((o) => !o)}
      />
      <ListPopover<NumberFormat | "inherit">
        anchor={anchor}
        open={open}
        onClose={close}
        align="end"
        width={onCalculationChange ? 264 : 220}
        maxHeight={onCalculationChange ? 440 : undefined}
        value={value}
        options={[{ value: "inherit" as const, label: inheritLabel }, ...NUMBER_FORMAT_OPTIONS].map((o) => ({ ...o, group: "Number format" }))}
        keepOpenOn="currency"
        onSelect={(v) =>
          onChange({
            numberFormat: v === "inherit" ? undefined : v,
            currency: v === "currency" ? settings.currency : undefined,
          })
        }
        header={
          <>
            <NameField draft={draft} defaultLabel={name.defaultLabel} forLabel={forLabel} onDone={close} />
            {onCalculationChange && (
              <MenuField label="Show as">
                <Select<MetricCalculation | "normal">
                  ariaLabel={`Show as for ${forLabel}`}
                  className="w-full"
                  value={settings.showAs ?? "normal"}
                  options={[
                    { value: "normal", label: "Normal" },
                    { value: "runningTotal", label: "Running total" },
                    { value: "percentOfTotal", label: "Percent of total" },
                    { value: "difference", label: "Difference from previous" },
                    { value: "percentChange", label: "Percent change from previous" },
                  ]}
                  onChange={(v) => onCalculationChange(v === "normal" ? undefined : v)}
                />
              </MenuField>
            )}
          </>
        }
        footer={
          value === "currency" && (
            <label className="flex items-center justify-between gap-2 border-t border-zinc-100 px-3 py-2 text-zinc-600">
              Currency code
              <input
                aria-label={`Currency for ${forLabel}`}
                className="h-7 w-16 rounded-md border border-zinc-200 bg-white px-2 text-xs uppercase"
                placeholder="USD"
                maxLength={3}
                value={settings.currency ?? ""}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  // Without this the same Enter "clicks" the ⋯ button that focus returns to, reopening the menu.
                  e.preventDefault();
                  close();
                }}
                onChange={(e) =>
                  onChange({ numberFormat: "currency", currency: currencyCodeInput(e.target.value) }, true)
                }
              />
            </label>
          )
        }
      />
    </>
  );
}

export function DimensionOptionsMenu({ forLabel, ...name }: NameProps & { forLabel: string }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const draft = useNameDraft(name);
  const close = () => {
    draft.commit();
    setOpen(false);
    anchor?.focus({ preventScroll: true });
  };
  return (
    <>
      <OptionsButton
        ref={setAnchor}
        open={open}
        marked={!!name.label?.trim()}
        title="Dimension options"
        ariaLabel={`Options for ${forLabel}`}
        popup="dialog"
        onClick={() => setOpen((o) => !o)}
      />
      <Popover label={`Options for ${forLabel}`} anchor={anchor} open={open} onClose={close} align="end" width={220}>
        <NameField draft={draft} defaultLabel={name.defaultLabel} forLabel={forLabel} onDone={close} autoFocus />
      </Popover>
    </>
  );
}

function OptionsButton({ ref, open, marked, title, ariaLabel, popup, onClick }: {
  ref: Ref<HTMLButtonElement>;
  open: boolean;
  marked: boolean;
  title: string;
  ariaLabel: string;
  popup: "listbox" | "dialog";
  onClick: () => void;
}) {
  return (
    <button
      ref={ref}
      type="button"
      title={title}
      aria-label={ariaLabel}
      aria-haspopup={popup}
      aria-expanded={open}
      onClick={onClick}
      className={`relative flex size-6 shrink-0 items-center justify-center rounded transition-colors hover:bg-zinc-100 hover:text-zinc-700 ${
        open ? "bg-zinc-100 text-zinc-700" : "text-zinc-500"
      }`}
    >
      <Icon name="more" size={14} />
      {marked && <span aria-hidden className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-indigo-500 ring-2 ring-white" />}
    </button>
  );
}

// The chart takes the name once typing is done (Enter, leaving the field or closing the menu), not on every key.
// Closing the menu blurs the field too, so the pending name is read and cleared through a ref to commit it once.
function useNameDraft({ label, onLabelChange }: NameProps) {
  const [draft, setDraftState] = useState<string | null>(null);
  const pending = useRef<string | null>(null);
  const setDraft = (value: string) => {
    pending.current = value;
    setDraftState(value);
  };
  const commit = () => {
    const value = pending.current;
    if (value === null) return;
    pending.current = null;
    setDraftState(null);
    const next = value.trim() ? value : "";
    if (next !== (label ?? "")) onLabelChange(next);
  };
  return { value: draft ?? label ?? "", setDraft, commit };
}

function NameField({ draft, defaultLabel, forLabel, onDone, autoFocus }: {
  draft: ReturnType<typeof useNameDraft>;
  defaultLabel: string;
  forLabel: string;
  onDone: () => void;
  autoFocus?: boolean;
}) {
  const id = useId();
  return (
    <MenuField label="Name" htmlFor={id}>
      <TextInput
        id={id}
        aria-label={`Name for ${forLabel}`}
        placeholder={defaultLabel}
        title={defaultLabel}
        value={draft.value}
        autoFocus={autoFocus}
        onChange={(e) => draft.setDraft(e.target.value)}
        onBlur={draft.commit}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          onDone();
        }}
      />
    </MenuField>
  );
}

function MenuField({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="border-b border-border-subtle px-3 pt-2 pb-2.5 last:border-b-0">
      <label htmlFor={htmlFor} className="mb-1 block text-[11px] font-medium tracking-wide text-subtle-foreground uppercase">
        {label}
      </label>
      {children}
    </div>
  );
}
