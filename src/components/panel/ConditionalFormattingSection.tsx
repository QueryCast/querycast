import { SEMANTIC_COLOR_TOKENS } from "../../document/colors";
import { useDocumentStore } from "../../document/store";
import type {
  ConditionalFormatRule,
  DataWidget,
  Field,
  NumericFormatCondition,
  TextFormatCondition,
  Theme,
} from "../../document/types";
import { ruleColumnId } from "../../widgets/charts/conditionalFormatting";
import { pivotColumnCount } from "../../query/pivotQuery";
import { metricLabel } from "../../widgets/format";
import { Icon } from "../ui/Icon";
import { ColorField } from "./ColorField";
import { MiniButton, Section, TextInput } from "./controls";
import { DragHandle, useSortable } from "./slots";

const numericOps: Record<NumericFormatCondition["op"], string> = {
  gt: "Greater than",
  gte: "Greater than or equal to",
  lt: "Less than",
  lte: "Less than or equal to",
  eq: "Equals",
  between: "Between (inclusive)",
  empty: "Is empty",
};
const textOps: Record<TextFormatCondition["op"], string> = {
  equals: "Equals",
  contains: "Contains",
  startsWith: "Starts with",
  empty: "Is empty",
};
const selectClass = "h-7 w-full rounded-md border border-zinc-200 bg-white px-2 text-[13px]";
const actionClass = "text-xs text-indigo-700 hover:underline disabled:text-zinc-400";

function changeCondition(rule: ConditionalFormatRule, op: string): ConditionalFormatRule {
  if (rule.kind === "metric") {
    const value = "value" in rule.condition ? rule.condition.value : 0;
    switch (op) {
      case "empty": return { ...rule, condition: { op } };
      case "between": return { ...rule, condition: { op, value, end: null } };
      case "gt":
      case "gte":
      case "lt":
      case "lte":
      case "eq": return { ...rule, condition: { op, value } };
    }
  } else {
    const value = "value" in rule.condition ? rule.condition.value : "";
    switch (op) {
      case "empty": return { ...rule, condition: { op } };
      case "equals":
      case "contains":
      case "startsWith": return { ...rule, condition: { op, value } };
    }
  }
  return rule;
}

function RuleValue({ rule, update }: {
  rule: ConditionalFormatRule;
  update: (rule: ConditionalFormatRule, coalesce?: string) => void;
}) {
  if (rule.kind === "dimension") {
    const { condition } = rule;
    if (condition.op === "empty") return null;
    return (
      <TextInput
        aria-label="Value"
        value={condition.value}
        onChange={(e) => update({ ...rule, condition: { ...condition, value: e.target.value } }, "value")}
      />
    );
  }
  const { condition } = rule;
  if (condition.op === "empty") return null;
  return (
    <div className="flex gap-2">
      <TextInput
        aria-label={condition.op === "between" ? "Lower bound" : "Value"}
        type="number"
        step="any"
        value={condition.value ?? ""}
        onChange={(e) => update({
          ...rule,
          condition: { ...condition, value: Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : null },
        }, "value")}
      />
      {condition.op === "between" && (
        <TextInput
          aria-label="Upper bound"
          type="number"
          step="any"
          value={condition.end ?? ""}
          onChange={(e) => update({
            ...rule,
            condition: { ...condition, end: Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : null },
          }, "end")}
        />
      )}
    </div>
  );
}

function RuleColors({ rule, theme, update }: {
  rule: ConditionalFormatRule;
  theme: Theme;
  update: (rule: ConditionalFormatRule, coalesce?: string) => void;
}) {
  return (["background", "text"] as const).map((key) => {
    const label = key === "background" ? "Background colour" : "Text colour";
    const value = rule[key];
    return (
      <div key={key} className="flex flex-col gap-1">
        <label className="flex items-center gap-2 text-[13px] text-zinc-700">
          <input
            type="checkbox"
            checked={value !== undefined}
            onChange={(e) => {
              const next = { ...rule };
              if (e.target.checked) next[key] = key === "background" ? "palette:0" : "positive";
              else delete next[key];
              update(next);
            }}
          />
          {label}
        </label>
        {value !== undefined && (
          <ColorField
            label={label}
            value={value}
            theme={theme}
            tokens={SEMANTIC_COLOR_TOKENS}
            onChange={(ref, coalesce) => update({ ...rule, [key]: ref }, coalesce ? key : undefined)}
          />
        )}
      </div>
    );
  });
}

export function ConditionalFormattingSection({ widget, fields }: { widget: DataWidget; fields: Field[] }) {
  const theme = useDocumentStore((s) => s.report.theme);
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const rules = widget.style.conditionalFormatting ?? [];
  const columns: { id: string; label: string; rule: ConditionalFormatRule }[] = [
    ...widget.query.metrics.map((metric, i) => ({
      id: `m${i}`,
      label: metricLabel(metric, fields.find((f) => f.id === metric.fieldId) ?? null),
      rule: {
        kind: "metric", field: { fieldId: metric.fieldId, agg: metric.agg }, condition: { op: "gt", value: 0 }, target: "cell",
        occurrence: widget.query.metrics.slice(0, i).filter((m) => m.fieldId === metric.fieldId && m.agg === metric.agg).length,
      },
    } satisfies { id: string; label: string; rule: ConditionalFormatRule })),
    ...widget.query.dimensions.map((field, i) => ({
      id: `d${i}`,
      label: fields.find((f) => f.id === field.fieldId)?.name ?? field.fieldId,
      rule: {
        kind: "dimension", field, condition: { op: "equals", value: "" }, target: "cell",
        occurrence: widget.query.dimensions.slice(0, i).filter((d) =>
          d.fieldId === field.fieldId && d.granularity === field.granularity).length,
      },
    } satisfies { id: string; label: string; rule: ConditionalFormatRule })),
  ];
  const save = (next: ConditionalFormatRule[], coalesce?: string) => updateWidget(widget.id, (w) => {
    if (next.length) w.style.conditionalFormatting = next;
    else delete w.style.conditionalFormatting;
  }, coalesce);
  const move = (from: number, to: number) => {
    const next = [...rules];
    const [rule] = next.splice(from, 1);
    if (!rule) return;
    next.splice(to, 0, rule);
    save(next);
  };
  const sortable = useSortable(rules.length, move);
  const pivotColumnRule = (columnId: string) => {
    if (widget.type !== "pivot" || !columnId.startsWith("d")) return false;
    return Number(columnId.slice(1)) >= widget.query.dimensions.length - pivotColumnCount(widget.query);
  };
  const add = () => {
    const first = columns[0];
    if (first) save([...rules, { ...first.rule, text: "positive" }]);
  };

  return (
    <Section title="Conditional formatting" action={
      <button type="button" className={actionClass} disabled={columns.length === 0} onClick={add}>Add rule</button>
    }>
      {rules.map((rule, i) => {
        const name = `Rule ${i + 1}`;
        const columnId = ruleColumnId(rule, widget.query) ?? "";
        const ops = rule.kind === "metric" ? numericOps : textOps;
        const update = (next: ConditionalFormatRule, coalesce?: string) => save(
          rules.map((current, index) => index === i ? next : current),
          coalesce ? `conditionalFormatting:${i}:${coalesce}` : undefined,
        );
        return (
          <div key={i} role="group" aria-label={name} {...sortable.item(i)} className="flex flex-col gap-2 rounded-md border border-zinc-200 bg-white p-2">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs font-medium text-zinc-700">
                <DragHandle {...sortable.handle(i, `Reorder ${name.toLowerCase()}`)} />
                {name}
              </span>
              <div className="flex">
                <MiniButton label="Remove rule" danger onClick={() => save(rules.filter((_, index) => index !== i))}>
                  <Icon name="x" size={12} />
                </MiniButton>
              </div>
            </div>
            <select aria-label="Column" className={selectClass} value={columnId} onChange={(e) => {
              const column = columns.find((option) => option.id === e.target.value);
              if (!column) return;
              const next = column.rule;
              if (rule.kind === "metric" && next.kind === "metric") update({ ...rule, field: next.field, occurrence: next.occurrence });
              else if (rule.kind === "dimension" && next.kind === "dimension") update({ ...rule, field: next.field, occurrence: next.occurrence });
              else update({ ...rule, ...next, target: rule.target });
            }}>
              {!columnId && <option value="" disabled>Column unavailable</option>}
              {columns.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            </select>
            <select aria-label="Condition" className={selectClass} value={rule.condition.op} onChange={(e) => update(changeCondition(rule, e.target.value))}>
              {Object.entries(ops).map(([op, label]) => <option key={op} value={op}>{label}</option>)}
            </select>
            <RuleValue rule={rule} update={update} />
            {pivotColumnRule(columnId) ? (
              <p role="note" className="text-xs leading-snug text-zinc-500">Paints the whole column.</p>
            ) : (
              <select aria-label="Target" className={selectClass} value={rule.target} onChange={(e) => update({
                ...rule, target: e.target.value === "row" ? "row" : "cell",
              })}>
                <option value="cell">Cell</option>
                <option value="row">Whole row</option>
              </select>
            )}
            <RuleColors rule={rule} theme={theme} update={update} />
          </div>
        );
      })}
    </Section>
  );
}
