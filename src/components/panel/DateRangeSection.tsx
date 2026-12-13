import { useId } from "react";
import { useDocumentStore } from "../../document/store";
import type { DataWidget, Field, WidgetDateRange } from "../../document/types";
import { DATE_PRESETS, isIsoDate, presetsFor, resolveCalendar, type DatePresetId } from "../../query/calendar";
import { findNamedPeriod } from "../../query/namedPeriods";
import { shortRange } from "../controls/datePicker";
import type { ListOption } from "../ui/ListPopover";
import { Select } from "../ui/Select";
import { Row, Section, SubOptions, TextInput } from "./controls";

type RangeOptionValue = DatePresetId | "fixed" | `named:${string}`;

export function DateRangeSection({ widget, fields, update }: {
  widget: DataWidget;
  fields: Field[];
  update: (recipe: (widget: DataWidget) => void) => void;
}) {
  const id = useId();
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const namedPeriods = useDocumentStore((s) => s.report.namedPeriods);
  const calendar = resolveCalendar({ calendar: savedCalendar });
  const dates = fields.filter((field) => field.type === "date");
  const first = dates[0];
  if (!first) return null;

  const periods = namedPeriods ?? [];
  const range = widget.dateRange;
  const relative = range?.kind === "relative" ? range : undefined;
  const fixed = range?.kind === "fixed" ? range : undefined;
  const named = range?.kind === "named" ? range : undefined;
  const activePeriod = named ? findNamedPeriod(periods, named.periodId) : undefined;
  const presets = presetsFor(calendar);
  const savedMissing = relative && !presets.some((p) => p.id === relative.preset)
    ? DATE_PRESETS.find((p) => p.id === relative.preset)
    : undefined;
  const hasPeriods = periods.length > 0;
  const presetGroup = hasPeriods ? "Presets" : undefined;
  const rangeOptions: ListOption<RangeOptionValue>[] = [
    ...periods.map((p): ListOption<RangeOptionValue> => ({
      value: `named:${p.id}`,
      label: p.name,
      hint: shortRange(p.from, p.to, ""),
      group: "Report periods",
    })),
    ...presets.map(({ id: presetId, label }): ListOption<RangeOptionValue> => ({
      value: presetId,
      label,
      ...(presetGroup && { group: presetGroup }),
    })),
    ...(savedMissing
      ? [{ value: savedMissing.id as RangeOptionValue, label: savedMissing.label, ...(presetGroup && { group: presetGroup }) }]
      : []),
    { value: "fixed", label: "Fixed dates", ...(presetGroup && { group: presetGroup }) },
  ];
  const setRange = (next?: WidgetDateRange) => update((w) => {
    if (next) w.dateRange = next;
    else delete w.dateRange;
  });

  function changeBound(bound: "from" | "to", value: string) {
    if (!fixed || (value && !isIsoDate(value))) return;
    const next = { ...fixed };
    if (value) next[bound] = value;
    else delete next[bound];
    if (next.from && next.to && next.from > next.to) return;
    setRange(next);
  }

  const selectValue: RangeOptionValue = fixed
    ? "fixed"
    : named && activePeriod
      ? `named:${named.periodId}`
      : (relative?.preset ?? "all");

  return (
    <Section title="Widget date range">
      <Row label="Date range dimension" stacked>
        <Select
          ariaLabel="Date range dimension"
          value={dates.some((field) => field.id === widget.dateRangeDimension) ? widget.dateRangeDimension : ""}
          options={[{ value: "", label: `${first.name} (default)` }, ...dates.map((field) => ({ value: field.id, label: field.name }))]}
          onChange={(fieldId) => update((w) => {
            if (fieldId) w.dateRangeDimension = fieldId;
            else delete w.dateRangeDimension;
          })}
          className="w-full"
        />
      </Row>
      <Select<RangeOptionValue>
        ariaLabel="Widget date range"
        value={selectValue}
        options={rangeOptions}
        onChange={(value) => {
          if (value === "all") setRange();
          else if (value === "fixed") setRange(fixed ?? { kind: "fixed" });
          else if (value.startsWith("named:")) setRange({ kind: "named", periodId: value.slice("named:".length) });
          else setRange({ kind: "relative", preset: value as Exclude<DatePresetId, "all"> });
        }}
        className="w-full"
      />
      {activePeriod && (
        <p className="text-xs tabular-nums text-zinc-500">
          {shortRange(activePeriod.from, activePeriod.to, "")}
        </p>
      )}
      {fixed && (
        <SubOptions label="Fixed range dates">
          <Row label="Start date" htmlFor={`${id}-from`}>
            <TextInput id={`${id}-from`} type="date" value={fixed.from ?? ""} max={fixed.to} onChange={(e) => changeBound("from", e.target.value)} />
          </Row>
          <Row label="End date" htmlFor={`${id}-to`}>
            <TextInput id={`${id}-to`} type="date" value={fixed.to ?? ""} min={fixed.from} onChange={(e) => changeBound("to", e.target.value)} />
          </Row>
        </SubOptions>
      )}
    </Section>
  );
}
