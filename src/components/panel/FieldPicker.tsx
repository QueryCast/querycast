import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useDocumentStore } from "../../document/store";
import type { Field } from "../../document/types";
import { isAggregatedField } from "../../query/formula";
import { FieldTypeIcon } from "../FieldTypeIcon";
import { semanticOf } from "../../document/fieldSemantics";
import { CalculatedFieldDialog } from "../datasource/CalculatedFieldDialog";
import { Icon } from "../ui/Icon";
import { ListPopover, type ListOption } from "../ui/ListPopover";
import { Select } from "../ui/Select";
import { returnFocus } from "../ui/Popover";

export const RECORD_COUNT_VALUE = "*";
/** Action row at the end of a field list; field ids are slugs, so this cannot collide with one. */
const NEW_CALCULATED_FIELD = "+new-calculated-field";

type NewFieldProps = {
  dataSourceId?: string;
  accepts?: (field: Field) => boolean;
};

function useNewCalculatedField(
  { dataSourceId, accepts }: NewFieldProps,
  fields: Field[],
  metricsFirst: boolean | undefined,
  pick: (fieldId: string) => void,
) {
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState<string | null>(null);

  // Picking updates the document store, which re-renders synchronously, possibly before `setPending(null)` is applied:
  // the ref makes sure each created field is picked exactly once. (Field ids are unique within a source.)
  const picked = useRef<string | null>(null);
  useEffect(() => {
    if (pending === null || picked.current === pending || !fields.some((f) => f.id === pending)) return;
    picked.current = pending;
    setPending(null);
    pick(pending);
  }, [pending, fields, pick]);

  const onCreated = (field: Field) => {
    const all = useDocumentStore.getState().report.dataSources.find((d) => d.id === dataSourceId)?.fields ?? [];
    // An aggregated field cannot group, filter or drill, so only a metric slot takes it.
    const fits = (metricsFirst || !isAggregatedField(field, all)) && (accepts?.(field) ?? true);
    if (fits) setPending(field.id);
  };

  const dialog =
    creating && dataSourceId
      ? createPortal(<CalculatedFieldDialog sourceId={dataSourceId} onClose={() => setCreating(false)} onCreated={onCreated} />, document.body)
      : null;
  return { enabled: dataSourceId !== undefined, start: () => setCreating(true), dialog };
}

function fieldOptions(allFields: Field[], opts: { recordCount?: boolean; metricsFirst?: boolean; newField?: boolean }): ListOption<string>[] {
  const fields = opts.metricsFirst ? allFields : allFields.filter((f) => !isAggregatedField(f, allFields));
  const toOption = (f: Field, group: string): ListOption<string> => ({
    value: f.id,
    label: f.name,
    group,
    icon: <FieldTypeIcon type={f.type} role={f.role} semantic={semanticOf(f)} />,
    ...(f.description && { title: f.description }),
  });
  const dims = fields.filter((f) => f.role === "dimension").map((f) => toOption(f, "Dimensions"));
  const metrics = fields.filter((f) => f.role === "metric").map((f) => toOption(f, "Metrics"));
  const out: ListOption<string>[] = [];
  if (opts.recordCount) {
    out.push({
      value: RECORD_COUNT_VALUE,
      label: "Record count",
      icon: (
        <span className="inline-flex size-5 items-center justify-center rounded bg-emerald-50 text-emerald-600">
          <Icon name="number" size={14} />
        </span>
      ),
    });
  }
  out.push(...(opts.metricsFirst ? [...metrics, ...dims] : [...dims, ...metrics]));
  if (opts.newField) {
    out.push({
      value: NEW_CALCULATED_FIELD,
      label: "New calculated field",
      icon: <Icon name="plus" size={14} className="text-indigo-600" />,
    });
  }
  return out;
}

type Props = NewFieldProps & {
  fields: Field[];
  /** Field id, "*" for record count, or null when empty. */
  value: string | null;
  onChange: (fieldId: string) => void;
  recordCount?: boolean;
  metricsFirst?: boolean;
  ariaLabel: string;
  className?: string;
  invalid?: boolean;
};

export function FieldPicker({ fields, value, onChange, recordCount, metricsFirst, ariaLabel, className, invalid, dataSourceId, accepts }: Props) {
  const create = useNewCalculatedField({ dataSourceId, accepts }, fields, metricsFirst, onChange);
  const options = fieldOptions(fields, { recordCount, metricsFirst, newField: create.enabled });
  return (
    <>
      <Select
        value={value}
        onChange={(id) => (id === NEW_CALCULATED_FIELD ? create.start() : onChange(id))}
        options={options}
        searchable
        searchPlaceholder="Search fields…"
        ariaLabel={ariaLabel}
        placeholder="Choose a field"
        width={240}
        invalid={invalid}
        className={className}
      />
      {create.dialog}
    </>
  );
}

export function AddSlotButton({
  label,
  fields,
  onPick,
  recordCount,
  metricsFirst,
  dataSourceId,
  accepts,
}: NewFieldProps & {
  label: string;
  fields: Field[];
  onPick: (fieldId: string) => void;
  recordCount?: boolean;
  metricsFirst?: boolean;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const create = useNewCalculatedField({ dataSourceId, accepts }, fields, metricsFirst, onPick);
  const options = fieldOptions(fields, { recordCount, metricsFirst, newField: create.enabled });
  const close = () => {
    setOpen(false);
    returnFocus(anchor);
  };
  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex h-7 w-full items-center gap-1.5 rounded-md border border-dashed px-2 text-[13px] transition-colors ${
          open ? "border-indigo-400 bg-indigo-50/50 text-indigo-700" : "border-zinc-300 text-zinc-500 hover:border-zinc-400 hover:bg-zinc-50 hover:text-zinc-700"
        }`}
      >
        <Icon name="plus" size={14} />
        {label}
      </button>
      <ListPopover
        anchor={anchor}
        open={open}
        onClose={close}
        options={options}
        onSelect={(id) => (id === NEW_CALCULATED_FIELD ? create.start() : onPick(id))}
        searchable
        searchPlaceholder="Search fields…"
        width={240}
      />
      {create.dialog}
    </>
  );
}
