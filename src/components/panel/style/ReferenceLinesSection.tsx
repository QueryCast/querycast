import { useState } from "react";
import { DEFAULT_PERCENTILE, MAX_REFERENCE_LABEL, MAX_REFERENCE_LINES } from "../../../document/chartStyle";
import type { ColorToken } from "../../../document/colors";
import { useDocumentStore } from "../../../document/store";
import type { ColorRef, DataWidget, Field, ReferenceLine, ReferenceLineKind, WidgetStyle } from "../../../document/types";
import { canUseLogScale } from "../../../widgets/charts/chartOptions";
import { REFERENCE_LINE_KIND_LABELS, referenceLineName } from "../../../widgets/charts/referenceLines";
import { isChartStacked, isPercentStacked } from "../../../widgets/charts/stacking";
import { metricLabel } from "../../../widgets/format";
import { Icon } from "../../ui/Icon";
import { Select } from "../../ui/Select";
import { ColorField } from "../ColorField";
import { MiniButton, Row, Section, TextInput, ToggleRow } from "../controls";
import { parseNumberText, useSavedDraft } from "./useSavedDraft";

const LINE_TOKENS: readonly ColorToken[] = ["mutedText", "text", "accent", "positive", "negative", "warning"];
const KIND_OPTIONS = (Object.keys(REFERENCE_LINE_KIND_LABELS) as ReferenceLineKind[]).map((kind) => ({ value: kind, label: REFERENCE_LINE_KIND_LABELS[kind] }));
const actionClass = "text-xs text-indigo-700 hover:underline disabled:text-zinc-400 disabled:no-underline";

export const usesValue = (kind: ReferenceLineKind): boolean => kind === "constant" || kind === "percentile";

// On a log axis a constant must be above 0 or the chart can't draw it; a percentile is a rank, not a position on the
// axis, so it is unaffected.
export function parseReferenceValue(kind: ReferenceLineKind, text: string, log = false): { ok: true; value: number | undefined } | { ok: false; issue: string } {
  const n = parseNumberText(text);
  if (n === null) return { ok: false, issue: "Enter a number." };
  if (kind === "percentile" && n !== undefined && (n < 0 || n > 100)) return { ok: false, issue: "A percentile is from 0 to 100." };
  if (kind === "constant" && log && n !== undefined && n <= 0) return { ok: false, issue: "On a log scale the value must be above 0." };
  return { ok: true, value: n };
}

export function referenceAxisIsLog(widget: DataWidget, metric: number): boolean {
  if (!widget.style.logScale || !canUseLogScale(isChartStacked(widget))) return false;
  return widget.type !== "scatter" || metric === 1;
}

export const referenceLineEdits = {
  add(style: WidgetStyle, metric = 0): void {
    const lines = style.referenceLines ?? [];
    if (lines.length >= MAX_REFERENCE_LINES) return;
    style.referenceLines = [...lines, { kind: "average", dashed: true, ...(metric > 0 && { metric }) }];
  },
  remove(style: WidgetStyle, index: number): void {
    const lines = (style.referenceLines ?? []).filter((_, i) => i !== index);
    if (lines.length > 0) style.referenceLines = lines;
    else delete style.referenceLines;
  },
  move(style: WidgetStyle, index: number, by: -1 | 1): void {
    const lines = [...(style.referenceLines ?? [])];
    const to = index + by;
    if (to < 0 || to >= lines.length) return;
    [lines[index], lines[to]] = [lines[to]!, lines[index]!];
    style.referenceLines = lines;
  },
  update(style: WidgetStyle, index: number, recipe: (line: ReferenceLine) => void): void {
    const line = style.referenceLines?.[index];
    if (line) recipe(line);
  },
  /** A new kind drops a typed value, which meant something else (a constant of 5000 is no percentile). */
  kind(line: ReferenceLine, kind: ReferenceLineKind): void {
    if (line.kind === kind) return;
    line.kind = kind;
    delete line.value;
  },
  value(line: ReferenceLine, value: number | undefined): void {
    if (value === undefined) delete line.value;
    else line.value = value;
  },
  metric(line: ReferenceLine, metric: number): void {
    if (metric === 0) delete line.metric;
    else line.metric = metric;
  },
  label(line: ReferenceLine, text: string): void {
    const label = text.slice(0, MAX_REFERENCE_LABEL);
    if (label === "") delete line.label;
    else line.label = label;
  },
  color(line: ReferenceLine, color: ColorRef): void {
    line.color = color;
  },
  dashed(line: ReferenceLine, dashed: boolean): void {
    if (dashed) line.dashed = true;
    else delete line.dashed;
  },
};

function metricOptions(widget: DataWidget, fields: Field[]): { value: string; label: string }[] {
  const names = widget.query.metrics.map((m) => metricLabel(m, fields.find((f) => f.id === m.fieldId) ?? null));
  if (widget.type === "scatter") return names.slice(0, 2).map((name, i) => ({ value: String(i), label: `${i === 0 ? "X" : "Y"}: ${name}` }));
  return names.map((name, i) => ({ value: String(i), label: name }));
}

// The store keeps untouched lines as the same objects, so an edit changes one index and a move or a removal before the
// end changes more, or shortens the list.
export function referenceLinesShifted(prev: readonly ReferenceLine[], next: readonly ReferenceLine[]): boolean {
  if (next.length < prev.length) return true;
  const changed = prev.filter((line, i) => next[i] !== line).length;
  return next.length > prev.length ? changed > 0 : changed > 1;
}

const NO_LINES: readonly ReferenceLine[] = [];

export function ReferenceLinesSection({ widget, fields }: { widget: DataWidget; fields: Field[] }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const lines = widget.style.referenceLines ?? NO_LINES;
  const full = lines.length >= MAX_REFERENCE_LINES;
  // Cards are keyed by a revision that changes whenever lines shift, however that happened (a button, undo, redo), so a
  // draft typed into one card never lands on another line that now sits at its index.
  const [list, setList] = useState({ lines, revision: 0 });
  let revision = list.revision;
  if (list.lines !== lines) {
    if (referenceLinesShifted(list.lines, lines)) revision += 1;
    setList({ lines, revision });
  }
  return (
    <Section
      title="Reference lines"
      action={
        <button
          type="button"
          className={actionClass}
          disabled={full || widget.query.metrics.length === 0}
          title={full ? `At most ${MAX_REFERENCE_LINES} lines` : undefined}
          onClick={() => updateWidget(widget.id, (w) => referenceLineEdits.add(w.style, w.type === "scatter" && w.query.metrics.length > 1 ? 1 : 0))}
        >
          Add line
        </button>
      }
    >
      {lines.length === 0 && <p className="text-xs leading-snug text-zinc-500">Mark a target, an average or a percentile across the chart.</p>}
      {lines.map((line, i) => (
        <ReferenceLineCard key={`${revision}:${i}`} widget={widget} fields={fields} line={line} index={i} count={lines.length} />
      ))}
    </Section>
  );
}

function ReferenceLineCard({ widget, fields, line, index, count }: {
  widget: DataWidget;
  fields: Field[];
  line: ReferenceLine;
  index: number;
  count: number;
}) {
  const theme = useDocumentStore((s) => s.report.theme);
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const edit = (recipe: (line: ReferenceLine) => void, coalesce?: string) =>
    updateWidget(widget.id, (w) => referenceLineEdits.update(w.style, index, recipe), coalesce);
  const name = `Line ${index + 1}`;
  // Turning a log scale on over a saved constant of 0 or less keeps the value and shows the error (the chart skips it).
  const log = referenceAxisIsLog(widget, line.metric ?? 0);
  const savedValue = JSON.stringify([line.kind, line.value ?? null, log]);
  const [valueText, setValueText] = useSavedDraft(`${widget.id}:ref:${index}`, savedValue, () => (line.value === undefined ? "" : String(line.value)));
  const parsed = parseReferenceValue(line.kind, valueText, log);
  const options = metricOptions(widget, fields);
  const percent = isPercentStacked(widget.type, widget.style);
  const id = `ref-${widget.id}-${index}`;

  const onValue = (text: string) => {
    const result = parseReferenceValue(line.kind, text, log);
    let nextSaved = savedValue;
    if (result.ok) {
      nextSaved = JSON.stringify([line.kind, result.value ?? null, log]);
      if (nextSaved !== savedValue) edit((l) => referenceLineEdits.value(l, result.value), `ref:${index}:value`);
    }
    setValueText(text, nextSaved);
  };

  return (
    <div role="group" aria-label={name} className="flex flex-col gap-2 rounded-md border border-zinc-200 bg-white p-2">
      <div className="flex items-center gap-1">
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-700">{name}</span>
        <MiniButton label={`Move ${name.toLowerCase()} up`} disabled={index === 0} onClick={() => updateWidget(widget.id, (w) => referenceLineEdits.move(w.style, index, -1))}>
          <Icon name="arrowUp" size={14} />
        </MiniButton>
        <MiniButton label={`Move ${name.toLowerCase()} down`} disabled={index === count - 1} onClick={() => updateWidget(widget.id, (w) => referenceLineEdits.move(w.style, index, 1))}>
          <Icon name="arrowDown" size={14} />
        </MiniButton>
        <MiniButton label={`Remove ${name.toLowerCase()}`} danger onClick={() => updateWidget(widget.id, (w) => referenceLineEdits.remove(w.style, index))}>
          <Icon name="x" size={14} />
        </MiniButton>
      </div>
      <Row label="Type">
        <Select
          value={line.kind}
          onChange={(kind) => edit((l) => referenceLineEdits.kind(l, kind))}
          ariaLabel={`${name} type`}
          className="w-[156px]"
          options={KIND_OPTIONS}
        />
      </Row>
      {usesValue(line.kind) && (
        <Row label={line.kind === "percentile" ? "Percentile" : percent ? "Value (%)" : "Value"} htmlFor={`${id}-value`}>
          <div className="flex w-[156px] flex-col items-end gap-1">
            <TextInput
              id={`${id}-value`}
              inputMode="decimal"
              placeholder={line.kind === "percentile" ? String(DEFAULT_PERCENTILE) : "Enter a value"}
              aria-invalid={!parsed.ok || undefined}
              value={valueText}
              onChange={(e) => onValue(e.target.value)}
            />
            {!parsed.ok && (
              <span role="alert" className="text-[11px] text-amber-700">
                {/* A saved value a log scale was turned on over is kept, but the chart can't draw it. */}
                {parsed.issue} {valueText === (line.value === undefined ? "" : String(line.value)) ? "The line isn't drawn." : "Not saved."}
              </span>
            )}
          </div>
        </Row>
      )}
      {line.kind === "constant" && line.value === undefined && parsed.ok && <p className="text-xs leading-snug text-zinc-500">Enter a value to draw the line.</p>}
      {options.length > 1 && (
        <Row label="Metric">
          <Select
            value={String(line.metric ?? 0)}
            onChange={(v) => edit((l) => referenceLineEdits.metric(l, Number(v)))}
            ariaLabel={`${name} metric`}
            className="w-[156px]"
            width={220}
            options={options}
          />
        </Row>
      )}
      <Row label="Label" htmlFor={`${id}-label`}>
        <TextInput
          id={`${id}-label`}
          className="w-[156px]"
          maxLength={MAX_REFERENCE_LABEL}
          placeholder={referenceLineName({ ...line, label: undefined }) || "Value only"}
          value={line.label ?? ""}
          onChange={(e) => {
            const text = e.target.value;
            edit((l) => referenceLineEdits.label(l, text), `ref:${index}:label`);
          }}
        />
      </Row>
      <ColorField
        label={`${name} colour`}
        value={line.color ?? "mutedText"}
        theme={theme}
        tokens={LINE_TOKENS}
        onChange={(ref, coalesce) => edit((l) => referenceLineEdits.color(l, ref), coalesce ? `ref:${index}:color` : undefined)}
      />
      <ToggleRow label="Dashed" checked={Boolean(line.dashed)} onChange={(v) => edit((l) => referenceLineEdits.dashed(l, v))} />
    </div>
  );
}
