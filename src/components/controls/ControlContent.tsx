import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useDocumentStore } from "../../document/store";
import { isLiveSource, type DataSource, type DataWidget, type Field, type FilterClause, type ScalarValue } from "../../document/types";
import { useLiveSourceQuiet } from "../../data/liveQuery";
import { useDataStatus } from "../../data/status";
import { resolveCalendar, todayIso, toIsoDate, type DateRange } from "../../query/calendar";
import { checkboxClause, inputClause, listClause, sliderClause, sliderRange, sliderStep, type NumberRange } from "../../query/controlClauses";
import { useUiStore } from "../../ui/store";
import { setControlFilter } from "../../ui/interaction";
import { formatDimensionValue } from "../../widgets/format";
import { widgetTypeLabel } from "../../widgets/meta";
import { Icon } from "../ui/Icon";
import { Spinner } from "../ui/Spinner";
import { ErrorState } from "../canvas/WidgetStates";
import { DateRangePopover, describeRange } from "./DateRangePopover";
import { optionLabel, OptionsList, OptionsPopover } from "./OptionsPopover";
import { ParameterControl } from "./ParameterControl";
import { shouldLoadControl, useLatchedOpenIntent } from "./useOpenIntent";
import { useControlPlanError, useDateBounds, useNumberBounds, useOptions } from "./useOptions";
import { returnFocus } from "../ui/Popover";

const TriggerChevron = () => <Icon name="chevronDown" size={14} className="shrink-0 text-[var(--qc-muted)]" />;

/** Loads a live dropdown's options in the background, showing a spinner in place of the chevron meanwhile. */
function OptionsPrefetch({ ds, widget, onSettled }: { ds: DataSource | undefined; widget: DataWidget; onSettled: () => void }) {
  const { loading } = useOptions(ds, widget, "");
  useEffect(() => {
    if (!loading) onSettled();
  }, [loading, onSettled]);
  return loading ? <Spinner size={14} className="shrink-0 text-[var(--qc-muted)]" /> : <TriggerChevron />;
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const MAX_LABEL_VALUES = 2;

export function ControlContent({ widget, ds }: { widget: DataWidget; ds: DataSource | undefined }) {
  if (widget.type === "parameter") {
    return <ParameterControl widget={widget} ds={ds} />;
  }
  return <FilterControlContent widget={widget} ds={ds} />;
}

function FilterControlContent({ widget, ds }: { widget: DataWidget; ds: DataSource | undefined }) {
  const dimension = widget.query.dimensions[0];
  const field = ds?.fields.find((f) => f.id === dimension?.fieldId) ?? null;
  const unavailable = useDataStatus((s) => {
    const st = ds ? s.sources[ds.id]?.state : undefined;
    return st === "needs-file" || st === "none";
  });
  const showLabel = widget.style.showTitle !== false;
  const label = widget.style.title?.trim() || field?.name || widgetTypeLabel(widget.type);
  const fixedList = widget.type === "fixedlist";
  const planError = useControlPlanError(ds, widget);

  return (
    <div className={`flex h-full min-h-0 flex-col gap-[3px] px-3 py-1 ${fixedList ? "" : "justify-center"}`}>
      {showLabel && widget.type !== "checkbox" && (
        <div className="shrink-0 truncate text-[11px] font-medium leading-[14px] text-[var(--qc-muted)]" title={label}>
          {label}
        </div>
      )}
      {!field || unavailable ? (
        <div className="qc-control-trigger" data-disabled>
          <span className="min-w-0 flex-1 truncate text-[var(--qc-muted)]">{unavailable ? "Data not loaded" : "Choose a field in the panel"}</span>
        </div>
      ) : planError ? (
        <ErrorState message={planError} compact={!fixedList} />
      ) : widget.type === "daterange" ? (
        <DateRangeControl widget={widget} ds={ds} />
      ) : widget.type === "input" ? (
        <InputControl widget={widget} field={field} />
      ) : widget.type === "slider" ? (
        <SliderControl widget={widget} ds={ds} field={field} />
      ) : widget.type === "checkbox" ? (
        <CheckboxControl widget={widget} field={field} label={showLabel ? label : null} />
      ) : (
        <ListControl widget={widget} ds={ds} multi={widget.type === "multiselect"} />
      )}
    </div>
  );
}

function ListControl({ widget, ds, multi }: { widget: DataWidget; ds: DataSource | undefined; multi: boolean }) {
  const dimension = widget.query.dimensions[0];
  const field = ds?.fields.find((f) => f.id === dimension?.fieldId) ?? null;
  const clause = useUiStore((s) => s.filters[widget.id]?.clause);
  const selected: ScalarValue[] = clause?.kind === "in" ? clause.values : [];
  const onChange = (values: ScalarValue[]) => setControlFilter(widget, listClause(widget, values));

  if (widget.type === "fixedlist") {
    return (
      <div className="qc-nodrag flex min-h-0 flex-1 overflow-hidden rounded-md border border-[var(--qc-border)] bg-[var(--qc-surface)]">
        <OptionsList mode="multi" ds={ds} widget={widget} field={field} selected={selected} onChange={onChange} />
      </div>
    );
  }

  return (
    <DropdownListControl
      widget={widget}
      ds={ds}
      field={field}
      dimensionFieldId={dimension?.fieldId}
      multi={multi}
      selected={selected}
      onChange={onChange}
    />
  );
}

function DropdownListControl({
  widget,
  ds,
  field,
  dimensionFieldId,
  multi,
  selected,
  onChange,
}: {
  widget: DataWidget;
  ds: DataSource | undefined;
  field: Field | null;
  dimensionFieldId: string | undefined;
  multi: boolean;
  selected: ScalarValue[];
  onChange: (values: ScalarValue[]) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const live = isLiveSource(ds);
  const { intent, activated, reset: resetIntent, handlers: intentHandlers } = useLatchedOpenIntent(`${ds?.id ?? ""}:${dimensionFieldId ?? ""}`);
  // Once the charts have loaded, fetch the options a single time so the first open is instant. Later filter changes
  // wait for intent again rather than re-querying every dropdown.
  const [preload, setPreload] = useState<"waiting" | "running" | "done">("waiting");
  const sourceQuiet = useLiveSourceQuiet(live && ds && preload === "waiting" ? ds.id : null);
  // The preload's own query makes the source busy again, so it stays mounted until it settles.
  if (preload === "waiting" && sourceQuiet) setPreload("running");
  if (open && preload !== "done") setPreload("done");
  const prefetching = !open && (preload === "running" || shouldLoadControl(multi ? "multiselect" : "dropdown", ds, { open, intent, activated }));
  const settled = () => {
    setPreload("done");
    resetIntent();
  };
  const close = () => {
    setOpen(false);
    returnFocus(anchor);
  };

  const text =
    selected.length === 0
      ? "All"
      : selected.length <= MAX_LABEL_VALUES
        ? selected.map((v) => optionLabel(v, field)).join(", ")
        : `${selected.slice(0, MAX_LABEL_VALUES).map((v) => optionLabel(v, field)).join(", ")} +${selected.length - MAX_LABEL_VALUES}`;

  return (
    <div className="relative">
      <button
        ref={setAnchor}
        type="button"
        aria-label={`${field?.name ?? "Filter"}: ${text}`}
        title={text}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-active={selected.length > 0 || undefined}
        {...(live ? intentHandlers : undefined)}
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
        <span className={`min-w-0 flex-1 truncate ${selected.length === 0 ? "text-[var(--qc-muted)]" : "pr-5"}`}>{text}</span>
        {prefetching ? <OptionsPrefetch ds={ds} widget={widget} onSettled={settled} /> : <TriggerChevron />}
      </button>
      {selected.length > 0 && <ClearButton label="Clear selection" onClick={() => onChange([])} />}
      <OptionsPopover anchor={anchor} open={open} onClose={close} mode={multi ? "multi" : "single"} ds={ds} widget={widget} field={field} selected={selected} onChange={onChange} />
    </div>
  );
}

function ClearButton({ label, onClick, edge }: { label: string; onClick: () => void; edge?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      data-no-shortcuts
      className={`qc-nodrag absolute ${edge ? "right-0.5" : "right-6"} top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-[var(--qc-muted)] hover:bg-black/5 hover:text-[var(--qc-text)]`}
    >
      <Icon name="x" size={12} />
    </button>
  );
}

const COMMIT_DELAY_MS = 250;

function useCommittedDraft<T>(
  stored: T,
  same: (a: T, b: T) => boolean,
  commit: (value: T) => void,
): [T, (value: T) => void, (value: T) => void] {
  const [draft, setDraft] = useState(stored);
  const [prevStored, setPrevStored] = useState(stored);
  // An equivalent value keeps the draft as typed (a trailing space must survive the commit of its trimmed text).
  if (!same(prevStored, stored)) {
    setPrevStored(stored);
    if (!same(draft, stored)) setDraft(stored);
  }
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const matchesStored = useEffectEvent((value: T) => same(value, stored));
  const commitLatest = useEffectEvent((value: T) => commit(value));
  useEffect(() => {
    if (matchesStored(draft)) return;
    timer.current = setTimeout(() => commitLatest(draft), COMMIT_DELAY_MS);
    return () => clearTimeout(timer.current);
  }, [draft]);
  const commitNow = (value: T) => {
    clearTimeout(timer.current);
    commit(value);
  };
  return [draft, setDraft, commitNow];
}

function InputControl({ widget, field }: { widget: DataWidget; field: Field | null }) {
  const clause = useUiStore((s) => s.filters[widget.id]?.clause);
  const stored = clause?.kind === "contains" ? clause.text : "";
  const commit = (text: string) => setControlFilter(widget, inputClause(widget, text));
  const [text, setText, commitNow] = useCommittedDraft(stored, (a, b) => a.trim() === b.trim(), commit);

  return (
    <div className="relative">
      <input
        type="text"
        value={text}
        placeholder="Contains…"
        aria-label={`${field?.name ?? "Filter"} contains`}
        data-active={text.trim() !== "" || undefined}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commitNow(text);
          if (e.key === "Escape") {
            setText("");
            commitNow("");
          }
        }}
        data-no-shortcuts
        className={`qc-control-trigger qc-control-input qc-nodrag ${text !== "" ? "pr-7" : ""}`}
      />
      {text !== "" && (
        <ClearButton
          edge
          label="Clear text"
          onClick={() => {
            setText("");
            commitNow("");
          }}
        />
      )}
    </div>
  );
}

const sameRange = (a: NumberRange, b: NumberRange) => a.from === b.from && a.to === b.to;

function SliderControl({ widget, ds, field }: { widget: DataWidget; ds: DataSource | undefined; field: Field | null }) {
  const live = isLiveSource(ds);
  const fieldId = widget.query.dimensions[0]?.fieldId;
  const { intent, activated, handlers: intentHandlers } = useLatchedOpenIntent(`${ds?.id ?? ""}:${fieldId ?? ""}`);
  // Live sources pay for min/max scans, so slider bounds load on hover/focus/press intent rather than on mount.
  const { bounds, error, loading } = useNumberBounds(ds, widget, shouldLoadControl("slider", ds, { activated, intent }));
  const clause = useUiStore((s) => s.filters[widget.id]?.clause);
  const stored: NumberRange = bounds ? sliderRange(clause, bounds) : { from: 0, to: 0 };
  const commit = (range: NumberRange) => bounds && setControlFilter(widget, sliderClause(widget, bounds, range));
  const [range, setRange] = useCommittedDraft(stored, sameRange, commit);
  const containerRef = useRef<HTMLDivElement>(null);
  const minInputRef = useRef<HTMLInputElement>(null);

  const usable = bounds !== null && bounds.max > bounds.min;
  // When keyboard focus triggered loading on the placeholder wrapper, transfer focus to the enabled slider input
  // instead of dropping focus to <body> once bounds arrive.
  useIsomorphicLayoutEffect(() => {
    if (usable && containerRef.current && typeof document !== "undefined" && document.activeElement === containerRef.current) {
      minInputRef.current?.focus({ preventScroll: true });
    }
  }, [usable]);

  if (error) return <ErrorState message={error} compact />;

  const min = bounds?.min ?? 0;
  const max = bounds?.max ?? 0;
  const step = bounds ? sliderStep(bounds) : 1;
  const pct = (v: number) => (usable ? ((Math.min(max, Math.max(min, v)) - min) / (max - min)) * 100 : 0);
  const fmt = (v: number) => formatDimensionValue(v, field);
  const active = bounds !== null && (range.from > min || range.to < max);
  const name = field?.name ?? "Value";
  // Thumbs at the same spot: the lower one must stay reachable at the top end, the upper one at the bottom end.
  const lowerOnTop = range.from >= max - (max - min) / 2 && range.from === range.to;

  return (
    <div
      ref={containerRef}
      className="flex h-[28px] items-center gap-2"
      tabIndex={live ? (usable ? -1 : 0) : undefined}
      aria-busy={live && loading ? true : undefined}
      {...(live ? intentHandlers : undefined)}
    >
      <div className="qc-range qc-nodrag" data-disabled={usable ? undefined : ""}>
        <div className="qc-range-track" />
        <div className="qc-range-fill" style={{ left: `${pct(range.from)}%`, right: `${100 - pct(range.to)}%` }} />
        <input
          ref={minInputRef}
          type="range"
          aria-label={`${name} minimum`}
          min={min}
          max={max}
          step={step}
          value={range.from}
          disabled={!usable}
          style={lowerOnTop ? { zIndex: 2 } : undefined}
          onChange={(e) => setRange({ from: Math.min(Number(e.target.value), range.to), to: range.to })}
          data-no-shortcuts
        />
        <input
          type="range"
          aria-label={`${name} maximum`}
          min={min}
          max={max}
          step={step}
          value={range.to}
          disabled={!usable}
          onChange={(e) => setRange({ from: range.from, to: Math.max(Number(e.target.value), range.from) })}
          data-no-shortcuts
        />
      </div>
      <span
        className={`shrink-0 whitespace-nowrap text-right text-[12px] tabular-nums ${active ? "font-medium text-[var(--qc-text)]" : "text-[var(--qc-muted)]"}`}
        data-testid="slider-range"
      >
        {bounds === null ? (live && loading ? "Loading…" : "…") : `${fmt(range.from)} – ${fmt(range.to)}`}
      </span>
    </div>
  );
}

function CheckboxControl({ widget, field, label }: { widget: DataWidget; field: Field | null; label: string | null }) {
  const checked = useUiStore((s) => {
    const clause = s.filters[widget.id]?.clause;
    return clause?.kind === "in" && clause.values.includes(true);
  });
  const name = field?.name ?? "Filter";
  return (
    <label className="qc-nodrag flex h-[28px] cursor-pointer items-center gap-2 text-[13px] text-[var(--qc-text)]" title={label ?? name}>
      <input
        type="checkbox"
        checked={checked}
        aria-label={name}
        onChange={(e) => setControlFilter(widget, checkboxClause(widget, e.target.checked))}
        data-no-shortcuts
        className="size-4 shrink-0 cursor-pointer accent-[var(--qc-accent)]"
      />
      {label !== null && <span className="min-w-0 truncate">{label}</span>}
    </label>
  );
}

function clauseRange(clause: FilterClause | undefined): DateRange {
  if (clause?.kind !== "range") return {};
  const from = toIsoDate(clause.from);
  const to = toIsoDate(clause.to);
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

function DateRangeControl({ widget, ds }: { widget: DataWidget; ds: DataSource | undefined }) {
  const dimension = widget.query.dimensions[0];
  const field = ds?.fields.find((f) => f.id === dimension?.fieldId) ?? null;
  const clause = useUiStore((s) => s.filters[widget.id]?.clause);
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const namedPeriods = useDocumentStore((s) => s.report.namedPeriods);
  const calendar = resolveCalendar({ calendar: savedCalendar });
  const live = isLiveSource(ds);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const { intent, activated, handlers: intentHandlers } = useLatchedOpenIntent(`${ds?.id ?? ""}:${dimension?.fieldId ?? ""}`);
  // Live sources pay for min/max scans, so date bounds load on hover/focus/press intent or open rather than on mount.
  const { bounds, error } = useDateBounds(ds, widget, shouldLoadControl("daterange", ds, { open, intent, activated }));
  const close = () => {
    setOpen(false);
    returnFocus(anchor);
  };

  const range = clauseRange(clause);
  const active = range.from !== undefined || range.to !== undefined;

  const onChange = (next: DateRange) => {
    if (!dimension || (next.from === undefined && next.to === undefined)) return setControlFilter(widget, null);
    setControlFilter(widget, { kind: "range", dimension: { fieldId: dimension.fieldId }, ...next });
  };

  const described = describeRange(range, todayIso(undefined, calendar.timeZone), calendar, namedPeriods);
  const text = described.dates ? `${described.label} (${described.dates})` : described.label;

  if (error) return <ErrorState message={error} compact />;

  return (
    <div className="relative">
      <button
        ref={setAnchor}
        type="button"
        aria-label={`${field?.name ?? "Date"} range: ${[described.label, described.dates].filter(Boolean).join(" ")}`}
        title={text}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-active={active || undefined}
        {...(live ? intentHandlers : undefined)}
        onClick={() => setOpen((o) => !o)}
        data-no-shortcuts
        className="qc-control-trigger qc-nodrag"
      >
        <Icon name="date" size={14} className="shrink-0 text-[var(--qc-muted)]" />
        <span className={`flex min-w-0 flex-1 items-baseline gap-2 ${active ? "pr-5" : "text-[var(--qc-muted)]"}`}>
          <span className="min-w-0 shrink-0 truncate max-w-full">{described.label}</span>{" "}
          {described.dates && (
            <span className="min-w-0 flex-1 truncate text-xs tabular-nums text-[color-mix(in_srgb,var(--qc-muted)_75%,var(--qc-text))]">{described.dates}</span>
          )}
        </span>
        <Icon name="chevronDown" size={14} className="shrink-0 text-[var(--qc-muted)]" />
      </button>
      {active && <ClearButton label="Clear date range" onClick={() => onChange({})} />}
      <DateRangePopover anchor={anchor} open={open} onClose={close} field={field} range={range} bounds={bounds} calendar={calendar} namedPeriods={namedPeriods} onChange={onChange} />
    </div>
  );
}
