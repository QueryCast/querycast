import type { Field, Parameter, ParameterType, ParameterValue, ScalarValue } from "../document/types";
import { collectFormulaParameters, parseFormula } from "./formula/parser";

export const MAX_PARAMETER_LIST_VALUES = 100;

export const PARAMETER_TYPES: readonly ParameterType[] = ["number", "text", "boolean"];

export type ParameterBinding = {
  id: string;
  name: string;
  type: ParameterType;
  value: ParameterValue;
};

export function matchesParameterType(value: unknown, type: ParameterType): value is ParameterValue {
  switch (type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "text":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
  }
}

export function isParameterValueAllowed(
  param: Pick<Parameter, "type" | "allowed">,
  value: unknown,
): value is ParameterValue {
  if (!matchesParameterType(value, param.type)) return false;
  const { allowed } = param;
  if (!allowed) return true;
  if (allowed.kind === "list") {
    return allowed.values.some((candidate) => candidate === value);
  }
  return typeof value === "number" && value >= allowed.min && value <= allowed.max;
}

/** A runtime override that no longer fits the parameter's type or constraints falls back to the default. */
export function resolveParameterValue(
  param: Parameter,
  values?: Readonly<Record<string, ScalarValue>>,
): ParameterValue {
  if (values && Object.hasOwn(values, param.id)) {
    const candidate = values[param.id];
    if (isParameterValueAllowed(param, candidate)) return candidate;
  }
  return param.defaultValue;
}

export function parameterBindings(
  ds: { parameters?: readonly Parameter[] } | undefined,
  values?: Readonly<Record<string, ScalarValue>>,
): ParameterBinding[] {
  const params = ds?.parameters;
  if (!params || params.length === 0) return [];
  return params.map((param) => ({
    id: param.id,
    name: param.name,
    type: param.type,
    value: resolveParameterValue(param, values),
  }));
}

export function fieldsReferencingParameter(fields: readonly Field[], parameterId: string): Field[] {
  const usedBy: Field[] = [];
  for (const field of fields) {
    if (field.formula === undefined) continue;
    try {
      const refs = collectFormulaParameters(parseFormula(field.formula));
      if (refs.has(parameterId)) usedBy.push(field);
    } catch {
      // Fallback for a malformed imported formula that still mentions the parameter id.
      if (field.formula.includes(`[@${parameterId}]`)) usedBy.push(field);
    }
  }
  return usedBy;
}

export function formatParameterValue(value: ParameterValue, type: ParameterType): string {
  if (type === "boolean") return value ? "True" : "False";
  if (type === "number" && typeof value === "number") {
    return Object.is(value, -0) ? "0" : String(value);
  }
  return String(value);
}
