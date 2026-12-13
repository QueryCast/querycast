import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useLiveQuery } from "../../data/liveQuery";
import { useDataStatus } from "../../data/status";
import { newId } from "../../document/ids";
import { useDocumentStore, type FilterAttachmentTarget } from "../../document/store";
import { isLiveSource, type DataSource, type Field, type FilterConditionOp, type SavedFilter, type ScalarValue } from "../../document/types";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import { useSourceParameters, useSqlSource } from "../../hooks/useSqlSource";
import { resolveCalendar } from "../../query/calendar";
import { sameScalar } from "../../query/effectiveSpec";
import {
  liveQuerySchemaSignature,
  projectFieldsForQuery,
  projectParametersForQuery,
  type LiveDistinctValuesRequest,
  type LiveOptionsSearchRequest,
} from "../../query/liveProtocol";
import { buildOptionsSearchQuery, OPTION_LIMIT } from "../../query/options";
import { MAX_FILTER_CONDITIONS } from "../../query/savedFilters";
import { buildDistinctValuesQuery, type SqlSource } from "../../query/sql";
import { useQuery } from "../../query/useQuery";
import { optionLabel } from "../controls/OptionsPopover";
import { ModalShell } from "../datasource/ModalShell";
import { FieldPicker } from "../panel/FieldPicker";
import { MiniButton, Segmented, TextInput } from "../panel/controls";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Popover } from "../ui/Popover";
import { Select } from "../ui/Select";
import {
  changeConditionField,
  changeConditionOp,
  createEmptyFilterDraft,
  defaultConditionDraft,
  draftToSavedFilter,
  filterToDraft,
  firstValidationMessage,
  operatorsForType,
  rowLevelFields,
  validateFilterDraft,
  type ConditionDraft,
  type FilterDraft,
} from "./filterForm";

const nf = new Intl.NumberFormat();
const ERROR_INPUT_CLASS = "!border-red-400 focus:!border-red-500 focus:!ring-red-100";
const EMPTY_FILTERS: SavedFilter[] = [];
const EMPTY_FIELDS: readonly Field[] = [];

type Props = {
  filter?: SavedFilter;
  /** When creating from a widget, page, or report, attach the new filter there in the same undo step. */
  attachTo?: FilterAttachmentTarget;
  /** Lock the data source when creating from a widget (widget-level filters belong to the widget's source). */
  lockedDataSourceId?: string;
  onClose: () => void;
};

export function FilterEditorDialog({ filter, attachTo, lockedDataSourceId, onClose }: Props) {
  const dataSources = useDocumentStore((s) => s.report.dataSources);
  const existingFilters = useDocumentStore((s) => s.report.filters) ?? EMPTY_FILTERS;
  const addSavedFilter = useDocumentStore((s) => s.addSavedFilter);
  const updateSavedFilter = useDocumentStore((s) => s.updateSavedFilter);

  const isEdit = filter !== undefined;
  const fixedDataSource = isEdit || lockedDataSourceId !== undefined;
  const initialSourceId = filter?.dataSourceId ?? lockedDataSourceId ?? dataSources[0]?.id ?? "";
  const nextRowSeq = useRef(filter ? filter.conditions.length : 1);

  const [draft, setDraft] = useState<FilterDraft>(() => {
    const ds = dataSources.find((d) => d.id === initialSourceId);
    if (filter) return filterToDraft(filter, ds?.fields ?? []);
    return createEmptyFilterDraft(initialSourceId, ds?.fields ?? []);
  });

  const [nameTouched, setNameTouched] = useState(isEdit);
  const [touchedRows, setTouchedRows] = useState<ReadonlySet<string>>(() => new Set());
  const [submitted, setSubmitted] = useState(false);

  const nameId = useId();
  const ds = dataSources.find((d) => d.id === draft.dataSourceId);
  const allFields = ds?.fields ?? EMPTY_FIELDS;
  const rowFields = rowLevelFields(allFields);
  const fieldsById = new Map(allFields.map((f) => [f.id, f]));

  const validation = validateFilterDraft(draft, { dataSources, existingFilters, editingId: filter?.id });

  const touchRow = (key: string) =>
    setTouchedRows((prev) => (prev.has(key) ? prev : new Set([...prev, key])));

  const updateRow = (key: string, fn: (row: ConditionDraft) => ConditionDraft) => {
    setDraft((prev) => ({
      ...prev,
      conditions: prev.conditions.map((r) => (r.key === key ? fn(r) : r)),
    }));
  };

  const changeDataSource = (nextId: string) => {
    if (nextId === draft.dataSourceId) return;
    const nextDs = dataSources.find((d) => d.id === nextId);
    const nextKey = `c${nextRowSeq.current++}`;
    const usable = rowLevelFields(nextDs?.fields ?? []);
    setDraft((prev) => ({
      ...prev,
      dataSourceId: nextId,
      conditions: usable.length > 0 ? [defaultConditionDraft(nextDs?.fields ?? [], nextKey)] : [],
    }));
    setTouchedRows(new Set());
  };

  const addCondition = () => {
    if (draft.conditions.length >= MAX_FILTER_CONDITIONS || rowFields.length === 0) return;
    const key = `c${nextRowSeq.current++}`;
    setDraft((prev) => ({
      ...prev,
      conditions: [...prev.conditions, defaultConditionDraft(allFields, key)],
    }));
  };

  const removeCondition = (key: string) => {
    setDraft((prev) => ({
      ...prev,
      conditions: prev.conditions.filter((r) => r.key !== key),
    }));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setNameTouched(true);
    if (!validation.valid) return;
    const saved = draftToSavedFilter(draft, allFields, filter?.id ?? newId("flt"));
    if (isEdit) updateSavedFilter(filter.id, saved);
    else addSavedFilter(saved, attachTo);
    onClose();
  };

  const showNameError = Boolean(
    validation.nameError && (nameTouched || submitted || validation.nameErrorImmediate),
  );
  const anyRowErrorVisible = draft.conditions.some((row, i) => {
    const rv = validation.rows[i];
    return Boolean((rv?.fieldError || rv?.valueError) && (rv?.immediate || submitted || touchedRows.has(row.key)));
  });
  const footerMessage = validation.valid
    ? null
    : showNameError || anyRowErrorVisible
      ? null
      : firstValidationMessage(validation);
  const canAddCondition = draft.conditions.length < MAX_FILTER_CONDITIONS && rowFields.length > 0;

  return (
    <ModalShell onClose={onClose} label={isEdit ? "Edit filter" : "New filter"} className="max-w-2xl">
      <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-100 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Icon name="filter" size={16} className="text-indigo-600" />
            <h2 className="text-[15px] font-semibold text-zinc-900">{isEdit ? "Edit filter" : "New filter"}</h2>
          </div>
          <IconButton label="Close" onClick={onClose}>
            <Icon name="x" size={16} />
          </IconButton>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor={nameId} className="text-xs font-medium text-zinc-700">
                Name
              </label>
              <TextInput
                id={nameId}
                autoFocus
                placeholder="e.g. Exclude internal traffic"
                value={draft.name}
                aria-invalid={showNameError || undefined}
                className={showNameError ? ERROR_INPUT_CLASS : ""}
                onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                onBlur={() => setNameTouched(true)}
              />
              {showNameError && (
                <p role="alert" className="text-xs text-red-700">
                  {validation.nameError}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-zinc-700">Data source</span>
              {fixedDataSource ? (
                <div
                  aria-label="Data source"
                  className="flex h-7 items-center gap-2 rounded-md border border-zinc-200 bg-zinc-50 px-2 text-[13px] text-zinc-600"
                >
                  <Icon name="table" size={14} className="shrink-0 text-zinc-400" />
                  <span className="min-w-0 flex-1 truncate">{ds?.name ?? "Unknown source"}</span>
                </div>
              ) : (
                <Select
                  value={draft.dataSourceId}
                  onChange={changeDataSource}
                  ariaLabel="Data source"
                  className="w-full"
                  options={dataSources.map((d) => ({
                    value: d.id,
                    label: d.name,
                    icon: <Icon name="table" size={14} className="text-zinc-500" />,
                  }))}
                />
              )}
              {validation.dataSourceError && (
                <p role="alert" className="text-xs text-red-700">
                  {validation.dataSourceError}
                </p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-zinc-700">Action</span>
              <Segmented
                ariaLabel="Filter mode"
                value={draft.mode}
                onChange={(mode) => setDraft((prev) => ({ ...prev, mode }))}
                options={[
                  { value: "include", label: "Include" },
                  { value: "exclude", label: "Exclude" },
                ]}
              />
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-zinc-700">Match</span>
              <Segmented
                ariaLabel="Match conditions"
                value={draft.match}
                onChange={(match) => setDraft((prev) => ({ ...prev, match }))}
                options={[
                  { value: "all", label: "Match all" },
                  { value: "any", label: "Match any" },
                ]}
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xs font-medium text-zinc-700">
                Conditions{" "}
                <span className="font-normal text-zinc-400">
                  ({draft.conditions.length}/{MAX_FILTER_CONDITIONS})
                </span>
              </span>
              <span className="text-xs text-zinc-500">
                Rows matching {draft.match === "all" ? "every" : "any"} condition are{" "}
                {draft.mode === "include" ? "kept" : "excluded"}.
              </span>
            </div>

            {rowFields.length === 0 && (
              <Notice tone="warning" size="sm">
                This data source has no row-level fields available for filtering.
              </Notice>
            )}

            {draft.conditions.length === 0 && rowFields.length > 0 && (
              <Notice tone="info" size="sm">
                Add at least one condition to define this filter.
              </Notice>
            )}

            <div className="space-y-2">
              {draft.conditions.map((row, index) => {
                const rowVal = validation.rows[index] ?? {};
                const field = fieldsById.get(row.fieldId);
                const isValidField = field !== undefined && rowFields.some((f) => f.id === field.id);
                const rowError = rowVal.fieldError ?? rowVal.valueError;
                const showRowError = Boolean(
                  rowError && (rowVal.immediate || submitted || touchedRows.has(row.key)),
                );

                return (
                  <ConditionRow
                    key={row.key}
                    index={index}
                    row={row}
                    ds={ds}
                    field={isValidField ? field : undefined}
                    rowFields={rowFields}
                    error={showRowError ? rowError : undefined}
                    hasFieldError={Boolean(rowVal.fieldError)}
                    onChange={(next) => updateRow(row.key, () => next)}
                    onTouch={() => touchRow(row.key)}
                    onRemove={() => removeCondition(row.key)}
                  />
                );
              })}
            </div>

            {validation.conditionsError && submitted && draft.conditions.length > MAX_FILTER_CONDITIONS && (
              <p role="alert" className="text-xs text-red-700">
                {validation.conditionsError}
              </p>
            )}

            <button
              type="button"
              disabled={!canAddCondition}
              onClick={addCondition}
              className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-zinc-300 px-2 text-[13px] text-zinc-500 transition-colors hover:border-zinc-400 hover:bg-zinc-50 hover:text-zinc-700 disabled:pointer-events-none disabled:opacity-40"
            >
              <Icon name="plus" size={14} />
              Add condition
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-zinc-100 bg-zinc-50 px-5 py-3">
          <div className="min-w-0 flex-1 truncate text-xs text-zinc-500" title={footerMessage ?? undefined}>
            {footerMessage}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="secondary" size="lg" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="lg" disabled={!validation.valid}>
              Save
            </Button>
          </div>
        </div>
      </form>
    </ModalShell>
  );
}

function ConditionRow({
  index,
  row,
  ds,
  field,
  rowFields,
  error,
  hasFieldError,
  onChange,
  onTouch,
  onRemove,
}: {
  index: number;
  row: ConditionDraft;
  ds: DataSource | undefined;
  field: Field | undefined;
  rowFields: Field[];
  error: string | undefined;
  hasFieldError: boolean;
  onChange: (next: ConditionDraft) => void;
  onTouch: () => void;
  onRemove: () => void;
}) {
  const n = index + 1;
  const fieldType = field?.type ?? "text";
  const ops = operatorsForType(fieldType);
  const opOptions = ops.map((o) => ({ value: o.op, label: o.label, ...(o.hint ? { hint: o.hint } : {}) }));
  const valueInvalid = Boolean(error && !hasFieldError);

  return (
    <div
      role="group"
      aria-label={`Condition ${n}`}
      className={`rounded-lg border p-2.5 transition-colors ${
        error ? "border-red-300 bg-red-50/40" : "border-zinc-200 bg-zinc-50/60"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
        <FieldPicker
          fields={rowFields}
          value={field ? field.id : null}
          ariaLabel={`Condition ${n} field`}
          invalid={hasFieldError}
          className="w-full sm:w-[158px] sm:shrink-0"
          onChange={(fieldId) => {
            const nextField = rowFields.find((f) => f.id === fieldId);
            if (!nextField) return;
            onChange(changeConditionField(row, nextField, field));
          }}
        />

        <Select<FilterConditionOp>
          value={ops.some((o) => o.op === row.op) ? row.op : null}
          onChange={(op) => onChange(changeConditionOp(row, op, field?.type))}
          options={opOptions}
          ariaLabel={`Condition ${n} operator`}
          placeholder="Operator"
          disabled={!field}
          width={184}
          className="w-full sm:w-[144px] sm:shrink-0"
        />

        <div className="min-w-0 flex-1">
          <ConditionValueInput
            index={n}
            row={row}
            ds={ds}
            field={field}
            invalid={valueInvalid}
            onChange={onChange}
            onTouch={onTouch}
          />
        </div>

        <MiniButton label={`Remove condition ${n}`} onClick={onRemove} danger>
          <Icon name="x" size={14} />
        </MiniButton>
      </div>

      {error && (
        <p role="alert" className="mt-1.5 text-xs text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}

function ConditionValueInput({
  index,
  row,
  ds,
  field,
  invalid,
  onChange,
  onTouch,
}: {
  index: number;
  row: ConditionDraft;
  ds: DataSource | undefined;
  field: Field | undefined;
  invalid: boolean;
  onChange: (next: ConditionDraft) => void;
  onTouch: () => void;
}) {
  if (!field) {
    return <span className="block px-1 text-xs text-zinc-400">Choose a valid field</span>;
  }
  if (row.op === "isNull") {
    return <span className="block px-1 text-xs text-zinc-400">Matches blank cells</span>;
  }

  const errClass = invalid ? ERROR_INPUT_CLASS : "";

  if (field.type === "boolean") {
    return (
      <Segmented
        ariaLabel={`Condition ${index} value`}
        value={row.values[0] === false ? "false" : "true"}
        onChange={(v) => onChange({ ...row, values: [v === "true"] })}
        options={[
          { value: "true", label: "True" },
          { value: "false", label: "False" },
        ]}
      />
    );
  }

  if (field.type === "text" && row.op === "equals") {
    return (
      <FilterValuePicker
        ds={ds}
        field={field}
        selected={row.values}
        invalid={invalid}
        ariaLabel={`Condition ${index} values`}
        onChange={(values) => {
          onTouch();
          onChange({ ...row, values });
        }}
        onBlur={onTouch}
      />
    );
  }

  if (field.type === "text") {
    return (
      <TextInput
        aria-label={`Condition ${index} value`}
        aria-invalid={invalid || undefined}
        placeholder={row.op === "regex" ? "e.g. ^North|South$" : "Enter text…"}
        value={row.value}
        className={`${row.op === "regex" ? "font-mono" : ""} ${errClass}`}
        onChange={(e) => onChange({ ...row, value: e.target.value })}
        onBlur={onTouch}
      />
    );
  }

  if (field.type === "number") {
    if (row.op === "between") {
      return (
        <div className="flex items-center gap-1.5">
          <TextInput
            type="number"
            step="any"
            aria-label={`Condition ${index} from`}
            aria-invalid={invalid || undefined}
            placeholder="Min"
            value={row.value}
            className={errClass}
            onChange={(e) => onChange({ ...row, value: e.target.value })}
            onBlur={onTouch}
          />
          <span className="shrink-0 text-xs text-zinc-400">to</span>
          <TextInput
            type="number"
            step="any"
            aria-label={`Condition ${index} to`}
            aria-invalid={invalid || undefined}
            placeholder="Max"
            value={row.to}
            className={errClass}
            onChange={(e) => onChange({ ...row, to: e.target.value })}
            onBlur={onTouch}
          />
        </div>
      );
    }
    return (
      <TextInput
        type="number"
        step="any"
        aria-label={`Condition ${index} value`}
        aria-invalid={invalid || undefined}
        placeholder="Enter number…"
        value={row.value}
        className={errClass}
        onChange={(e) => onChange({ ...row, value: e.target.value })}
        onBlur={onTouch}
      />
    );
  }

  if (row.op === "between") {
    return (
      <div className="flex items-center gap-1.5">
        <TextInput
          type="date"
          aria-label={`Condition ${index} from`}
          aria-invalid={invalid || undefined}
          value={row.value}
          max={row.to || undefined}
          className={errClass}
          onChange={(e) => onChange({ ...row, value: e.target.value })}
          onBlur={onTouch}
        />
        <span className="shrink-0 text-xs text-zinc-400">to</span>
        <TextInput
          type="date"
          aria-label={`Condition ${index} to`}
          aria-invalid={invalid || undefined}
          value={row.to}
          min={row.value || undefined}
          className={errClass}
          onChange={(e) => onChange({ ...row, to: e.target.value })}
          onBlur={onTouch}
        />
      </div>
    );
  }

  return (
    <TextInput
      type="date"
      aria-label={`Condition ${index} value`}
      aria-invalid={invalid || undefined}
      value={row.value}
      className={errClass}
      onChange={(e) => onChange({ ...row, value: e.target.value })}
      onBlur={onTouch}
    />
  );
}

type ValueOption = { value: ScalarValue; count?: number };

function selectedSummary(selected: ScalarValue[], field: Field): string {
  if (selected.length === 0) return "";
  const shown = selected.slice(0, 2).map((v) => optionLabel(v, field)).join(", ");
  return selected.length > 2 ? `${shown} +${selected.length - 2}` : shown;
}

function FilterValuePicker({
  ds,
  field,
  selected,
  invalid,
  ariaLabel,
  onChange,
  onBlur,
}: {
  ds: DataSource | undefined;
  field: Field;
  selected: ScalarValue[];
  invalid: boolean;
  ariaLabel: string;
  onChange: (values: ScalarValue[]) => void;
  onBlur: () => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);

  const close = () => {
    setOpen(false);
    onBlur();
    anchor?.focus({ preventScroll: true });
  };

  const summary = selectedSummary(selected, field);

  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-invalid={invalid || undefined}
        title={summary || undefined}
        onClick={() => setOpen((o) => !o)}
        className={`flex h-7 w-full min-w-0 items-center gap-2 rounded-md border bg-white px-2 text-left text-[13px] transition-colors ${
          open
            ? "border-indigo-400 ring-2 ring-indigo-100"
            : invalid
              ? "border-red-400 hover:border-red-500"
              : "border-zinc-200 hover:border-zinc-300"
        }`}
      >
        <span className={`min-w-0 flex-1 truncate ${summary ? "text-zinc-800" : "text-zinc-400"}`}>
          {summary || "Choose values…"}
        </span>
        <Icon name="chevronDown" size={14} className="shrink-0 text-zinc-400" />
      </button>

      <Popover label={field.name} anchor={anchor} open={open} onClose={close} width="anchor" minWidth={248} maxHeight={340}>
        <FilterValueList ds={ds} field={field} selected={selected} onChange={onChange} onClose={close} />
      </Popover>
    </>
  );
}

function distinctValuesSql(source: SqlSource, fieldId: string): string | null {
  try {
    return buildDistinctValuesQuery({ fieldId }, source, [], OPTION_LIMIT);
  } catch {
    return null;
  }
}

function optionsSearchSql(source: SqlSource, fieldId: string, needle: string): string | null {
  try {
    return buildOptionsSearchQuery({ fieldId }, source, needle, OPTION_LIMIT, []);
  } catch {
    return null;
  }
}

function useFieldDistinctValues(ds: DataSource | undefined, field: Field, search: string) {
  const live = isLiveSource(ds);
  const dataState = useDataStatus((s) => (ds ? s.sources[ds.id]?.state : undefined));
  const ready = dataState === "ready";
  const source = useSqlSource(ready ? ds : undefined);
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const calendar = resolveCalendar({ calendar: savedCalendar });
  const liveParams = useSourceParameters(ready && live ? ds : undefined);
  const sourceRevision = live && ready ? liveQuerySchemaSignature(ds) : "";
  const draftFields = live && ready && ds ? projectFieldsForQuery(ds.fields) : undefined;
  const draftSourceParams = live && ready && ds ? projectParametersForQuery(ds.parameters) : undefined;

  const baseSql = source ? distinctValuesSql(source, field.id) : null;

  const duckBase = useQuery(!live ? baseSql : null);
  const liveBaseRequest: LiveDistinctValuesRequest | null =
    live && ready && ds && baseSql !== null
      ? {
          kind: "distinctValues",
          dataSourceId: ds.id,
          sourceRevision,
          dimension: { fieldId: field.id },
          limit: OPTION_LIMIT,
          calendar,
          ...(liveParams && { parameters: liveParams }),
          ...(draftFields && { fields: draftFields }),
          ...(draftSourceParams && { sourceParameters: draftSourceParams }),
        }
      : null;
  const liveBase = useLiveQuery(liveBaseRequest);

  const baseReady = live ? liveBase.outcome?.status === "ready" : duckBase?.status === "ready";
  const baseError = live
    ? (liveBase.outcome?.status === "error" ? liveBase.outcome.error : null)
    : (duckBase?.status === "error" ? duckBase.error : null);
  const baseRows = live
    ? (liveBase.outcome?.status === "ready" ? liveBase.outcome.response.result.rows : null)
    : (duckBase?.status === "ready" ? duckBase.result.rows : null);
  const baseOptions: ValueOption[] = baseRows ? baseRows.map((r) => ({ value: (r[0] ?? null) as ScalarValue, count: Number(r[1] ?? 0) })) : [];
  const truncated = baseReady && baseOptions.length >= OPTION_LIMIT;

  const needle = search.trim();
  const debouncedNeedle = useDebouncedValue(needle, 150);
  const searchSql = truncated && needle && needle === debouncedNeedle && source ? optionsSearchSql(source, field.id, needle) : null;

  const duckFound = useQuery(!live ? searchSql : null);
  const liveSearchRequest: LiveOptionsSearchRequest | null =
    live && ready && ds && searchSql !== null
      ? {
          kind: "optionsSearch",
          dataSourceId: ds.id,
          sourceRevision,
          dimension: { fieldId: field.id },
          search: needle,
          limit: OPTION_LIMIT,
          calendar,
          ...(liveParams && { parameters: liveParams }),
          ...(draftFields && { fields: draftFields }),
          ...(draftSourceParams && { sourceParameters: draftSourceParams }),
        }
      : null;
  const liveFound = useLiveQuery(liveSearchRequest);

  const foundReady = live ? liveFound.outcome?.status === "ready" : duckFound?.status === "ready";
  const foundError = live
    ? (liveFound.outcome?.status === "error" ? liveFound.outcome.error : null)
    : (duckFound?.status === "error" ? duckFound.error : null);
  const foundRows = live
    ? (liveFound.outcome?.status === "ready" ? liveFound.outcome.response.result.rows : null)
    : (duckFound?.status === "ready" ? duckFound.result.rows : null);
  const foundOptions: ValueOption[] = foundRows ? foundRows.map((r) => ({ value: (r[0] ?? null) as ScalarValue, count: Number(r[1] ?? 0) })) : [];

  const error = baseError ?? foundError;
  const options = !needle
    ? baseOptions
    : truncated
      ? (foundReady ? foundOptions : [])
      : baseOptions.filter((o) => optionLabel(o.value, field).toLowerCase().includes(needle.toLowerCase()));

  const searching = truncated && Boolean(needle) && !foundReady && !foundError;
  return { options, truncated, loading: ready && !baseError && (!baseReady || searching), ready, error };
}

function withSelectedValues(options: ValueOption[], selected: ScalarValue[], search: string, field: Field): ValueOption[] {
  const needle = search.trim().toLowerCase();
  const extras: ValueOption[] = [];
  for (const v of selected) {
    if (options.some((o) => sameScalar(o.value, v))) continue;
    if (needle && !optionLabel(v, field).toLowerCase().includes(needle)) continue;
    extras.push({ value: v });
  }
  return [...extras, ...options];
}

function FilterValueList({
  ds,
  field,
  selected,
  onChange,
  onClose,
}: {
  ds: DataSource | undefined;
  field: Field;
  selected: ScalarValue[];
  onChange: (values: ScalarValue[]) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const { options, truncated, loading, ready, error } = useFieldDistinctValues(ds, field, q);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Keep any selected values not in the current query page visible so they can be unchecked.
  const rows = withSelectedValues(options, selected, q, field);

  const customNeedle = q.trim();
  const canAddCustom =
    customNeedle.length > 0 &&
    !rows.some((r) => typeof r.value === "string" && r.value.toLowerCase() === customNeedle.toLowerCase());

  const [active, setActive] = useState(0);
  useLayoutEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const isSelected = (v: ScalarValue) => selected.some((s) => sameScalar(s, v));
  const toggle = (v: ScalarValue) =>
    onChange(isSelected(v) ? selected.filter((s) => !sameScalar(s, v)) : [...selected, v]);

  const selectAll = () => {
    const next = [...selected];
    for (const o of rows) {
      if (!next.some((s) => sameScalar(s, o.value))) next.push(o.value);
    }
    onChange(next);
  };

  const addCustom = () => {
    if (!customNeedle) return;
    if (!isSelected(customNeedle)) onChange([...selected, customNeedle]);
    setQ("");
    setActive(0);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(rows.length - 1, a + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(Math.max(0, rows.length - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const row = rows[active];
      if (row) toggle(row.value);
      else if (canAddCustom) addCustom();
    } else if (e.key === "Tab") {
      onClose();
    }
  };

  return (
    <div onKeyDown={onKeyDown} data-no-shortcuts className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-zinc-100 px-2.5">
        <Icon name="search" size={14} className="text-zinc-400" />
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          placeholder={`Search ${field.name.toLowerCase()}…`}
          aria-label="Search values"
          className="h-8 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-zinc-400"
        />
      </div>

      <div className="flex h-8 shrink-0 items-center justify-between border-b border-zinc-100 px-2.5 text-xs">
        <span className="min-w-0 truncate text-zinc-500">
          {selected.length ? `${selected.length} selected` : "None selected"}
        </span>
        <span className="flex shrink-0 items-center gap-3 whitespace-nowrap pl-2">
          <button
            type="button"
            onClick={selectAll}
            disabled={rows.length === 0}
            className="font-medium text-indigo-600 hover:text-indigo-500 disabled:text-zinc-300"
          >
            Select all
          </button>
          <button
            type="button"
            onClick={() => onChange([])}
            disabled={selected.length === 0}
            className="font-medium text-indigo-600 hover:text-indigo-500 disabled:text-zinc-300"
          >
            Clear
          </button>
        </span>
      </div>

      <div ref={listRef} role="listbox" aria-multiselectable="true" aria-label="Values" className="min-h-0 flex-1 overflow-y-auto p-1">
        {error && (
          <div role="alert" className="mb-1 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs text-amber-900">
            <Icon name="warning" size={14} className="mt-0.5 shrink-0 text-amber-600" />
            <span className="min-w-0 flex-1 break-words">{error}</span>
          </div>
        )}
        {rows.length === 0 && !canAddCustom && !error && (
          <div className="px-2 py-3 text-center text-xs text-zinc-400">
            {!ready ? "Data not loaded. Type a value to add" : loading ? "Loading…" : "No matches"}
          </div>
        )}
        {rows.map((row, i) => {
          const on = isSelected(row.value);
          return (
            <div
              key={`${i}:${String(row.value)}`}
              role="option"
              aria-selected={on}
              data-index={i}
              onMouseMove={() => active !== i && setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => toggle(row.value)}
              className={`flex h-7 cursor-default items-center gap-2 rounded-md px-2 ${
                active === i ? "bg-zinc-100 text-zinc-900" : "text-zinc-700"
              }`}
            >
              <span
                aria-hidden
                className={`flex size-4 shrink-0 items-center justify-center rounded border ${
                  on ? "border-indigo-600 bg-indigo-600 text-white" : "border-zinc-300 bg-white"
                }`}
              >
                {on && <Icon name="check" size={12} />}
              </span>
              <span className="min-w-0 flex-1 truncate">{optionLabel(row.value, field)}</span>
              {row.count !== undefined && (
                <span className="shrink-0 text-xs tabular-nums text-zinc-400">{nf.format(row.count)}</span>
              )}
            </div>
          );
        })}
        {canAddCustom && (
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={addCustom}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-indigo-600 hover:bg-indigo-50"
          >
            <Icon name="plus" size={14} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">Add “{customNeedle}”</span>
          </button>
        )}
        {truncated && !customNeedle && (
          <div className="px-2 py-2 text-center text-xs text-zinc-400">
            Showing the most common values (search to find others)
          </div>
        )}
      </div>
    </div>
  );
}
