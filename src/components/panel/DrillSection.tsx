import { useDocumentStore } from "../../document/store";
import type { DataSource, DimensionRef, Field, Granularity, DataWidget } from "../../document/types";
import { dimensionFor } from "../../widgets/defaults";
import { moveHierarchyLevel } from "../../widgets/drill";
import { unlabelled } from "../../query/liveProtocol";
import { FieldTypeIcon } from "../FieldTypeIcon";
import { semanticOf } from "../../document/fieldSemantics";
import { Icon } from "../ui/Icon";
import { Select } from "../ui/Select";
import { AddSlotButton, FieldPicker } from "./FieldPicker";
import { MiniButton, Section, Switch } from "./controls";
import { DragHandle, GRANULARITIES, granularitiesFor, useSortable, type HandleProps } from "./slots";

const DATE_HIERARCHY: Granularity[] = ["year", "quarter", "month", "day"];

type Props = { widget: DataWidget; ds: DataSource | undefined; update: (recipe: (w: DataWidget) => void) => void };

const isLevelField = (f: Field) => f.role === "dimension" || f.type === "date";

export function DrillSection({ widget, ds, update }: Props) {
  const fields = ds?.fields ?? [];
  const first = widget.query.dimensions[0];
  const firstField = fields.find((f) => f.id === first?.fieldId);
  const hierarchy = widget.drill?.hierarchy;
  const enabled = !!hierarchy;
  const levelFields = fields.filter(isLevelField);
  // Level 1 is fixed; levels 2.. reorder among themselves (sortable index k = level index - 1).
  const sortable = useSortable(Math.max(0, (hierarchy?.length ?? 0) - 1), (from, to) =>
    update((w) => w.drill && moveHierarchyLevel(w.drill.hierarchy, from + 1, to + 1)),
  );

  const toggle = (on: boolean) =>
    update((w) => {
      if (!on) delete w.drill;
      else if (w.query.dimensions[0]) w.drill = { hierarchy: [unlabelled(w.query.dimensions[0])] };
    });

  const addDateLevels = () =>
    update((w) => {
      const d0 = w.query.dimensions[0];
      if (!d0) return;
      w.query.dimensions[0] = { ...d0, granularity: "year" };
      w.drill = { hierarchy: DATE_HIERARCHY.map((g) => ({ fieldId: d0.fieldId, granularity: g })) };
    });

  return (
    <Section title="Drill down" action={<Switch checked={enabled} onChange={toggle} label="Enable drill down" />}>
      {!first ? (
        <p className="text-xs leading-snug text-zinc-500">Choose a dimension first.</p>
      ) : !enabled ? (
        <p className="text-xs leading-snug text-zinc-500">Turn on Drill in the chart header to go one level deeper when you click a value.</p>
      ) : (
        <>
          <ol className="flex flex-col gap-2">
            {hierarchy.map((level, i) => (
              <li key={i} className="flex items-start gap-2" {...(i > 0 ? sortable.item(i - 1) : {})}>
                <span className="mt-[7px] w-3.5 shrink-0 text-center text-[11px] tabular-nums text-zinc-400">{i + 1}</span>
                {i === 0 ? (
                  <div
                    className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md border border-zinc-100 bg-zinc-50 px-2 text-[13px] text-zinc-600"
                    title="Level 1 is the widget's dimension (set above)"
                  >
                    {firstField && <FieldTypeIcon type={firstField.type} role={firstField.role} semantic={semanticOf(firstField)} />}
                    <span className="min-w-0 flex-1 truncate">{firstField?.name ?? "(missing field)"}</span>
                    {level.granularity && <span className="shrink-0 text-xs text-zinc-400">{GRANULARITIES.find((g) => g.value === level.granularity)?.label}</span>}
                  </div>
                ) : (
                  <LevelRow
                    level={level}
                    ds={ds}
                    index={i}
                    handle={sortable.handle(i - 1, `Reorder drill level ${i + 1}`)}
                    fields={levelFields}
                    onChange={(next) => update((w) => void (w.drill && (w.drill.hierarchy[i] = next)))}
                    onRemove={() => update((w) => void w.drill?.hierarchy.splice(i, 1))}
                  />
                )}
              </li>
            ))}
          </ol>
          <AddSlotButton
            label="Add level"
            fields={levelFields}
            dataSourceId={ds?.id}
            accepts={isLevelField}
            onPick={(id) => {
              const f = fields.find((x) => x.id === id);
              if (f) update((w) => void w.drill?.hierarchy.push(dimensionFor(f)));
            }}
          />
          {firstField?.type === "date" && hierarchy.length < 2 && (
            <button
              type="button"
              onClick={addDateLevels}
              className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md bg-indigo-50 text-xs font-medium text-indigo-700 transition-colors hover:bg-indigo-100"
            >
              <Icon name="drill" size={13} />
              Year › Quarter › Month › Day
            </button>
          )}
          <p className="text-xs leading-snug text-zinc-500">
            {hierarchy.length < 2
              ? "Add at least one more level."
              : "Turn on Drill in the chart header to go one level deeper when you click a value."}
          </p>
        </>
      )}
    </Section>
  );
}

function LevelRow({
  level,
  ds,
  index,
  handle,
  fields,
  onChange,
  onRemove,
}: {
  level: DimensionRef;
  ds: DataSource | undefined;
  index: number;
  handle: HandleProps;
  fields: DataSource["fields"];
  onChange: (d: DimensionRef) => void;
  onRemove: () => void;
}) {
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const field = ds?.fields.find((f) => f.id === level.fieldId) ?? null;
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex items-center gap-1">
        <DragHandle {...handle} />
        <FieldPicker
          fields={fields}
          dataSourceId={ds?.id}
          accepts={isLevelField}
          value={field?.id ?? null}
          ariaLabel={`Drill level ${index + 1}`}
          className="min-w-0 flex-1"
          onChange={(id) => {
            const f = ds?.fields.find((x) => x.id === id);
            if (f) onChange(f.type === "date" ? { fieldId: f.id, granularity: level.granularity ?? "month" } : { fieldId: f.id });
          }}
        />
        <MiniButton label="Remove level" onClick={onRemove} danger>
          <Icon name="x" size={14} />
        </MiniButton>
      </div>
      {field?.type === "date" && (
        <Select
          value={level.granularity ?? "month"}
          onChange={(g) => onChange({ fieldId: level.fieldId, granularity: g })}
          ariaLabel={`Drill level ${index + 1} granularity`}
          options={granularitiesFor(savedCalendar, level.granularity)}
          className="w-full"
        />
      )}
    </div>
  );
}
