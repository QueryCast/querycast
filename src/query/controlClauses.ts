import type { DataWidget, FilterClause, ScalarValue } from "../document/types";

type Control = Pick<DataWidget, "query">;
export type NumberBounds = { min: number; max: number };
export type NumberRange = { from: number; to: number };

/** Date granularity never applies to these controls. */
function fieldOf(widget: Control) {
  const dimension = widget.query.dimensions[0];
  return dimension ? { fieldId: dimension.fieldId } : null;
}

export function listClause(widget: Control, values: ScalarValue[]): FilterClause | null {
  const dimension = widget.query.dimensions[0];
  return dimension && values.length ? { kind: "in", dimension, values } : null;
}

export function inputClause(widget: Control, text: string): FilterClause | null {
  const dimension = fieldOf(widget);
  const trimmed = text.trim();
  return dimension && trimmed ? { kind: "contains", dimension, text: trimmed } : null;
}

/** Both thumbs on the bounds is no filter, so the untouched slider also keeps rows whose value is blank. */
export function sliderClause(widget: Control, bounds: NumberBounds, range: NumberRange): FilterClause | null {
  const dimension = fieldOf(widget);
  if (!dimension) return null;
  const [low, high] = range.from <= range.to ? [range.from, range.to] : [range.to, range.from];
  const from = Math.max(bounds.min, low);
  const to = Math.min(bounds.max, high);
  return from <= bounds.min && to >= bounds.max ? null : { kind: "range", dimension, from, to };
}

export function sliderRange(clause: FilterClause | undefined, bounds: NumberBounds): NumberRange {
  if (clause?.kind !== "range") return { from: bounds.min, to: bounds.max };
  const from = typeof clause.from === "number" ? clause.from : bounds.min;
  const to = typeof clause.to === "number" ? clause.to : bounds.max;
  return { from: Math.max(bounds.min, from), to: Math.min(bounds.max, to) };
}

export function sliderStep({ min, max }: NumberBounds): number {
  if (Number.isInteger(min) && Number.isInteger(max)) return 1;
  const span = max - min;
  return span > 0 ? 10 ** Math.floor(Math.log10(span / 100)) : 1;
}

/** Unchecked is no filter, not "false rows only". */
export function checkboxClause(widget: Control, checked: boolean): FilterClause | null {
  const dimension = fieldOf(widget);
  return dimension && checked ? { kind: "in", dimension, values: [true] } : null;
}
