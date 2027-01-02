import { useState } from "react";
import { findDataWidget } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import type { DataSource, Field, FilterClause, DataWidget, Parameter } from "../../document/types";
import { DATE_PRESETS, presetRange, presetsFor, resolveCalendar, todayIso, toIsoDate, type DatePresetId, type DateRange } from "../../query/calendar";
import { dateRangeDefaultFor, isControlType } from "../../query/interaction";
import { findNamedPeriod, resolveNamedPeriod } from "../../query/namedPeriods";
import { formatParameterValue } from "../../query/parameters";
import { slugifyUrlName, takenUrlNames, validateUrlName } from "../../query/urlNames";
import { useUiStore } from "../../ui/store";
import { changeControlDataSource, changeControlField, changeControlParameter } from "../../widgets/actions";
import { formatDimensionValue } from "../../widgets/format";
import { shortRange } from "../controls/datePicker";
import { optionLabel } from "../controls/OptionsPopover";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import type { ListOption } from "../ui/ListPopover";
import { Select } from "../ui/Select";
import { FieldPicker } from "./FieldPicker";
import { Section, TextInput, ToggleRow } from "./controls";
import { AppliesToSection } from "./AppliesToSection";
import { PagesSection } from "./PagesSection";

export function controlFields(type: DataWidget["type"], fields: Field[]): Field[] {
  switch (type) {
    case "parameter":
      return [];
    case "daterange":
      return fields.filter((f) => f.type === "date");
    case "input":
      return fields.filter((f) => f.type === "text");
    case "slider":
      return fields.filter((f) => f.type === "number");
    case "checkbox":
      return fields.filter((f) => f.type === "boolean");
    default:
      return fields.filter((f) => f.type !== "date");
  }
}

export function describeClause(clause: FilterClause | undefined, field: Field | null): string {
  if (!clause) return "All";
  if (clause.kind === "in") {
    if (clause.values.length === 0) return "All";
    const shown = clause.values.slice(0, 3).map((v) => optionLabel(v, field)).join(", ");
    return clause.values.length > 3 ? `${shown} +${clause.values.length - 3}` : shown;
  }
  if (clause.kind === "contains") return clause.text === "" ? "All" : `Contains “${clause.text}”`;
  const fmt = (v: string | number) => formatDimensionValue(typeof v === "string" ? (toIsoDate(v) ?? v) : v, field);
  if (clause.from !== undefined && clause.to !== undefined) return `${fmt(clause.from)} – ${fmt(clause.to)}`;
  if (clause.from !== undefined) return `From ${fmt(clause.from)}`;
  if (clause.to !== undefined) return `Until ${fmt(clause.to)}`;
  return "All";
}

type DefaultRangeOption = DatePresetId | "fixed" | `named:${string}`;

export function ControlTab({ widget }: { widget: DataWidget }) {
  const sources = useDocumentStore((s) => s.report.dataSources);
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const namedPeriods = useDocumentStore((s) => s.report.namedPeriods);
  const calendar = resolveCalendar({ calendar: savedCalendar });
  const ds: DataSource | undefined = sources.find((d) => d.id === widget.dataSourceId);
  const fields = controlFields(widget.type, ds?.fields ?? []);
  const current = useUiStore((s) => s.filters[widget.id]?.clause);
  const dimension = widget.query.dimensions[0];
  const field = ds?.fields.find((f) => f.id === dimension?.fieldId) ?? null;
  const type = widget.type;
  if (!isControlType(type)) return null;
  if (type === "parameter") {
    return <ParameterControlTab widget={widget} sources={sources} ds={ds} />;
  }

  const changeSource = (id: string) => changeControlDataSource(widget.id, id);

  const changeField = (id: string) => changeControlField(widget.id, id);

  const periods = namedPeriods ?? [];
  const defaultRange = widget.defaultDateRange;
  const relative = defaultRange?.kind === "relative" ? defaultRange : undefined;
  const named = defaultRange?.kind === "named" ? defaultRange : undefined;
  const namedPeriod = named ? findNamedPeriod(periods, named.periodId) : undefined;
  const today = todayIso(undefined, calendar.timeZone);
  const currentRange: DateRange = current?.kind === "range"
    ? { ...(toIsoDate(current.from) && { from: toIsoDate(current.from)! }), ...(toIsoDate(current.to) && { to: toIsoDate(current.to)! }) }
    : {};
  const same = (() => {
    if (named) {
      const resolved = resolveNamedPeriod(periods, named.periodId);
      return !!resolved && currentRange.from === resolved.from && currentRange.to === resolved.to;
    }
    if (relative) {
      const resolved = presetRange(relative.preset, today, calendar);
      return currentRange.from === resolved.from && currentRange.to === resolved.to;
    }
    return JSON.stringify(current ?? null) === JSON.stringify(widget.defaultFilter ?? null);
  })();
  const useCurrent = () => {
    const saved = widget.type === "daterange" ? dateRangeDefaultFor(currentRange, today, calendar, periods) : null;
    updateWidget(widget.id, (w) => {
      if (saved) {
        w.defaultDateRange = saved;
        delete w.defaultFilter;
      } else {
        delete w.defaultDateRange;
        if (current) w.defaultFilter = structuredClone(current);
        else delete w.defaultFilter;
      }
    });
  };
  const availablePresets = presetsFor(calendar);
  const missingPreset = relative && !availablePresets.some((p) => p.id === relative.preset)
    ? DATE_PRESETS.find((p) => p.id === relative.preset)
    : undefined;
  const hasPeriods = periods.length > 0;
  const presetGroup = hasPeriods ? "Presets" : undefined;
  const defaultRangeOptions: ListOption<DefaultRangeOption>[] = [
    ...periods.map((p): ListOption<DefaultRangeOption> => ({
      value: `named:${p.id}`,
      label: p.name,
      hint: shortRange(p.from, p.to, ""),
      group: "Report periods",
    })),
    ...availablePresets.map(({ id, label }): ListOption<DefaultRangeOption> => ({
      value: id,
      label: id === "all" ? "All time" : label,
      ...(presetGroup && { group: presetGroup }),
    })),
    ...(missingPreset
      ? [{ value: missingPreset.id as DefaultRangeOption, label: missingPreset.label, ...(presetGroup && { group: presetGroup }) }]
      : []),
    ...(widget.defaultFilter && !defaultRange
      ? [{ value: "fixed" as const, label: "Fixed dates", ...(presetGroup && { group: presetGroup }) }]
      : []),
  ];
  const defaultSelectValue: DefaultRangeOption = named && namedPeriod
    ? `named:${named.periodId}`
    : relative
      ? relative.preset
      : widget.defaultFilter
        ? "fixed"
        : "all";
  const setDefaultRange = (next: DefaultRangeOption) => updateWidget(widget.id, (w) => {
    if (next === "all" || next === "fixed") {
      delete w.defaultDateRange;
      if (next === "all") delete w.defaultFilter;
    } else if (next.startsWith("named:")) {
      w.defaultDateRange = { kind: "named", periodId: next.slice("named:".length) };
      delete w.defaultFilter;
    } else {
      w.defaultDateRange = { kind: "relative", preset: next as Exclude<DatePresetId, "all"> };
      delete w.defaultFilter;
    }
  });

  return (
    <div>
      <Section title="Data source">
        <Select
          value={widget.dataSourceId}
          onChange={changeSource}
          ariaLabel="Data source"
          options={sources.map((d) => ({ value: d.id, label: d.name, icon: <Icon name="table" size={14} className="text-zinc-500" /> }))}
        />
      </Section>

      <Section title={widget.type === "daterange" ? "Date field" : "Control field"}>
        <FieldPicker
          fields={fields}
          dataSourceId={ds?.id}
          accepts={(f) => controlFields(widget.type, [f]).length > 0}
          value={field?.id ?? null}
          ariaLabel="Control field"
          onChange={changeField}
        />
        {fields.length === 0 && (
          <p className="text-xs leading-snug text-zinc-500">
            {widget.type === "daterange"
              ? "This data source has no date fields. Set a field's type to Date in the data editor."
              : widget.type === "checkbox"
                ? "This data source has no true/false fields. Set a field's type to Boolean in the data editor."
                : widget.type === "slider"
                  ? "This data source has no number fields."
                  : widget.type === "input"
                    ? "This data source has no text fields."
                    : "This data source has no usable fields."}
          </p>
        )}
      </Section>

      <AppliesToSection widget={widget} ds={ds} />

      <Section title="Default value">
        {widget.type === "daterange" && (
          <Select<DefaultRangeOption>
            ariaLabel="Default date range"
            value={defaultSelectValue}
            options={defaultRangeOptions}
            onChange={setDefaultRange}
            className="w-full"
          />
        )}
        <p className="text-xs leading-snug text-zinc-500">
          {namedPeriod ? (
            <>
              Starts at <span className="font-medium text-zinc-800">{namedPeriod.name}</span> ({shortRange(namedPeriod.from, namedPeriod.to, "")}) when the report opens.
            </>
          ) : relative ? (
            <>
              Starts at <span className="font-medium text-zinc-800">{DATE_PRESETS.find((p) => p.id === relative.preset)?.label}</span>, counted from
              today, when the report opens.
            </>
          ) : widget.defaultFilter ? (
            <>
              Starts at <span className="font-medium text-zinc-800">{describeClause(widget.defaultFilter, field)}</span> when the report opens.
            </>
          ) : (
            <>Starts at <span className="font-medium text-zinc-800">{widget.type === "daterange" ? "All time" : "All"}</span> when the report opens.</>
          )}
        </p>
        <div className="flex flex-wrap gap-1.5">
          <Button disabled={!current || same} onClick={useCurrent} className="min-w-0">
            Use current value as default
          </Button>
          {(widget.defaultFilter || defaultRange) && (
            <Button variant="ghost" onClick={() => updateWidget(widget.id, (w) => { delete w.defaultFilter; delete w.defaultDateRange; })}>
              Clear default
            </Button>
          )}
        </div>
      </Section>

      {(widget.type === "dropdown" || widget.type === "multiselect" || widget.type === "fixedlist") && (
        <Section title="Options">
          <ToggleRow
            label="Cascading options"
            checked={widget.cascadeOptions !== false}
            onChange={(on) => updateWidget(widget.id, (w) => void (on ? delete w.cascadeOptions : (w.cascadeOptions = false)))}
          />
        </Section>
      )}

      <UrlNameSection widget={widget} field={field} />

      <PagesSection widget={widget} />
    </div>
  );
}

function describeParameter(param: Parameter): string {
  const typeLabel = param.type === "number" ? "Number" : param.type === "text" ? "Text" : "Boolean";
  const def = formatParameterValue(param.defaultValue, param.type);
  if (param.allowed?.kind === "range") {
    const step = param.allowed.step !== undefined ? `, step ${param.allowed.step}` : "";
    return `${typeLabel} · ${param.allowed.min} to ${param.allowed.max}${step} · default ${def}`;
  }
  if (param.allowed?.kind === "list") {
    const n = param.allowed.values.length;
    return `${typeLabel} · ${n} ${n === 1 ? "option" : "options"} · default ${def}`;
  }
  return `${typeLabel} · default ${def}`;
}

function ParameterControlTab({
  widget,
  sources,
  ds,
}: {
  widget: DataWidget;
  sources: DataSource[];
  ds: DataSource | undefined;
}) {
  const openDataSource = useUiStore((s) => s.openDataSource);
  const parameters = ds?.parameters ?? [];
  const selected = parameters.find((p) => p.id === widget.parameterId) ?? null;

  return (
    <div>
      <Section title="Data source">
        <Select
          value={widget.dataSourceId}
          onChange={(id) => changeControlDataSource(widget.id, id)}
          ariaLabel="Data source"
          options={sources.map((d) => ({ value: d.id, label: d.name, icon: <Icon name="table" size={14} className="text-zinc-500" /> }))}
        />
        <p className="text-xs leading-snug text-zinc-500">Adjusts a parameter on this data source without filtering rows.</p>
      </Section>

      <Section title="Parameter">
        <Select
          value={selected?.id ?? null}
          onChange={(id) => changeControlParameter(widget.id, id)}
          ariaLabel="Parameter"
          placeholder="Choose a parameter"
          searchable={parameters.length > 8}
          options={parameters.map((p) => ({
            value: p.id,
            label: p.name,
            icon: <Icon name={p.type} size={14} className="text-indigo-500" />,
          }))}
        />
        {selected ? (
          <p className="text-xs leading-snug text-zinc-500">{describeParameter(selected)}</p>
        ) : parameters.length === 0 ? (
          <p className="text-xs leading-snug text-zinc-500">This data source has no parameters yet.</p>
        ) : null}
        <div>
          <Button
            className="whitespace-nowrap"
            disabled={!ds}
            onClick={() => ds && openDataSource(ds.id, "parameters")}
          >
            <Icon name="sliders" size={14} className="text-zinc-500" />
            Manage parameters
          </Button>
        </div>
      </Section>

      <PagesSection widget={widget} />
    </div>
  );
}

function UrlNameSection({ widget, field }: { widget: DataWidget; field: Field | null }) {
  const pages = useDocumentStore((s) => s.report.pages);
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const saved = widget.urlName ?? "";
  const [draft, setDraft] = useState(saved);
  const [renamedFrom, setRenamedFrom] = useState<string | null>(null);
  const [prevSaved, setPrevSaved] = useState(saved);
  if (prevSaved !== saved) {
    setPrevSaved(saved);
    setDraft(saved);
    if (renamedFrom === saved) setRenamedFrom(null);
  }

  const taken = takenUrlNames({ pages }, widget.id);
  const validation = validateUrlName(draft, taken);
  const error = validation.ok ? null : validation.error;

  const warningFor = error
    ? null
    : draft !== saved
      ? (renamedFrom && draft === renamedFrom ? null : (renamedFrom ?? (saved || null)))
      : renamedFrom;

  const commit = (): boolean => {
    const report = useDocumentStore.getState().report;
    const live = findDataWidget(report, widget.id);
    if (!live) return false;
    const liveSaved = live.urlName ?? "";
    if (draft === liveSaved) return true;
    const check = validateUrlName(draft, takenUrlNames(report, widget.id));
    if (!check.ok) return false;
    const next = check.value;
    updateWidget(widget.id, (w) => {
      if (next === undefined) delete w.urlName;
      else w.urlName = next;
    });
    setRenamedFrom((prev) => {
      if (prev && (next ?? "") === prev) return null;
      if (liveSaved) return prev ?? liveSaved;
      return prev;
    });
    return true;
  };

  return (
    <Section title="URL name">
      <TextInput
        id={`url-name-${widget.id}`}
        aria-label="URL name"
        aria-invalid={error ? true : undefined}
        placeholder={field ? slugifyUrlName(field.name) : "e.g. region"}
        value={draft}
        className={error ? "!border-red-400 focus:!border-red-500 focus:!ring-red-100" : ""}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          commit();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (commit()) e.currentTarget.blur();
          } else if (e.key === "Escape") {
            e.stopPropagation();
            setDraft(saved);
          }
        }}
      />
      {error ? (
        <p role="alert" className="text-xs leading-snug text-red-700">
          {error}
        </p>
      ) : warningFor ? (
        <p role="note" className="text-xs leading-snug text-amber-700">
          Links using <code className="rounded bg-amber-50 px-1 py-0.5 font-mono text-[11px] text-amber-800">?{warningFor}=</code> will stop presetting this control.
        </p>
      ) : (
        <p className="text-xs leading-snug text-zinc-500">
          {saved ? (
            <>
              Preset in a report link with <code className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-[11px] text-zinc-700">?{saved}=</code>.
            </>
          ) : (
            "Set a name to preset this control from a report link."
          )}
        </p>
      )}
    </Section>
  );
}
