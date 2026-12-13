import { useEffect, useState } from "react";
import {
  DATE_PRESETS,
  matchPreset,
  presetRange,
  presetsFor,
  resolveCalendar,
  sameRange,
  todayIso,
  type DateBounds,
  type DatePresetId,
  type DateRange,
} from "../../query/calendar";
import { matchNamedPeriod } from "../../query/namedPeriods";
import type { CalendarSettings, Field, NamedPeriod, WeekStart } from "../../document/types";
import { Icon } from "../ui/Icon";
import { Popover } from "../ui/Popover";
import { addMonths, longDate, monthGrid, monthLabel, monthOf, orderedRange, shortRange } from "./datePicker";

type Props = {
  anchor: HTMLElement | null;
  open: boolean;
  onClose: () => void;
  field: Field | null;
  range: DateRange;
  bounds: DateBounds | null;
  calendar?: Partial<CalendarSettings>;
  namedPeriods?: readonly NamedPeriod[];
  /** An empty range means "All time" (the filter is removed). */
  onChange: (range: DateRange) => void;
};

const ALL_GROUPS: { title: string; ids: DatePresetId[] }[] = [
  { title: "Days", ids: ["yesterday", "last7", "last28", "last30", "last90"] },
  { title: "Calendar", ids: ["thisMonth", "lastMonth", "thisQuarter", "lastQuarter", "thisYear", "lastYear"] },
  { title: "Fiscal", ids: ["thisFiscalQuarter", "lastFiscalQuarter", "thisFiscalYear", "lastFiscalYear"] },
];
const LABEL = Object.fromEntries(DATE_PRESETS.map((p) => [p.id, p.label])) as Record<DatePresetId, string>;

export const WEEKDAYS: Record<WeekStart, { short: string; full: string }[]> = {
  monday: [
    { short: "M", full: "Monday" },
    { short: "T", full: "Tuesday" },
    { short: "W", full: "Wednesday" },
    { short: "T", full: "Thursday" },
    { short: "F", full: "Friday" },
    { short: "S", full: "Saturday" },
    { short: "S", full: "Sunday" },
  ],
  sunday: [
    { short: "S", full: "Sunday" },
    { short: "M", full: "Monday" },
    { short: "T", full: "Tuesday" },
    { short: "W", full: "Wednesday" },
    { short: "T", full: "Thursday" },
    { short: "F", full: "Friday" },
    { short: "S", full: "Saturday" },
  ],
  saturday: [
    { short: "S", full: "Saturday" },
    { short: "S", full: "Sunday" },
    { short: "M", full: "Monday" },
    { short: "T", full: "Tuesday" },
    { short: "W", full: "Wednesday" },
    { short: "T", full: "Thursday" },
    { short: "F", full: "Friday" },
  ],
};

const PRESETS_WIDTH = 244;
const DAY_WIDTH = 32;
const MONTH_WIDTH = DAY_WIDTH * 7;
const MONTH_GAP = 16;
const CALENDAR_PAD_X = 16;
const POPOVER_BORDER = 2;
const WIDE_WIDTH = PRESETS_WIDTH + MONTH_WIDTH * 2 + MONTH_GAP + CALENDAR_PAD_X * 2 + POPOVER_BORDER;
const NARROW_WIDTH = 320;
const WIDE_BREAKPOINT = WIDE_WIDTH + 40;
const WIDE_QUERY = `(min-width: ${WIDE_BREAKPOINT}px)`;

/** Two months side by side need 742 px; below 782 px the calendar shows one month under the presets. */
function useWide() {
  const [wide, setWide] = useState(() => typeof window !== "undefined" && window.matchMedia(WIDE_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(WIDE_QUERY);
    const on = () => setWide(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return wide;
}

export function describeRange(
  range: DateRange,
  today: string,
  calendar?: Partial<CalendarSettings>,
  namedPeriods?: readonly NamedPeriod[],
): { label: string; dates: string | null } {
  if (!range.from && !range.to) return { label: "All time", dates: null };
  const refYear = today.slice(0, 4);
  if (range.from && range.to) {
    const dates = shortRange(range.from, range.to, refYear);
    const named = matchNamedPeriod(range, namedPeriods);
    if (named) return { label: named.name, dates };
    const preset = matchPreset(range, today, calendar);
    return preset && preset !== "all" ? { label: LABEL[preset], dates } : { label: dates, dates: null };
  }
  return range.from ? { label: `From ${shortRange(range.from, range.from, refYear)}`, dates: null } : { label: `Until ${shortRange(range.to!, range.to!, refYear)}`, dates: null };
}

export function DateRangePopover(props: Props) {
  const wide = useWide();
  return (
    <Popover label={`${props.field?.name ?? "Date"} range`} anchor={props.anchor} open={props.open} onClose={props.onClose} width={wide ? WIDE_WIDTH : NARROW_WIDTH} maxHeight={wide ? 460 : 640}>
      {props.open && <Body {...props} wide={wide} />}
    </Popover>
  );
}

function Body({ onClose, range, bounds, calendar, namedPeriods, onChange, wide }: Props & { wide: boolean }) {
  const cal = resolveCalendar({ calendar });
  const today = todayIso(undefined, cal.timeZone);
  const matchedPeriod = matchNamedPeriod(range, namedPeriods);
  const applied = matchedPeriod ? null : matchPreset(range, today, cal);
  const refYear = today.slice(0, 4);
  const [draft, setDraft] = useState<DateRange>(range);
  const [start, setStart] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [view, setView] = useState(() => monthOf(range.to ?? range.from ?? today));
  const months = wide ? [addMonths(view, -1), view] : [view];

  const allowedPresets = new Set(presetsFor(cal).map((p) => p.id));
  const groups = ALL_GROUPS.map((g) => ({ ...g, ids: g.ids.filter((id) => allowedPresets.has(id)) })).filter((g) => g.ids.length > 0);
  const weekdays = WEEKDAYS[cal.weekStart];

  const shown: DateRange = start ? orderedRange(start, hover ?? start) : draft;
  const canApply = !start && !!draft.from && !!draft.to && !sameRange(draft, range);

  const pickPreset = (id: DatePresetId) => {
    onChange(id === "all" ? {} : presetRange(id, today, cal));
    onClose();
  };
  const pickDay = (date: string) => {
    if (!start) {
      setStart(date);
      setDraft({ from: date, to: date });
    } else {
      setDraft(orderedRange(start, date));
      setStart(null);
    }
  };
  const apply = () => {
    if (!canApply) return;
    onChange(draft);
    onClose();
  };

  const summary = start
    ? "Pick an end date"
    : draft.from && draft.to
      ? shortRange(draft.from, draft.to, refYear)
      : "All time";

  const renderPresetButton = (id: DatePresetId) => {
    const r = id !== "all" ? presetRange(id, today, cal) : null;
    const selected = applied === id;
    return (
      <button
        key={id}
        type="button"
        role="option"
        aria-selected={selected}
        onClick={() => pickPreset(id)}
        onMouseEnter={() => r && !start && setView(monthOf(r.to!))}
        className={`flex h-7 w-full items-center gap-3 whitespace-nowrap rounded-md px-2 text-left ${
          selected ? "bg-indigo-50 font-medium text-indigo-800" : "text-zinc-700 hover:bg-zinc-100"
        }`}
      >
        <span className="shrink-0">{LABEL[id]}</span>
        {r && (
          <span className={`min-w-0 flex-1 truncate text-right text-xs tabular-nums ${selected ? "text-indigo-600" : "text-zinc-500"}`}>
            {shortRange(r.from!, r.to!, refYear)}
          </span>
        )}
      </button>
    );
  };

  const presets = (
    <div role="listbox" aria-label="Presets" className={wide ? "w-[244px] shrink-0 overflow-y-auto border-r border-zinc-100 p-1" : "p-1"}>
      {namedPeriods && namedPeriods.length > 0 && (
        <div>
          <div className="px-2 pb-1 pt-1 text-[11px] font-medium uppercase tracking-wide text-zinc-500">
            Report periods
          </div>
          {namedPeriods.map((period) => {
            const selected = matchedPeriod?.id === period.id;
            const dates = shortRange(period.from, period.to, refYear);
            return (
              <button
                key={period.id}
                type="button"
                role="option"
                aria-selected={selected}
                title={`${period.name} (${shortRange(period.from, period.to, "")})`}
                onClick={() => {
                  onChange({ from: period.from, to: period.to });
                  onClose();
                }}
                onMouseEnter={() => !start && setView(monthOf(period.to))}
                className={`flex h-7 w-full items-center gap-2 whitespace-nowrap rounded-md px-2 text-left ${
                  selected ? "bg-indigo-50 font-medium text-indigo-800" : "text-zinc-700 hover:bg-zinc-100"
                }`}
              >
                <span className="min-w-0 flex-1 truncate">{period.name}</span>
                <span className={`shrink-0 text-right text-xs tabular-nums ${selected ? "text-indigo-600" : "text-zinc-500"}`}>
                  {dates}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {groups.map((g, idx) => (
        <div key={g.title}>
          <div className={`px-2 pb-1 text-[11px] font-medium uppercase tracking-wide text-zinc-500 ${idx === 0 && !namedPeriods?.length ? "pt-1" : "pt-2"}`}>
            {g.title}
          </div>
          {g.ids.map(renderPresetButton)}
        </div>
      ))}
      <div className="mt-1 border-t border-zinc-100 pt-1">{renderPresetButton("all")}</div>
    </div>
  );

  const calendarGrid = (
    <div
      className={`flex gap-4 ${wide ? "min-w-0 flex-1 justify-center px-4 py-3" : "justify-center border-t border-zinc-100 px-3 py-3"}`}
      onMouseLeave={() => setHover(null)}
    >
      {months.map((m, k) => (
        <div key={m} className="shrink-0">
          <div className="mb-1.5 flex h-6 items-center justify-between">
            {k === 0 ? (
              <MonthNav label="Previous month" flip onClick={() => setView(addMonths(view, -1))} />
            ) : (
              <span className="size-6" />
            )}
            <span className="whitespace-nowrap text-[13px] font-semibold text-zinc-700">{monthLabel(m)}</span>
            {k === months.length - 1 ? <MonthNav label="Next month" onClick={() => setView(addMonths(view, 1))} /> : <span className="size-6" />}
          </div>
          <div role="grid" aria-label={monthLabel(m)} className="grid grid-cols-[repeat(7,32px)] text-center text-xs tabular-nums">
            <div role="row" className="contents">
              {weekdays.map((d) => (
                <span key={d.full} role="columnheader" aria-label={d.full} className="flex h-6 items-center justify-center text-[11px] text-zinc-500">
                  {d.short}
                </span>
              ))}
            </div>
            {weeks(monthGrid(m, cal.weekStart)).map((week) => (
              <div key={week[0]!.date} role="row" className="contents">
                {week.map(({ date, inMonth }) => {
                  if (!inMonth) return <span key={date} role="gridcell" className="h-8" />;
                  const outside = !!bounds && (date < bounds.min || date > bounds.max);
                  const inRange = !!shown.from && !!shown.to && date >= shown.from && date <= shown.to;
                  const isStart = date === shown.from;
                  const isEnd = date === shown.to;
                  const edge = isStart || isEnd;
                  return (
                    <span key={date} role="gridcell" className="flex">
                      <button
                        type="button"
                        aria-label={longDate(date)}
                        aria-pressed={inRange}
                        onClick={() => pickDay(date)}
                        onMouseEnter={() => start && setHover(date)}
                        className={`flex h-8 flex-1 items-center justify-center transition-colors ${
                          edge
                            ? `bg-indigo-600 font-medium text-white ${isStart && isEnd ? "rounded-md" : isStart ? "rounded-l-md" : "rounded-r-md"}`
                            : inRange
                              ? "bg-indigo-50 text-indigo-800"
                              : `rounded-md hover:bg-zinc-100 ${outside ? "text-zinc-300" : "text-zinc-700"}`
                        }`}
                      >
                        {Number(date.slice(8))}
                      </button>
                    </span>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={wide ? "flex min-h-0 flex-1" : "min-h-0 flex-1 overflow-y-auto"}>
        {presets}
        {calendarGrid}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t border-zinc-100 px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium tabular-nums text-zinc-800" aria-live="polite">
            {summary}
          </div>
          {bounds && (
            <div className="truncate text-[11px] text-zinc-500" title="The dates your data covers. Days outside it are grey on the calendar.">
              Data from {shortRange(bounds.min, bounds.max, refYear)}
            </div>
          )}
        </div>
        <button type="button" onClick={onClose} className="h-7 rounded-md px-3 text-[13px] text-zinc-600 hover:bg-zinc-100">
          Cancel
        </button>
        <button
          type="button"
          onClick={apply}
          disabled={!canApply}
          className="h-7 rounded-md bg-primary px-3 text-[13px] font-medium text-white hover:bg-primary-hover active:bg-primary-pressed disabled:bg-primary-disabled"
        >
          Apply
        </button>
      </div>
    </div>
  );
}

function weeks<T>(days: T[]): T[][] {
  return Array.from({ length: Math.ceil(days.length / 7) }, (_, i) => days.slice(i * 7, i * 7 + 7));
}

function MonthNav({ label, flip, onClick }: { label: string; flip?: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className="flex size-6 items-center justify-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800">
      <Icon name="chevron" size={14} className={flip ? "rotate-180" : undefined} />
    </button>
  );
}

