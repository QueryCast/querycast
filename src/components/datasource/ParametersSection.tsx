import { useEffect, useId, useRef, useState } from "react";
import { newId } from "../../document/ids";
import { useDocumentStore } from "../../document/store";
import type { DataSource, Parameter, ParameterAllowed, ParameterType, ParameterValue } from "../../document/types";
import { formulaParameterName } from "../../query/formula";
import {
  fieldsReferencingParameter,
  formatParameterValue,
  isParameterValueAllowed,
  MAX_PARAMETER_LIST_VALUES,
} from "../../query/parameters";
import { Segmented, TextInput } from "../panel/controls";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Select } from "../ui/Select";

type AllowedKind = "any" | "list" | "range";

export type ParameterDraft = {
  name: string;
  type: ParameterType;
  allowedKind: AllowedKind;
  defaultText: string;
  defaultBool: boolean;
  /** Index into `listValues` (as string) when `allowedKind === "list"`, or "" if none selected. */
  defaultListIndex: string;
  listValues: ParameterValue[];
  minText: string;
  maxText: string;
  stepText: string;
};

export type ParameterValidationResult =
  | { ok: true; value: Omit<Parameter, "id"> }
  | { ok: false; error: string };

function parseFinite(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return null;
  return Object.is(n, -0) ? 0 : n;
}

export function emptyParameterDraft(): ParameterDraft {
  return {
    name: "",
    type: "number",
    allowedKind: "any",
    defaultText: "0",
    defaultBool: false,
    defaultListIndex: "",
    listValues: [],
    minText: "0",
    maxText: "100",
    stepText: "",
  };
}

export function parameterToDraft(param: Parameter): ParameterDraft {
  const allowedKind: AllowedKind = param.allowed?.kind ?? "any";
  const listValues = param.allowed?.kind === "list" ? [...param.allowed.values] : [];
  const listIdx = param.allowed?.kind === "list" ? listValues.findIndex((v) => v === param.defaultValue) : -1;
  return {
    name: param.name,
    type: param.type,
    allowedKind,
    defaultText: param.type === "boolean" ? "" : formatParameterValue(param.defaultValue, param.type),
    defaultBool: param.type === "boolean" ? param.defaultValue === true : false,
    defaultListIndex: listIdx >= 0 ? String(listIdx) : "",
    listValues,
    minText: param.allowed?.kind === "range" ? String(param.allowed.min) : "0",
    maxText: param.allowed?.kind === "range" ? String(param.allowed.max) : "100",
    stepText: param.allowed?.kind === "range" && param.allowed.step !== undefined ? String(param.allowed.step) : "",
  };
}

export function validateParameterDraft(
  draft: ParameterDraft,
  existing: readonly Parameter[],
  editingId: string | null,
): ParameterValidationResult {
  const name = draft.name.trim();
  if (!name) return { ok: false, error: "Enter a parameter name." };
  const nameKey = name.toLowerCase();
  if (existing.some((p) => p.id !== editingId && p.name.trim().toLowerCase() === nameKey)) {
    return { ok: false, error: `A parameter named “${name}” already exists on this data source.` };
  }

  let allowed: ParameterAllowed | undefined;
  if (draft.allowedKind === "range") {
    if (draft.type !== "number") return { ok: false, error: "Range is only available for number parameters." };
    const min = parseFinite(draft.minText);
    const max = parseFinite(draft.maxText);
    if (min === null) return { ok: false, error: "Enter a valid minimum number." };
    if (max === null) return { ok: false, error: "Enter a valid maximum number." };
    if (min >= max) return { ok: false, error: "Maximum must be greater than minimum." };
    let step: number | undefined;
    if (draft.stepText.trim() !== "") {
      const parsedStep = parseFinite(draft.stepText);
      if (parsedStep === null || parsedStep <= 0) return { ok: false, error: "Step must be a number greater than 0." };
      step = parsedStep;
    }
    allowed = step !== undefined ? { kind: "range", min, max, step } : { kind: "range", min, max };
  } else if (draft.allowedKind === "list") {
    if (draft.listValues.length === 0) return { ok: false, error: "Add at least one allowed value." };
    if (draft.listValues.length > MAX_PARAMETER_LIST_VALUES) {
      return { ok: false, error: `At most ${MAX_PARAMETER_LIST_VALUES} allowed values are supported.` };
    }
    allowed = { kind: "list", values: [...draft.listValues] };
  }

  let defaultValue: ParameterValue;
  if (draft.allowedKind === "list") {
    const idx = draft.defaultListIndex === "" ? -1 : Number(draft.defaultListIndex);
    const chosen = Number.isInteger(idx) ? draft.listValues[idx] : undefined;
    if (chosen === undefined) return { ok: false, error: "Choose a default value from the allowed list." };
    defaultValue = chosen;
  } else if (draft.type === "number") {
    const parsed = parseFinite(draft.defaultText);
    if (parsed === null) return { ok: false, error: "Enter a valid default number." };
    defaultValue = parsed;
  } else if (draft.type === "boolean") {
    defaultValue = draft.defaultBool;
  } else {
    defaultValue = draft.defaultText;
  }

  if (!isParameterValueAllowed({ type: draft.type, allowed }, defaultValue)) {
    if (allowed?.kind === "range") {
      return { ok: false, error: `Default value must be between ${allowed.min} and ${allowed.max}.` };
    }
    return { ok: false, error: "Default value must be one of the allowed values." };
  }

  return {
    ok: true,
    value: {
      name,
      type: draft.type,
      defaultValue,
      ...(allowed ? { allowed } : {}),
    },
  };
}

function summarizeParameter(param: Parameter): string {
  const typeLabel = param.type === "number" ? "Number" : param.type === "text" ? "Text" : "Boolean";
  const def = formatParameterValue(param.defaultValue, param.type);
  if (param.allowed?.kind === "range") {
    const step = param.allowed.step !== undefined ? `, step ${param.allowed.step}` : "";
    return `${typeLabel} · Range ${param.allowed.min} to ${param.allowed.max}${step} · Default ${def}`;
  }
  if (param.allowed?.kind === "list") {
    const n = param.allowed.values.length;
    return `${typeLabel} · List (${n} ${n === 1 ? "value" : "values"}) · Default ${def}`;
  }
  return `${typeLabel} · Any value · Default ${def}`;
}

export function ParametersSection({ ds, focus }: { ds: DataSource; focus: boolean }) {
  const addParameter = useDocumentStore((s) => s.addParameter);
  const updateParameter = useDocumentStore((s) => s.updateParameter);
  const removeParameter = useDocumentStore((s) => s.removeParameter);
  const sectionRef = useRef<HTMLElement>(null);
  const parameters = ds.parameters ?? [];

  const [editing, setEditing] = useState<{ id: string | null; draft: ParameterDraft } | null>(null);
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);

  useEffect(() => {
    if (focus) {
      sectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [focus]);

  if (editing?.id && !parameters.some((p) => p.id === editing.id)) {
    setEditing(null);
  }

  const startAdd = () => {
    setDeleteNotice(null);
    setEditing({ id: null, draft: emptyParameterDraft() });
  };

  const startEdit = (param: Parameter) => {
    setDeleteNotice(null);
    setEditing({ id: param.id, draft: parameterToDraft(param) });
  };

  const handleDelete = (param: Parameter) => {
    const usedBy = fieldsReferencingParameter(ds.fields, param.id);
    if (usedBy.length > 0) {
      const names = usedBy.map((f) => f.name).join(", ");
      setDeleteNotice(`Cannot delete “${param.name}” because it is used by: ${names}.`);
      return;
    }
    setDeleteNotice(null);
    if (editing?.id === param.id) setEditing(null);
    removeParameter(ds.id, param.id);
  };

  const handleSave = (value: Omit<Parameter, "id">) => {
    if (!editing) return;
    setDeleteNotice(null);
    if (editing.id === null) {
      addParameter(ds.id, { id: newId("param"), ...value });
    } else {
      updateParameter(ds.id, editing.id, { id: editing.id, ...value });
    }
    setEditing(null);
  };

  return (
    <section ref={sectionRef} aria-label="Parameters" data-testid="parameters-section" className="border-t border-zinc-200">
      <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 bg-zinc-50 px-3 py-2 sm:px-4">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Parameters</span>
          {parameters.length > 0 && (
            <span className="rounded-full bg-zinc-200/80 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-zinc-600">
              {parameters.length}
            </span>
          )}
        </div>
        {!editing && (
          <Button onClick={startAdd} className="whitespace-nowrap">
            <Icon name="plus" size={14} />
            Add parameter
          </Button>
        )}
      </div>

      {deleteNotice && (
        <div className="border-t border-zinc-100 px-3 pt-2.5 sm:px-4">
          <Notice
            tone="warning"
            data-testid="parameter-delete-notice"
            action={
              <IconButton label="Dismiss message" onClick={() => setDeleteNotice(null)}>
                <Icon name="x" size={12} />
              </IconButton>
            }
          >
            {deleteNotice}
          </Notice>
        </div>
      )}

      {parameters.length === 0 && !editing ? (
        <div className="border-t border-zinc-100 px-3 py-3 text-xs text-zinc-500 sm:px-4">
          No parameters yet. Add one to let viewers adjust values referenced in calculated fields (for example{" "}
          <code className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-[11px] text-zinc-700">[@Discount]</code>).
        </div>
      ) : parameters.length > 0 ? (
        <div className="divide-y divide-zinc-100 border-t border-zinc-100">
          {parameters.map((param) => {
            const refLabel = `[@${formulaParameterName(param, parameters)}]`;
            const isEditingThis = editing?.id === param.id;
            return (
              <div
                key={param.id}
                data-testid={`parameter-row-${param.id}`}
                className={`flex items-center gap-3 px-3 py-2.5 sm:px-4 ${isEditingThis ? "bg-indigo-50/40" : ""}`}
              >
                <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-indigo-50 text-indigo-600">
                  <Icon name={param.type} size={13} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-[13px] font-medium text-zinc-900">{param.name}</span>
                    <code className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[11px] text-zinc-600">{refLabel}</code>
                  </div>
                  <div className="truncate text-xs text-zinc-500">{summarizeParameter(param)}</div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <IconButton label={`Edit parameter ${param.name}`} onClick={() => startEdit(param)}>
                    <Icon name="edit" size={14} />
                  </IconButton>
                  <IconButton
                    label={`Delete parameter ${param.name}`}
                    tone="destructive"
                    onClick={() => handleDelete(param)}
                  >
                    <Icon name="trash" size={14} />
                  </IconButton>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {editing && (
        <ParameterForm
          key={editing.id ?? "__new__"}
          editingId={editing.id}
          initialDraft={editing.draft}
          existing={parameters}
          onCancel={() => setEditing(null)}
          onSave={handleSave}
        />
      )}
    </section>
  );
}

function ParameterForm({
  editingId,
  initialDraft,
  existing,
  onCancel,
  onSave,
}: {
  editingId: string | null;
  initialDraft: ParameterDraft;
  existing: readonly Parameter[];
  onCancel: () => void;
  onSave: (value: Omit<Parameter, "id">) => void;
}) {
  const [draft, setDraft] = useState<ParameterDraft>(initialDraft);
  const [listInput, setListInput] = useState("");
  const [listError, setListError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const nameId = useId();
  const defaultId = useId();
  const minId = useId();
  const maxId = useId();
  const stepId = useId();

  const patch = (next: Partial<ParameterDraft>) => {
    setError(null);
    setDraft((d) => ({ ...d, ...next }));
  };

  const changeType = (nextType: ParameterType) => {
    setError(null);
    setListError(null);
    setListInput("");
    setDraft((d) => {
      if (d.type === nextType) return d;
      const allowedKind: AllowedKind = nextType !== "number" && d.allowedKind === "range" ? "any" : d.allowedKind;
      return {
        ...d,
        type: nextType,
        allowedKind,
        defaultText: nextType === "number" ? "0" : "",
        defaultBool: false,
        defaultListIndex: "",
        listValues: [],
      };
    });
  };

  const changeAllowedKind = (nextKind: AllowedKind) => {
    setError(null);
    setListError(null);
    setDraft((d) => {
      if (d.allowedKind === nextKind) return d;
      let defaultText = d.defaultText;
      let defaultListIndex = d.defaultListIndex;
      if (nextKind === "range") {
        const min = parseFinite(d.minText) ?? 0;
        const max = parseFinite(d.maxText) ?? 100;
        const cur = parseFinite(d.defaultText);
        if (cur === null || cur < min || cur > max) defaultText = String(min);
      } else if (nextKind === "list") {
        if (d.listValues.length > 0 && d.defaultListIndex === "") {
          defaultListIndex = "0";
        }
      }
      return { ...d, allowedKind: nextKind, defaultText, defaultListIndex };
    });
  };

  const addListValue = (explicit?: ParameterValue) => {
    setListError(null);
    setError(null);
    if (draft.listValues.length >= MAX_PARAMETER_LIST_VALUES) {
      setListError(`At most ${MAX_PARAMETER_LIST_VALUES} values are allowed.`);
      return;
    }
    let val: ParameterValue;
    if (explicit !== undefined) {
      val = explicit;
    } else if (draft.type === "number") {
      const parsed = parseFinite(listInput);
      if (parsed === null) {
        setListError("Enter a valid number.");
        return;
      }
      val = parsed;
    } else if (draft.type === "text") {
      const text = listInput.trim();
      if (!text) {
        setListError("Enter a value.");
        return;
      }
      val = text;
    } else {
      return;
    }
    if (draft.listValues.some((v) => v === val)) {
      setListError("That value is already in the list.");
      return;
    }
    const nextList = [...draft.listValues, val];
    const nextDefaultIdx = draft.defaultListIndex === "" ? "0" : draft.defaultListIndex;
    setDraft((d) => ({ ...d, listValues: nextList, defaultListIndex: nextDefaultIdx }));
    setListInput("");
  };

  const removeListValue = (idx: number) => {
    setError(null);
    setListError(null);
    setDraft((d) => {
      const nextList = d.listValues.filter((_, i) => i !== idx);
      const curIdx = d.defaultListIndex === "" ? -1 : Number(d.defaultListIndex);
      let nextDefaultIdx = d.defaultListIndex;
      if (curIdx === idx) {
        nextDefaultIdx = "";
      } else if (curIdx > idx) {
        nextDefaultIdx = String(curIdx - 1);
      }
      return { ...d, listValues: nextList, defaultListIndex: nextDefaultIdx };
    });
  };

  const allowedOptions: { value: AllowedKind; label: string }[] =
    draft.type === "number"
      ? [
          { value: "any", label: "Any" },
          { value: "list", label: "List" },
          { value: "range", label: "Range" },
        ]
      : [
          { value: "any", label: "Any" },
          { value: "list", label: "List" },
        ];

  return (
    <form
      data-testid="parameter-form"
      className="border-t border-zinc-200 bg-zinc-50/70 p-3 sm:p-4"
      onSubmit={(e) => {
        e.preventDefault();
        const result = validateParameterDraft(draft, existing, editingId);
        if (!result.ok) {
          setError(result.error);
          return;
        }
        onSave(result.value);
      }}
    >
      <div className="rounded-lg border border-zinc-200 bg-white p-3.5 shadow-sm">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-zinc-900">
            {editingId === null ? "New parameter" : "Edit parameter"}
          </h3>
          <IconButton label="Close parameter form" onClick={onCancel}>
            <Icon name="x" size={14} />
          </IconButton>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor={nameId} className="block text-xs font-medium text-zinc-600">
              Name
            </label>
            <TextInput
              id={nameId}
              autoFocus
              aria-label="Parameter name"
              placeholder="e.g. Discount"
              value={draft.name}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </div>

          <div className="space-y-1">
            <span className="block text-xs font-medium text-zinc-600">Type</span>
            <Segmented<ParameterType>
              ariaLabel="Parameter type"
              value={draft.type}
              onChange={changeType}
              options={[
                { value: "number", label: "Number" },
                { value: "text", label: "Text" },
                { value: "boolean", label: "Boolean" },
              ]}
            />
          </div>

          <div className="space-y-1">
            <span className="block text-xs font-medium text-zinc-600">Allowed values</span>
            <Segmented<AllowedKind>
              ariaLabel="Allowed values"
              value={draft.allowedKind}
              onChange={changeAllowedKind}
              options={allowedOptions}
            />
          </div>

          <div className="space-y-1">
            <label htmlFor={defaultId} className="block text-xs font-medium text-zinc-600">
              Default value
            </label>
            {draft.allowedKind === "list" ? (
              <Select
                ariaLabel="Default value"
                placeholder={draft.listValues.length === 0 ? "Add values below first" : "Choose default"}
                value={draft.defaultListIndex === "" ? null : draft.defaultListIndex}
                onChange={(v) => patch({ defaultListIndex: v })}
                options={draft.listValues.map((v, i) => ({
                  value: String(i),
                  label: formatParameterValue(v, draft.type),
                }))}
              />
            ) : draft.type === "boolean" ? (
              <Segmented<"false" | "true">
                ariaLabel="Default value"
                value={draft.defaultBool ? "true" : "false"}
                onChange={(v) => patch({ defaultBool: v === "true" })}
                options={[
                  { value: "false", label: "False" },
                  { value: "true", label: "True" },
                ]}
              />
            ) : (
              <TextInput
                id={defaultId}
                type="text"
                inputMode={draft.type === "number" ? "decimal" : undefined}
                aria-label="Default value"
                placeholder={draft.type === "number" ? "0" : "Default text"}
                value={draft.defaultText}
                onChange={(e) => patch({ defaultText: e.target.value })}
                className={draft.type === "number" ? "tabular-nums" : ""}
              />
            )}
          </div>
        </div>

        {draft.allowedKind === "range" && (
          <div className="mt-3 grid grid-cols-3 gap-2.5 border-t border-zinc-100 pt-3">
            <div className="space-y-1">
              <label htmlFor={minId} className="block text-xs font-medium text-zinc-600">
                Minimum
              </label>
              <TextInput
                id={minId}
                type="text"
                inputMode="decimal"
                aria-label="Minimum"
                value={draft.minText}
                onChange={(e) => patch({ minText: e.target.value })}
                className="tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor={maxId} className="block text-xs font-medium text-zinc-600">
                Maximum
              </label>
              <TextInput
                id={maxId}
                type="text"
                inputMode="decimal"
                aria-label="Maximum"
                value={draft.maxText}
                onChange={(e) => patch({ maxText: e.target.value })}
                className="tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor={stepId} className="block text-xs font-medium text-zinc-600">
                Step
              </label>
              <TextInput
                id={stepId}
                type="text"
                inputMode="decimal"
                aria-label="Step"
                placeholder="Auto"
                value={draft.stepText}
                onChange={(e) => patch({ stepText: e.target.value })}
                className="tabular-nums"
              />
            </div>
          </div>
        )}

        {draft.allowedKind === "list" && (
          <div className="mt-3 space-y-2 border-t border-zinc-100 pt-3">
            <span className="block text-xs font-medium text-zinc-600">
              Allowed list ({draft.listValues.length}/{MAX_PARAMETER_LIST_VALUES})
            </span>
            {draft.type === "boolean" ? (
              <div className="flex flex-wrap gap-1.5">
                {([false, true] as const).map((boolVal) => {
                  const present = draft.listValues.includes(boolVal);
                  return (
                    <Button
                      key={String(boolVal)}
                      disabled={present}
                      onClick={() => addListValue(boolVal)}
                    >
                      <Icon name="plus" size={12} />
                      Add {boolVal ? "True" : "False"}
                    </Button>
                  );
                })}
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <TextInput
                  type="text"
                  inputMode={draft.type === "number" ? "decimal" : undefined}
                  aria-label="Add allowed value"
                  placeholder={draft.type === "number" ? "Enter a number…" : "Enter a value…"}
                  value={listInput}
                  onChange={(e) => {
                    setListInput(e.target.value);
                    setListError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addListValue();
                    }
                  }}
                  className="max-w-xs"
                />
                <Button onClick={() => addListValue()} className="shrink-0 whitespace-nowrap">
                  <Icon name="plus" size={13} />
                  Add
                </Button>
              </div>
            )}
            {listError && <p role="alert" className="text-xs text-red-700">{listError}</p>}
            {draft.listValues.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {draft.listValues.map((val, i) => {
                  const text = formatParameterValue(val, draft.type);
                  return (
                    <span
                      key={`${i}:${text}`}
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-zinc-200 bg-zinc-50 pl-2 pr-1 text-xs text-zinc-800"
                    >
                      <span className="max-w-[160px] truncate">{text}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${text}`}
                        onClick={() => removeListValue(i)}
                        className="flex size-4 items-center justify-center rounded text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700"
                      >
                        <Icon name="x" size={11} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {error && (
          <Notice tone="error" className="mt-3">
            {error}
          </Notice>
        )}

        <div className="mt-3.5 flex items-center justify-end gap-2 border-t border-zinc-100 pt-3">
          <Button onClick={onCancel} className="whitespace-nowrap">
            Cancel
          </Button>
          <Button type="submit" variant="primary" className="whitespace-nowrap">
            {editingId === null ? "Add parameter" : "Save parameter"}
          </Button>
        </div>
      </div>
    </form>
  );
}
