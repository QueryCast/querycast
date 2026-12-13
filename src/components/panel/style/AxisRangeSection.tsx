import { axisRangeIssue } from "../../../document/chartStyle";
import { useDocumentStore } from "../../../document/store";
import type { DataWidget, WidgetStyle } from "../../../document/types";
import { canUseLogScale } from "../../../widgets/charts/chartOptions";
import { comboAxes } from "../../../widgets/charts/combo";
import { isChartStacked, isPercentStacked } from "../../../widgets/charts/stacking";
import { chartMeta, isChartType } from "../../../widgets/meta";
import { Row, Section, TextInput } from "../controls";
import { parseNumberText, useSavedDraft } from "./useSavedDraft";

type RangeKeys = { min: "axisMin" | "axisMin2"; max: "axisMax" | "axisMax2" };
export type AxisSlot = RangeKeys & { label: string; log: boolean };

const PRIMARY: RangeKeys = { min: "axisMin", max: "axisMax" };
const SECONDARY: RangeKeys = { min: "axisMin2", max: "axisMax2" };

export function axisSlotsFor(widget: DataWidget): AxisSlot[] {
  const { type, style } = widget;
  const log = Boolean(style.logScale);
  if (type === "scatter") return [{ ...PRIMARY, label: "Y axis", log }, { ...SECONDARY, label: "X axis", log: false }];
  if (type === "combo") {
    const axes = comboAxes(style, widget.query.metrics);
    return [
      ...(axes.left.used ? [{ ...PRIMARY, label: "Left axis", log }] : []),
      ...(axes.right.used ? [{ ...SECONDARY, label: "Right axis", log }] : []),
    ];
  }
  if (!isChartType(type) || !chartMeta(type).valueAxes) return [];
  // A stacked chart can't be logarithmic, so its log switch is off whatever is saved.
  return [{ ...PRIMARY, label: type === "bar" && style.horizontal ? "X axis" : "Y axis", log: log && canUseLogScale(isChartStacked(widget)) }];
}

export type AxisDraft = { min: string; max: string };

export const axisDraftOf = (style: WidgetStyle, keys: RangeKeys): AxisDraft => ({
  min: style[keys.min] === undefined ? "" : String(style[keys.min]),
  max: style[keys.max] === undefined ? "" : String(style[keys.max]),
});

// Mirrors the report validator (min below max); on a log axis both ends must also be above 0.
export function parseAxisDraft(draft: AxisDraft, log: boolean): { ok: true; min?: number; max?: number } | { ok: false; issue: string } {
  const min = parseNumberText(draft.min);
  const max = parseNumberText(draft.max);
  if (min === null) return { ok: false, issue: "Min must be a number." };
  if (max === null) return { ok: false, issue: "Max must be a number." };
  const issue = axisRangeIssue(min, max, log);
  if (issue) return { ok: false, issue };
  return { ok: true, ...(min !== undefined && { min }), ...(max !== undefined && { max }) };
}

export function applyAxisRangeEdit(style: WidgetStyle, keys: RangeKeys, range: { min?: number; max?: number }): void {
  if (range.min === undefined) delete style[keys.min];
  else style[keys.min] = range.min;
  if (range.max === undefined) delete style[keys.max];
  else style[keys.max] = range.max;
}

// Typing is coalesced into one undo step per box.
export function AxisRangeSection({ widget }: { widget: DataWidget }) {
  const slots = axisSlotsFor(widget);
  const percent = isPercentStacked(widget.type, widget.style);
  if (slots.length === 0) return null;
  return (
    <Section title="Axes">
      {percent ? (
        <p role="note" className="text-xs leading-snug text-zinc-500">
          A 100% stacked chart always shows 0–100%.
        </p>
      ) : (
        slots.map((slot) => <AxisRangeRows key={slot.min} widget={widget} slot={slot} />)
      )}
    </Section>
  );
}

function AxisRangeRows({ widget, slot }: { widget: DataWidget; slot: AxisSlot }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const style = widget.style;
  const savedKey = JSON.stringify([style[slot.min], style[slot.max], slot.log]);
  const [draft, setDraft] = useSavedDraft<AxisDraft>(`${widget.id}:${slot.min}`, savedKey, () => axisDraftOf(style, slot));
  const parsed = parseAxisDraft(draft, slot.log);
  const id = `${widget.id}-${slot.min}`;

  const edit = (next: AxisDraft, end: "min" | "max") => {
    const result = parseAxisDraft(next, slot.log);
    let nextSaved = savedKey;
    if (result.ok) {
      nextSaved = JSON.stringify([result.min, result.max, slot.log]);
      if (nextSaved !== savedKey) updateWidget(widget.id, (w) => applyAxisRangeEdit(w.style, slot, result), `axis:${slot.min}:${end}`);
    }
    setDraft(next, nextSaved);
  };

  return (
    <div role="group" aria-label={slot.label} className="flex flex-col gap-1.5">
      <Row label={`${slot.label} min`} htmlFor={`${id}-min`}>
        <TextInput
          id={`${id}-min`}
          className="w-[156px]"
          inputMode="decimal"
          placeholder="Auto"
          aria-invalid={!parsed.ok || undefined}
          value={draft.min}
          onChange={(e) => edit({ ...draft, min: e.target.value }, "min")}
        />
      </Row>
      <Row label={`${slot.label} max`} htmlFor={`${id}-max`}>
        <TextInput
          id={`${id}-max`}
          className="w-[156px]"
          inputMode="decimal"
          placeholder="Auto"
          aria-invalid={!parsed.ok || undefined}
          value={draft.max}
          onChange={(e) => edit({ ...draft, max: e.target.value }, "max")}
        />
      </Row>
      {!parsed.ok && (
        <p role="alert" className="text-xs leading-snug text-amber-700">
          {parsed.issue} Not saved until fixed.
        </p>
      )}
    </div>
  );
}
