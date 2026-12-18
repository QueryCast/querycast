import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { DataSource, DataWidget, Parameter, ParameterValue } from "../../document/types";
import { sliderStep } from "../../query/controlClauses";
import { formatParameterValue, resolveParameterValue } from "../../query/parameters";
import { useUiStore } from "../../ui/store";
import { widgetTypeLabel } from "../../widgets/meta";
import { Icon } from "../ui/Icon";
import { ListPopover, type ListOption } from "../ui/ListPopover";
import { returnFocus } from "../ui/Popover";

const TEXT_COMMIT_DELAY_MS = 250;

// Never creates a filter; writes only to `useUiStore.parameters[param.id]`.
export function ParameterControl({ widget, ds }: { widget: DataWidget; ds: DataSource | undefined }) {
  const param = ds?.parameters?.find((p) => p.id === widget.parameterId) ?? null;
  const rawValue = useUiStore((s) => (param ? s.parameters[param.id] : undefined));
  const setParameter = useUiStore((s) => s.setParameter);
  const value: ParameterValue | undefined = param
    ? resolveParameterValue(param, rawValue !== undefined ? { [param.id]: rawValue } : undefined)
    : undefined;

  const showLabel = widget.style.showTitle !== false;
  const label = widget.style.title?.trim() || param?.name || widgetTypeLabel(widget.type);
  const inlineCheckbox = param !== null && param.type === "boolean" && !param.allowed;

  const onChange = (next: ParameterValue) => {
    if (param) setParameter(param.id, next);
  };

  return (
    <div className="flex h-full min-h-0 flex-col justify-center gap-[3px] px-3 py-1">
      {showLabel && !inlineCheckbox && (
        <div className="shrink-0 truncate text-[11px] font-medium leading-[14px] text-[var(--qc-muted)]" title={label}>
          {label}
        </div>
      )}
      {!param || value === undefined ? (
        <div className="qc-control-trigger" data-disabled>
          <span className="min-w-0 flex-1 truncate text-[var(--qc-muted)]">Choose a parameter in the panel</span>
        </div>
      ) : param.allowed?.kind === "list" ? (
        <ParameterListControl param={param} values={param.allowed.values} value={value} label={label} onChange={onChange} />
      ) : param.allowed?.kind === "range" ? (
        <ParameterRangeControl
          param={param}
          min={param.allowed.min}
          max={param.allowed.max}
          step={param.allowed.step}
          value={typeof value === "number" ? value : (param.defaultValue as number)}
          label={label}
          onChange={onChange}
        />
      ) : param.type === "boolean" ? (
        <ParameterCheckboxControl
          checked={value === true}
          label={showLabel ? label : null}
          ariaLabel={label}
          onChange={onChange}
        />
      ) : param.type === "number" ? (
        <ParameterNumberInput
          value={typeof value === "number" ? value : (param.defaultValue as number)}
          isDefault={value === param.defaultValue}
          label={label}
          onChange={onChange}
        />
      ) : (
        <ParameterTextInput
          value={String(value)}
          isDefault={value === param.defaultValue}
          label={label}
          onChange={onChange}
        />
      )}
    </div>
  );
}

function ParameterListControl({
  param,
  values,
  value,
  label,
  onChange,
}: {
  param: Parameter;
  values: readonly ParameterValue[];
  value: ParameterValue;
  label: string;
  onChange: (next: ParameterValue) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const close = () => {
    setOpen(false);
    returnFocus(anchor);
  };

  const options: ListOption<string>[] = values.map((v, i) => ({ value: String(i), label: formatParameterValue(v, param.type) }));
  const selectedIndex = values.findIndex((v) => v === value);
  const text = formatParameterValue(value, param.type);
  const active = value !== param.defaultValue;

  return (
    <div className="relative">
      <button
        ref={setAnchor}
        type="button"
        aria-label={`${label}: ${text}`}
        title={text}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-active={active || undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        data-no-shortcuts
        className="qc-control-trigger qc-nodrag"
      >
        <span className="min-w-0 flex-1 truncate">{text}</span>
        <Icon name="chevronDown" size={14} className="shrink-0 text-[var(--qc-muted)]" />
      </button>
      <ListPopover
        anchor={anchor}
        open={open}
        onClose={close}
        options={options}
        value={selectedIndex >= 0 ? String(selectedIndex) : null}
        onSelect={(idx) => {
          const picked = values[Number(idx)];
          if (picked !== undefined) onChange(picked);
        }}
        searchable={values.length > 8}
        searchPlaceholder={`Search ${param.name.toLowerCase()}…`}
        width="anchor"
        minWidth={180}
      />
    </div>
  );
}

function ParameterRangeControl({
  param,
  min,
  max,
  step,
  value,
  label,
  onChange,
}: {
  param: Parameter;
  min: number;
  max: number;
  step?: number;
  value: number;
  label: string;
  onChange: (next: number) => void;
}) {
  const usable = max > min;
  const resolvedStep = step ?? sliderStep({ min, max });
  const clamped = Math.min(max, Math.max(min, value));
  const pct = usable ? ((clamped - min) / (max - min)) * 100 : 0;
  const active = value !== param.defaultValue;

  return (
    <div className="flex h-[28px] items-center gap-2">
      <div className="qc-range qc-nodrag" data-disabled={usable ? undefined : ""}>
        <div className="qc-range-track" />
        <div className="qc-range-fill" style={{ left: "0%", width: `${pct}%` }} />
        <input
          type="range"
          aria-label={label}
          min={min}
          max={max}
          step={resolvedStep}
          value={clamped}
          disabled={!usable}
          onChange={(e) => {
            const next = Number(e.target.value);
            if (Number.isFinite(next)) onChange(next);
          }}
          data-no-shortcuts
          className="!pointer-events-auto cursor-pointer"
        />
      </div>
      <span
        className={`shrink-0 whitespace-nowrap text-right text-[12px] tabular-nums ${active ? "font-medium text-[var(--qc-text)]" : "text-[var(--qc-muted)]"}`}
        data-testid="parameter-slider-value"
      >
        {formatParameterValue(clamped, "number")}
      </span>
    </div>
  );
}

function ParameterNumberInput({
  value,
  isDefault,
  label,
  onChange,
}: {
  value: number;
  isDefault: boolean;
  label: string;
  onChange: (next: number) => void;
}) {
  const formatted = formatParameterValue(value, "number");
  const [draft, setDraft] = useState(formatted);
  const [prevFormatted, setPrevFormatted] = useState(formatted);
  if (prevFormatted !== formatted) {
    setPrevFormatted(formatted);
    setDraft(formatted);
  }

  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed === "") {
      setDraft(formatted);
      return;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      const normalized = Object.is(parsed, -0) ? 0 : parsed;
      onChange(normalized);
      setDraft(formatParameterValue(normalized, "number"));
    } else {
      setDraft(formatted);
    }
  };

  return (
    <input
      type="text"
      inputMode="decimal"
      value={draft}
      aria-label={label}
      data-active={!isDefault || undefined}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape") {
          setDraft(formatted);
          e.currentTarget.blur();
        }
      }}
      data-no-shortcuts
      className="qc-control-trigger qc-control-input qc-nodrag tabular-nums"
    />
  );
}

function ParameterTextInput({
  value,
  isDefault,
  label,
  onChange,
}: {
  value: string;
  isDefault: boolean;
  label: string;
  onChange: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [prevValue, setPrevValue] = useState(value);
  if (prevValue !== value) {
    setPrevValue(value);
    setDraft(value);
  }
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const isStored = useEffectEvent((next: string) => next === value);
  const commitLatest = useEffectEvent((next: string) => onChange(next));

  useEffect(() => {
    if (isStored(draft)) return;
    timer.current = setTimeout(() => commitLatest(draft), TEXT_COMMIT_DELAY_MS);
    return () => clearTimeout(timer.current);
  }, [draft]);

  const commitNow = (next: string) => {
    clearTimeout(timer.current);
    if (next !== value) onChange(next);
  };

  return (
    <input
      type="text"
      value={draft}
      aria-label={label}
      data-active={!isDefault || undefined}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => commitNow(draft)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commitNow(draft);
        } else if (e.key === "Escape") {
          clearTimeout(timer.current);
          setDraft(value);
          e.currentTarget.blur();
        }
      }}
      data-no-shortcuts
      className="qc-control-trigger qc-control-input qc-nodrag"
    />
  );
}

function ParameterCheckboxControl({
  checked,
  label,
  ariaLabel,
  onChange,
}: {
  checked: boolean;
  label: string | null;
  ariaLabel: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="qc-nodrag flex h-[28px] cursor-pointer items-center gap-2 text-[13px] text-[var(--qc-text)]" title={label ?? ariaLabel}>
      <input
        type="checkbox"
        checked={checked}
        aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.checked)}
        data-no-shortcuts
        className="size-4 shrink-0 cursor-pointer accent-[var(--qc-accent)]"
      />
      {label !== null && <span className="min-w-0 truncate">{label}</span>}
    </label>
  );
}
