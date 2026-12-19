import { useId, useState } from "react";
import { newId } from "../../document/ids";
import { useDocumentStore } from "../../document/store";
import type { NamedPeriod, WeekStart } from "../../document/types";
import { bucketStart, isIsoDate, resolveCalendar, todayIso } from "../../query/calendar";
import { MAX_NAMED_PERIODS, validateNamedPeriodInput } from "../../query/namedPeriods";
import { WEEKDAYS } from "../controls/DateRangePopover";
import { addMonths, longDate, monthGrid, monthLabel, monthOf, shortRange } from "../controls/datePicker";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Popover } from "../ui/Popover";
import { MiniButton, Section, Segmented, TextInput } from "./controls";

type PeriodDraft = { name: string; from: string; to: string };

export function NamedPeriodsSection() {
  const periods = useDocumentStore((s) => s.report.namedPeriods) ?? EMPTY_PERIODS;
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const calendar = resolveCalendar({ calendar: savedCalendar });
  const addNamedPeriod = useDocumentStore((s) => s.addNamedPeriod);
  const updateNamedPeriod = useDocumentStore((s) => s.updateNamedPeriod);
  const removeNamedPeriod = useDocumentStore((s) => s.removeNamedPeriod);

  const [editing, setEditing] = useState<{ id: string | null; draft: PeriodDraft } | null>(null);

  if (editing?.id && !periods.some((p) => p.id === editing.id)) {
    setEditing(null);
  }

  const startAdd = () => {
    const today = todayIso(undefined, calendar.timeZone);
    setEditing({
      id: null,
      draft: { name: "", from: bucketStart(today, "month"), to: today },
    });
  };

  const startEdit = (period: NamedPeriod) => {
    setEditing({
      id: period.id,
      draft: { name: period.name, from: period.from, to: period.to },
    });
  };

  const handleSave = (value: Omit<NamedPeriod, "id">) => {
    if (!editing) return;
    if (editing.id === null) {
      addNamedPeriod({ id: newId("period"), ...value });
    } else {
      updateNamedPeriod(editing.id, { id: editing.id, ...value });
    }
    setEditing(null);
  };

  const handleDelete = (period: NamedPeriod) => {
    if (editing?.id === period.id) setEditing(null);
    removeNamedPeriod(period.id);
  };

  const atLimit = periods.length >= MAX_NAMED_PERIODS;

  return (
    <Section
      title="Named periods"
      action={
        periods.length > 0 ? (
          <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-zinc-500">
            {periods.length}
          </span>
        ) : undefined
      }
    >
      <div data-testid="named-periods-section" className="flex flex-col gap-2">
        {periods.length === 0 && !editing ? (
          <p className="text-xs leading-snug text-zinc-400">
            No named periods yet. Add fixed date ranges or single dates such as Promo season or Launch day to reuse across charts and controls.
          </p>
        ) : periods.length > 0 ? (
          <ul className="flex flex-col gap-1.5">
            {periods.map((period) => {
              const isEditingThis = editing?.id === period.id;
              const formatted = shortRange(period.from, period.to, "");
              return (
                <li
                  key={period.id}
                  data-testid={`named-period-row-${period.id}`}
                  className={`rounded-md border px-2.5 py-1.5 ${
                    isEditingThis ? "border-indigo-300 bg-indigo-50/40" : "border-zinc-200 bg-white"
                  }`}
                >
                  <div className="flex items-center gap-1">
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-800" title={period.name}>
                      {period.name}
                    </span>
                    <MiniButton label={`Edit period ${period.name}`} onClick={() => startEdit(period)}>
                      <Icon name="edit" size={13} />
                    </MiniButton>
                    <MiniButton label={`Delete period ${period.name}`} onClick={() => handleDelete(period)} danger>
                      <Icon name="trash" size={13} />
                    </MiniButton>
                  </div>
                  <div className="mt-0.5 truncate text-[11px] tabular-nums text-zinc-500" title={period.from === period.to ? period.from : `${period.from} – ${period.to}`}>
                    {formatted}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}

        {editing ? (
          <NamedPeriodForm
            key={editing.id ?? "__new__"}
            editingId={editing.id}
            initialDraft={editing.draft}
            existing={periods}
            weekStart={calendar.weekStart}
            today={todayIso(undefined, calendar.timeZone)}
            onCancel={() => setEditing(null)}
            onSave={handleSave}
          />
        ) : (
          <button
            type="button"
            disabled={atLimit}
            onClick={startAdd}
            className="flex h-7 w-full items-center gap-1.5 rounded-md border border-dashed border-zinc-300 px-2 text-[13px] text-zinc-500 transition-colors hover:border-zinc-400 hover:bg-zinc-50 hover:text-zinc-700 disabled:pointer-events-none disabled:opacity-40"
          >
            <Icon name="plus" size={14} />
            Add period
          </button>
        )}

        {atLimit && !editing && (
          <p className="text-xs leading-snug text-zinc-400">Maximum of {MAX_NAMED_PERIODS} named periods reached.</p>
        )}
      </div>
    </Section>
  );
}

const EMPTY_PERIODS: readonly NamedPeriod[] = [];

function NamedPeriodForm({
  editingId,
  initialDraft,
  existing,
  weekStart,
  today,
  onCancel,
  onSave,
}: {
  editingId: string | null;
  initialDraft: PeriodDraft;
  existing: readonly NamedPeriod[];
  weekStart: WeekStart;
  today: string;
  onCancel: () => void;
  onSave: (value: Omit<NamedPeriod, "id">) => void;
}) {
  const [draft, setDraft] = useState<PeriodDraft>(initialDraft);
  const [singleDay, setSingleDay] = useState(() => editingId !== null && initialDraft.from === initialDraft.to);
  const [nameTouched, setNameTouched] = useState(editingId !== null);
  const [submitted, setSubmitted] = useState(false);
  const nameId = useId();
  const fromId = useId();
  const toId = useId();

  const effectiveDraft = singleDay ? { ...draft, to: draft.from } : draft;
  const validation = validateNamedPeriodInput(effectiveDraft, existing, editingId);
  const showError =
    !validation.ok &&
    (submitted ||
      nameTouched ||
      effectiveDraft.name.trim().length > 0 ||
      !isIsoDate(effectiveDraft.from) ||
      !isIsoDate(effectiveDraft.to) ||
      effectiveDraft.from > effectiveDraft.to);

  const validRange = isIsoDate(effectiveDraft.from) && isIsoDate(effectiveDraft.to) && effectiveDraft.from <= effectiveDraft.to;

  return (
    <form
      data-testid="named-period-form"
      data-no-shortcuts
      className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-2.5 shadow-sm"
      onSubmit={(e) => {
        e.preventDefault();
        setSubmitted(true);
        if (!validation.ok) return;
        onSave(validation.value);
      }}
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-zinc-900">
          {editingId === null ? "New period" : "Edit period"}
        </span>
        <MiniButton label="Close period form" onClick={onCancel}>
          <Icon name="x" size={13} />
        </MiniButton>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={nameId} className="text-xs font-medium text-zinc-600">
            Name
          </label>
          <TextInput
            id={nameId}
            autoFocus
            aria-label="Period name"
            placeholder="e.g. Promo season"
            value={draft.name}
            onChange={(e) => {
              setNameTouched(true);
              setDraft((d) => ({ ...d, name: e.target.value }));
            }}
          />
        </div>

        <Segmented<"range" | "single">
          ariaLabel="Period type"
          value={singleDay ? "single" : "range"}
          onChange={(mode) => setSingleDay(mode === "single")}
          options={[
            { value: "range", label: "Date range" },
            { value: "single", label: "Single date" },
          ]}
        />

        {singleDay ? (
          <DateFieldInput
            id={fromId}
            label="Date"
            ariaLabel="Event date"
            value={draft.from}
            rangeFrom={isIsoDate(draft.from) ? draft.from : undefined}
            rangeTo={isIsoDate(draft.from) ? draft.from : undefined}
            weekStart={weekStart}
            fallbackDate={today}
            onChange={(date) => setDraft((d) => ({ ...d, from: date }))}
          />
        ) : (
          <>
            <DateFieldInput
              id={fromId}
              label="From"
              ariaLabel="From date"
              value={draft.from}
              rangeFrom={isIsoDate(draft.from) ? draft.from : undefined}
              rangeTo={isIsoDate(draft.to) ? draft.to : undefined}
              weekStart={weekStart}
              fallbackDate={today}
              onChange={(from) => setDraft((d) => ({ ...d, from }))}
            />

            <DateFieldInput
              id={toId}
              label="To"
              ariaLabel="To date"
              value={draft.to}
              rangeFrom={isIsoDate(draft.from) ? draft.from : undefined}
              rangeTo={isIsoDate(draft.to) ? draft.to : undefined}
              weekStart={weekStart}
              fallbackDate={isIsoDate(draft.from) ? draft.from : today}
              onChange={(to) => setDraft((d) => ({ ...d, to }))}
            />
          </>
        )}

        {validRange && (
          <div className="flex items-center gap-1.5 text-[11px] tabular-nums text-zinc-500">
            <Icon name="date" size={12} className="shrink-0 text-zinc-400" />
            <span>{shortRange(effectiveDraft.from, effectiveDraft.to, "")}</span>
          </div>
        )}

        {showError && !validation.ok && (
          <p role="alert" className="text-xs leading-snug text-red-700">
            {validation.error}
          </p>
        )}

        <div className="mt-1 flex items-center justify-end gap-1.5 border-t border-zinc-200/80 pt-2">
          <Button onClick={onCancel} className="whitespace-nowrap">
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!validation.ok} className="whitespace-nowrap">
            Save
          </Button>
        </div>
      </div>
    </form>
  );
}

function DateFieldInput({
  id,
  label,
  ariaLabel,
  value,
  rangeFrom,
  rangeTo,
  weekStart,
  fallbackDate,
  onChange,
}: {
  id: string;
  label: string;
  ariaLabel: string;
  value: string;
  rangeFrom?: string;
  rangeTo?: string;
  weekStart: WeekStart;
  fallbackDate: string;
  onChange: (value: string) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const invalid = value.trim().length > 0 && !isIsoDate(value.trim());

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-zinc-600">
        {label}
      </label>
      <div
        ref={setAnchor}
        className={`flex h-7 items-center rounded-md border bg-white transition-colors focus-within:ring-2 ${
          invalid
            ? "border-red-400 focus-within:border-red-500 focus-within:ring-red-100"
            : open
              ? "border-indigo-400 ring-2 ring-indigo-100"
              : "border-zinc-200 hover:border-zinc-300 focus-within:border-indigo-400 focus-within:ring-indigo-100"
        }`}
      >
        <input
          id={id}
          type="text"
          inputMode="numeric"
          spellCheck={false}
          aria-label={ariaLabel}
          aria-invalid={invalid || undefined}
          placeholder="YYYY-MM-DD"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="h-full min-w-0 flex-1 bg-transparent px-2 text-[13px] tabular-nums text-zinc-800 outline-none placeholder:text-zinc-400"
        />
        <button
          type="button"
          aria-label={`Choose ${label.toLowerCase()} date`}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="flex h-full w-7 shrink-0 items-center justify-center rounded-r-md border-l border-zinc-200 text-zinc-500 transition-colors hover:bg-zinc-50 hover:text-zinc-800"
        >
          <Icon name="date" size={14} />
        </button>
      </div>
      <Popover label={`Choose ${label.toLowerCase()} date`} anchor={anchor} open={open} onClose={close} width={256} align="end" maxHeight={340}>
        {open && (
          <SingleMonthCalendar
            selected={isIsoDate(value.trim()) ? value.trim() : undefined}
            rangeFrom={rangeFrom}
            rangeTo={rangeTo}
            fallbackDate={fallbackDate}
            weekStart={weekStart}
            onPick={(date) => {
              onChange(date);
              close();
            }}
          />
        )}
      </Popover>
    </div>
  );
}

function SingleMonthCalendar({
  selected,
  rangeFrom,
  rangeTo,
  fallbackDate,
  weekStart,
  onPick,
}: {
  selected?: string;
  rangeFrom?: string;
  rangeTo?: string;
  fallbackDate: string;
  weekStart: WeekStart;
  onPick: (date: string) => void;
}) {
  const [view, setView] = useState(() => monthOf(selected ?? fallbackDate));
  const weekdays = WEEKDAYS[weekStart];
  const hasRange = !!rangeFrom && !!rangeTo && rangeFrom <= rangeTo;

  return (
    <div className="p-3" role="grid" aria-label={monthLabel(view)}>
      <div className="mb-1.5 flex h-6 items-center justify-between">
        <button
          type="button"
          aria-label="Previous month"
          title="Previous month"
          onClick={() => setView((v) => addMonths(v, -1))}
          className="flex size-6 items-center justify-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800"
        >
          <Icon name="chevron" size={14} className="rotate-180" />
        </button>
        <span className="whitespace-nowrap text-[13px] font-semibold text-zinc-700">{monthLabel(view)}</span>
        <button
          type="button"
          aria-label="Next month"
          title="Next month"
          onClick={() => setView((v) => addMonths(v, 1))}
          className="flex size-6 items-center justify-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800"
        >
          <Icon name="chevron" size={14} />
        </button>
      </div>
      <div className="grid grid-cols-[repeat(7,32px)] justify-center text-center text-xs tabular-nums">
        {weekdays.map((d) => (
          <span
            key={d.full}
            role="columnheader"
            aria-label={d.full}
            className="flex h-6 items-center justify-center text-[11px] text-zinc-400"
          >
            {d.short}
          </span>
        ))}
        {monthGrid(view, weekStart).map(({ date, inMonth }) => {
          if (!inMonth) return <span key={date} className="h-8" />;
          const isSelected = date === selected;
          const isStart = hasRange && date === rangeFrom;
          const isEnd = hasRange && date === rangeTo;
          const inRange = hasRange && date >= rangeFrom && date <= rangeTo;
          const edge = isSelected || isStart || isEnd;
          return (
            <button
              key={date}
              type="button"
              aria-label={longDate(date)}
              aria-pressed={isSelected}
              onClick={() => onPick(date)}
              className={`flex h-8 items-center justify-center transition-colors ${
                edge
                  ? `bg-indigo-600 font-medium text-white ${
                      isStart && isEnd
                        ? "rounded-md"
                        : isStart
                          ? "rounded-l-md"
                          : isEnd
                            ? "rounded-r-md"
                            : "rounded-md"
                    }`
                  : inRange
                    ? "bg-indigo-50 text-indigo-800"
                    : "rounded-md text-zinc-700 hover:bg-zinc-100"
              }`}
            >
              {Number(date.slice(8))}
            </button>
          );
        })}
      </div>
    </div>
  );
}
