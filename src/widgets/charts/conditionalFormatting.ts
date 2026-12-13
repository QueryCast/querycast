import { resolveColor } from "../../document/colors";
import type { ConditionalFormatRule, MetricRef, QuerySpec, Theme } from "../../document/types";
import { readableTextOn } from "./color";
import { toNumericValue } from "./options";

export function metricColumnId(
  field: Pick<MetricRef, "fieldId" | "agg">,
  occurrence: number | undefined,
  query: QuerySpec,
): string | undefined {
  let remaining = occurrence ?? 0;
  const index = query.metrics.findIndex(({ fieldId, agg }) =>
    fieldId === field.fieldId && agg === field.agg && remaining-- === 0);
  return index < 0 ? undefined : `m${index}`;
}

export function ruleColumnId(rule: ConditionalFormatRule, query: QuerySpec): string | undefined {
  if (rule.kind === "metric") return metricColumnId(rule.field, rule.occurrence, query);
  let occurrence = rule.occurrence ?? 0;
  const index = query.dimensions.findIndex(({ fieldId, granularity }) =>
    fieldId === rule.field.fieldId && granularity === rule.field.granularity && occurrence-- === 0);
  return index < 0 ? undefined : `d${index}`;
}

export function ruleMatches(rule: ConditionalFormatRule, raw: unknown): boolean {
  return matches(rule, raw);
}

function matches(rule: ConditionalFormatRule, raw: unknown): boolean {
  if (rule.kind === "dimension") {
    const { condition } = rule;
    if (condition.op === "empty") return raw == null || raw === "";
    if (raw == null) return false;
    const text = String(raw);
    switch (condition.op) {
      case "equals": return text === condition.value;
      case "contains": return condition.value !== "" && text.includes(condition.value);
      case "startsWith": return condition.value !== "" && text.startsWith(condition.value);
    }
  }
  const { condition } = rule;
  if (condition.op === "empty") return raw == null;
  const number = toNumericValue(raw);
  if (number === null || condition.value === null) return false;
  switch (condition.op) {
    case "gt": return number > condition.value;
    case "gte": return number >= condition.value;
    case "lt": return number < condition.value;
    case "lte": return number <= condition.value;
    case "eq": return number === condition.value;
    case "between": return condition.end !== null && number >= condition.value && number <= condition.end;
  }
}

export type CellPaint = { background?: string; color?: string };

export function paintOfRule(rule: ConditionalFormatRule, theme: Theme): CellPaint {
  const background = rule.background === undefined ? undefined : resolveColor(rule.background, theme);
  const color = rule.text !== undefined
    ? resolveColor(rule.text, theme)
    : background && background !== "transparent"
      ? readableTextOn(background)
      : undefined;
  return { background, color };
}

export function compileTableFormatting(
  rules: readonly ConditionalFormatRule[] | undefined,
  query: QuerySpec,
  columns: readonly { id: string; colIdx: number }[],
  theme: Theme,
) {
  const compiled = (rules ?? []).flatMap((rule) => {
    if (rule.background === undefined && rule.text === undefined) return [];
    const id = ruleColumnId(rule, query);
    const column = columns.find((col) => col.id === id);
    if (!column) return [];
    return [{ rule, column, paint: paintOfRule(rule, theme) }];
  });
  if (compiled.length === 0) return undefined;

  return (row: unknown[]) => {
    const cells = new Map<string, CellPaint>();
    let rowPaint: CellPaint | undefined;
    for (const { rule, column, paint } of compiled) {
      if (cells.has(column.id) && rule.target === "cell") continue;
      if (!matches(rule, row[column.colIdx])) continue;
      if (rule.target === "row") {
        rowPaint = paint;
        break;
      }
      cells.set(column.id, paint);
    }
    return (id: string) => cells.get(id) ?? rowPaint;
  };
}
