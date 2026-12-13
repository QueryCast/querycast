import { isDataWidget } from "../../document/selectors";
import type {
  DataSource,
  Field,
  FieldType,
  FilterCondition,
  FilterConditionOp,
  Report,
  SavedFilter,
  ScalarValue,
} from "../../document/types";
import { isIsoDate, toIsoDate } from "../../query/calendar";
import { isAggregatedField } from "../../query/formula";
import { MAX_FILTER_CONDITIONS } from "../../query/savedFilters";
import { isChartType } from "../../widgets/meta";

export type OperatorOption = {
  op: FilterConditionOp;
  label: string;
  hint?: string;
};

export type ConditionDraft = {
  key: string;
  fieldId: string;
  op: FilterConditionOp;
  /** Used by `equals` on text (multi-value list) and boolean (`[true]` / `[false]`). */
  values: ScalarValue[];
  /** Used by `contains`/`startsWith`/`regex`, `equals` on number/date, and lower/single bound of `gt`..`lte`/`between`. */
  value: string;
  /** Upper bound for `between` on number/date. */
  to: string;
};

export type FilterDraft = {
  name: string;
  dataSourceId: string;
  mode: SavedFilter["mode"];
  match: SavedFilter["match"];
  conditions: ConditionDraft[];
};

export type ConditionValidation = {
  fieldError?: string;
  valueError?: string;
  /** True when the error should be shown immediately (syntax/conflict/missing field) rather than waiting for blur. */
  immediate?: boolean;
};

export type FilterValidation = {
  valid: boolean;
  nameError?: string;
  nameErrorImmediate?: boolean;
  dataSourceError?: string;
  conditionsError?: string;
  rows: ConditionValidation[];
};

export type FilterUsage = {
  report: boolean;
  pages: number;
  charts: number;
  controls: number;
  total: number;
};

const TEXT_OPERATORS: readonly OperatorOption[] = [
  { op: "equals", label: "Equals" },
  { op: "contains", label: "Contains" },
  { op: "startsWith", label: "Starts with" },
  { op: "regex", label: "Matches regex" },
  { op: "isNull", label: "Is blank" },
];

const NUMBER_OPERATORS: readonly OperatorOption[] = [
  { op: "equals", label: "Equals" },
  { op: "gt", label: ">", hint: "Greater than" },
  { op: "gte", label: "≥", hint: "Greater than or equal" },
  { op: "lt", label: "<", hint: "Less than" },
  { op: "lte", label: "≤", hint: "Less than or equal" },
  { op: "between", label: "Between" },
  { op: "isNull", label: "Is blank" },
];

const DATE_OPERATORS: readonly OperatorOption[] = [
  { op: "equals", label: "Equals" },
  { op: "gt", label: "After" },
  { op: "gte", label: "On or after" },
  { op: "lt", label: "Before" },
  { op: "lte", label: "On or before" },
  { op: "between", label: "Between" },
  { op: "isNull", label: "Is blank" },
];

const BOOLEAN_OPERATORS: readonly OperatorOption[] = [
  { op: "equals", label: "Equals" },
  { op: "isNull", label: "Is blank" },
];

export function rowLevelFields(fields: readonly Field[]): Field[] {
  const list = fields as Field[];
  return list.filter((f) => !isAggregatedField(f, list));
}

export function operatorsForType(type: FieldType): readonly OperatorOption[] {
  switch (type) {
    case "text":
      return TEXT_OPERATORS;
    case "number":
      return NUMBER_OPERATORS;
    case "date":
      return DATE_OPERATORS;
    case "boolean":
      return BOOLEAN_OPERATORS;
  }
}

export function isOperatorAllowed(type: FieldType, op: FilterConditionOp): boolean {
  return operatorsForType(type).some((o) => o.op === op);
}

export function validateRegexPattern(pattern: string): string | null {
  try {
    new RegExp(pattern);
    return null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return /^invalid regular expression/i.test(message) ? message : `Invalid regular expression: ${message}`;
  }
}

function parseFiniteNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

export function defaultConditionDraft(fields: readonly Field[], key: string): ConditionDraft {
  const first = rowLevelFields(fields)[0];
  return {
    key,
    fieldId: first?.id ?? "",
    op: "equals",
    values: first?.type === "boolean" ? [true] : [],
    value: "",
    to: "",
  };
}

export function conditionToDraft(cond: FilterCondition, field: Field | undefined, key: string): ConditionDraft {
  if (cond.op === "isNull") {
    return { key, fieldId: cond.fieldId, op: "isNull", values: [], value: "", to: "" };
  }
  if (cond.op === "equals") {
    if (field?.type === "number") {
      const first = cond.values?.find((v): v is number => typeof v === "number" && Number.isFinite(v));
      return { key, fieldId: cond.fieldId, op: "equals", values: [], value: first !== undefined ? String(first) : "", to: "" };
    }
    if (field?.type === "date") {
      const first = cond.values?.find((v): v is string => typeof v === "string");
      return { key, fieldId: cond.fieldId, op: "equals", values: [], value: first ? (toIsoDate(first) ?? first) : "", to: "" };
    }
    if (field?.type === "boolean") {
      const first = cond.values?.find((v): v is boolean => typeof v === "boolean");
      return { key, fieldId: cond.fieldId, op: "equals", values: [first === false ? false : true], value: "", to: "" };
    }
    return { key, fieldId: cond.fieldId, op: "equals", values: cond.values ? [...cond.values] : [], value: "", to: "" };
  }
  if (cond.op === "between") {
    const fromStr = cond.value === undefined ? "" : field?.type === "date" ? (toIsoDate(cond.value) ?? String(cond.value)) : String(cond.value);
    const toStr = cond.to === undefined ? "" : field?.type === "date" ? (toIsoDate(cond.to) ?? String(cond.to)) : String(cond.to);
    return { key, fieldId: cond.fieldId, op: "between", values: [], value: fromStr, to: toStr };
  }
  const valueStr = cond.value === undefined ? "" : field?.type === "date" ? (toIsoDate(cond.value) ?? String(cond.value)) : String(cond.value);
  return { key, fieldId: cond.fieldId, op: cond.op, values: [], value: valueStr, to: "" };
}

export function filterToDraft(filter: SavedFilter, fields: readonly Field[]): FilterDraft {
  const byId = new Map(fields.map((f) => [f.id, f]));
  return {
    name: filter.name,
    dataSourceId: filter.dataSourceId,
    mode: filter.mode,
    match: filter.match,
    conditions: filter.conditions.map((c, i) => conditionToDraft(c, byId.get(c.fieldId), `c${i}`)),
  };
}

export function createEmptyFilterDraft(dataSourceId: string, fields: readonly Field[]): FilterDraft {
  const usable = rowLevelFields(fields);
  return {
    name: "",
    dataSourceId,
    mode: "include",
    match: "all",
    conditions: usable.length > 0 ? [defaultConditionDraft(fields, "c0")] : [],
  };
}

export function changeConditionField(row: ConditionDraft, nextField: Field, prevField: Field | undefined): ConditionDraft {
  if (prevField && prevField.type === nextField.type && isOperatorAllowed(nextField.type, row.op)) {
    return {
      ...row,
      fieldId: nextField.id,
      values: nextField.type === "text" && row.op === "equals" ? [] : row.values,
    };
  }
  return {
    ...row,
    fieldId: nextField.id,
    op: "equals",
    values: nextField.type === "boolean" ? [true] : [],
    value: "",
    to: "",
  };
}

const TEXT_VALUE_OPS = new Set<FilterConditionOp>(["contains", "startsWith", "regex"]);
const COMPARISON_OPS = new Set<FilterConditionOp>(["equals", "gt", "gte", "lt", "lte", "between"]);

export function changeConditionOp(row: ConditionDraft, nextOp: FilterConditionOp, fieldType: FieldType | undefined): ConditionDraft {
  if (nextOp === row.op) return row;
  if (nextOp === "isNull") {
    return { ...row, op: "isNull", values: [], value: "", to: "" };
  }
  if (fieldType === "boolean") {
    return { ...row, op: nextOp, values: [row.values[0] === false ? false : true], value: "", to: "" };
  }
  if (fieldType === "text") {
    if (nextOp === "equals") {
      return { ...row, op: "equals", values: [], value: "", to: "" };
    }
    return {
      ...row,
      op: nextOp,
      values: [],
      value: TEXT_VALUE_OPS.has(row.op) ? row.value : "",
      to: "",
    };
  }
  const keepValue = COMPARISON_OPS.has(row.op) ? row.value : "";
  return {
    ...row,
    op: nextOp,
    values: [],
    value: keepValue,
    to: nextOp === "between" ? row.to : "",
  };
}

export function validateFilterDraft(
  draft: FilterDraft,
  opts: { dataSources: readonly DataSource[]; existingFilters: readonly SavedFilter[]; editingId?: string },
): FilterValidation {
  const trimmedName = draft.name.trim();
  let nameError: string | undefined;
  let nameErrorImmediate = false;
  if (trimmedName.length === 0) {
    nameError = "Enter a filter name";
  } else {
    const key = trimmedName.toLowerCase();
    const duplicate = opts.existingFilters.some(
      (f) => f.id !== opts.editingId && f.name.trim().toLowerCase() === key,
    );
    if (duplicate) {
      nameError = "A filter with this name already exists";
      nameErrorImmediate = true;
    }
  }

  const ds = opts.dataSources.find((d) => d.id === draft.dataSourceId);
  const dataSourceError = ds ? undefined : "Choose a data source";

  let conditionsError: string | undefined;
  if (draft.conditions.length === 0) {
    conditionsError = "Add at least one condition";
  } else if (draft.conditions.length > MAX_FILTER_CONDITIONS) {
    conditionsError = `At most ${MAX_FILTER_CONDITIONS} conditions are allowed`;
  }

  const fields = ds?.fields ?? [];
  const byId = new Map(fields.map((f) => [f.id, f]));

  const rows: ConditionValidation[] = draft.conditions.map((row) => {
    const field = byId.get(row.fieldId);
    if (!field) {
      return { fieldError: row.fieldId ? "Field no longer exists" : "Choose a field", immediate: Boolean(row.fieldId) };
    }
    if (isAggregatedField(field, fields)) {
      return { fieldError: "Aggregated fields cannot be used in filters", immediate: true };
    }
    if (!isOperatorAllowed(field.type, row.op)) {
      return { valueError: "Operator does not match this field type", immediate: true };
    }
    switch (row.op) {
      case "isNull":
        return {};
      case "equals":
        if (field.type === "text") {
          return row.values.length === 0 ? { valueError: "Choose at least one value" } : {};
        }
        if (field.type === "boolean") {
          return typeof row.values[0] === "boolean" ? {} : { valueError: "Choose true or false" };
        }
        if (field.type === "number") {
          return parseFiniteNumber(row.value) === null ? { valueError: "Enter a number" } : {};
        }
        return isIsoDate(row.value) ? {} : { valueError: "Choose a date" };
      case "contains":
      case "startsWith":
        return row.value.length === 0 ? { valueError: "Enter a value" } : {};
      case "regex": {
        if (row.value.length === 0) return { valueError: "Enter a regular expression" };
        const regexErr = validateRegexPattern(row.value);
        return regexErr ? { valueError: regexErr, immediate: true } : {};
      }
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        if (field.type === "number") {
          return parseFiniteNumber(row.value) === null ? { valueError: "Enter a number" } : {};
        }
        return isIsoDate(row.value) ? {} : { valueError: "Choose a date" };
      case "between":
        if (field.type === "number") {
          const lo = parseFiniteNumber(row.value);
          const hi = parseFiniteNumber(row.to);
          if (lo === null || hi === null) return { valueError: "Enter both lower and upper bounds" };
          if (lo > hi) return { valueError: "Lower bound must be less than or equal to upper bound", immediate: true };
          return {};
        }
        if (!isIsoDate(row.value) || !isIsoDate(row.to)) return { valueError: "Choose both start and end dates" };
        if (row.value > row.to) return { valueError: "Start date must be on or before end date", immediate: true };
        return {};
    }
  });

  const valid =
    !nameError &&
    !dataSourceError &&
    !conditionsError &&
    rows.every((r) => !r.fieldError && !r.valueError);

  return { valid, nameError, nameErrorImmediate, dataSourceError, conditionsError, rows };
}

export function firstValidationMessage(v: FilterValidation): string | null {
  if (v.nameError) return v.nameError;
  if (v.dataSourceError) return v.dataSourceError;
  if (v.conditionsError) return v.conditionsError;
  for (const row of v.rows) {
    if (row.fieldError) return row.fieldError;
    if (row.valueError) return row.valueError;
  }
  return null;
}

export function draftToSavedFilter(draft: FilterDraft, fields: readonly Field[], id: string): SavedFilter {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const conditions: FilterCondition[] = draft.conditions.map((row): FilterCondition => {
    const field = byId.get(row.fieldId);
    switch (row.op) {
      case "isNull":
        return { fieldId: row.fieldId, op: "isNull" };
      case "equals":
        if (field?.type === "number") {
          const n = parseFiniteNumber(row.value);
          return { fieldId: row.fieldId, op: "equals", values: n === null ? [] : [n] };
        }
        if (field?.type === "date") {
          return { fieldId: row.fieldId, op: "equals", values: row.value ? [row.value] : [] };
        }
        if (field?.type === "boolean") {
          return { fieldId: row.fieldId, op: "equals", values: [row.values[0] === false ? false : true] };
        }
        return { fieldId: row.fieldId, op: "equals", values: [...row.values] };
      case "contains":
      case "startsWith":
      case "regex":
        return { fieldId: row.fieldId, op: row.op, value: row.value };
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        return {
          fieldId: row.fieldId,
          op: row.op,
          value: field?.type === "number" ? (parseFiniteNumber(row.value) ?? 0) : row.value,
        };
      case "between":
        return {
          fieldId: row.fieldId,
          op: "between",
          value: field?.type === "number" ? (parseFiniteNumber(row.value) ?? 0) : row.value,
          to: field?.type === "number" ? (parseFiniteNumber(row.to) ?? 0) : row.to,
        };
    }
  });

  return {
    id,
    name: draft.name.trim(),
    dataSourceId: draft.dataSourceId,
    mode: draft.mode,
    match: draft.match,
    conditions,
  };
}

export function filterUsage(report: Pick<Report, "filterIds" | "pages">, filterId: string): FilterUsage {
  const onReport = Boolean(report.filterIds?.includes(filterId));
  let pages = 0;
  let charts = 0;
  let controls = 0;
  for (const page of report.pages) {
    if (page.filterIds?.includes(filterId)) pages += 1;
    for (const w of page.widgets) {
      if (!isDataWidget(w) || !w.filterIds?.includes(filterId)) continue;
      if (isChartType(w.type)) charts += 1;
      else controls += 1;
    }
  }
  const total = (onReport ? 1 : 0) + pages + charts + controls;
  return { report: onReport, pages, charts, controls, total };
}

export function formatFilterUsage(usage: FilterUsage): string {
  const parts: string[] = [];
  if (usage.charts > 0) parts.push(usage.charts === 1 ? "1 chart" : `${usage.charts} charts`);
  if (usage.controls > 0) parts.push(usage.controls === 1 ? "1 control" : `${usage.controls} controls`);
  if (usage.pages > 0) parts.push(usage.pages === 1 ? "1 page" : `${usage.pages} pages`);
  if (usage.report) parts.push("report");
  if (parts.length === 0) return "Unused";
  if (parts.length === 1 && usage.report) return "Report";
  return parts.join(", ");
}

export function filterHasBrokenField(filter: SavedFilter, dataSources: readonly DataSource[]): boolean {
  const ds = dataSources.find((d) => d.id === filter.dataSourceId);
  if (!ds) return true;
  const byId = new Map(ds.fields.map((f) => [f.id, f]));
  return filter.conditions.some((c) => {
    const f = byId.get(c.fieldId);
    return !f || isAggregatedField(f, ds.fields);
  });
}
