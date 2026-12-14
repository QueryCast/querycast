import { useDocumentStore } from "../../document/store";
import type { ColorRef, ColumnHeatmap, DataWidget, Field } from "../../document/types";
import { metricColumnId } from "../../widgets/charts/conditionalFormatting";
import { metricLabel } from "../../widgets/format";
import { ColorField } from "./ColorField";
import { Section, TextInput } from "./controls";

const TWO_STOP: Pick<ColumnHeatmap, "low" | "high"> = { low: "surface", high: "accent" };
const THREE_STOP: Pick<ColumnHeatmap, "low" | "mid" | "high"> = { low: "negative", mid: "surface", high: "positive" };
const SCALE_TOKENS = ["surface", "background", "accent", "text", "positive", "negative", "warning"] as const;
const selectClass = "h-7 w-full rounded-md border border-zinc-200 bg-white px-2 text-[13px]";

export function HeatmapSection({ widget, fields }: { widget: DataWidget; fields: Field[] }) {
  const theme = useDocumentStore((s) => s.report.theme);
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const heatmaps = widget.style.heatmaps ?? [];
  const save = (next: ColumnHeatmap[], coalesce?: string) => updateWidget(widget.id, (w) => {
    if (next.length) w.style.heatmaps = next;
    else delete w.style.heatmaps;
  }, coalesce);

  const columns = widget.query.metrics.map((metric, i) => {
    const { fieldId, agg } = metric;
    const occurrence = widget.query.metrics.slice(0, i).filter((m) => m.fieldId === fieldId && m.agg === agg).length;
    const id = `m${i}`;
    return {
      id,
      label: metricLabel(metric, fields.find((f) => f.id === fieldId) ?? null),
      field: { fieldId, agg },
      occurrence,
      heatmap: heatmaps.find((h) => metricColumnId(h.field, h.occurrence, widget.query) === id),
    };
  });
  if (columns.length === 0) return null;

  return (
    <Section title="Heatmap">
      {columns.map(({ id, label, field, occurrence, heatmap }) => {
        const replace = (next: ColumnHeatmap | undefined, coalesce?: string) => save(
          next
            ? heatmap ? heatmaps.map((h) => (h === heatmap ? next : h)) : [...heatmaps, next]
            : heatmaps.filter((h) => h !== heatmap),
          coalesce ? `heatmap:${id}:${coalesce}` : undefined,
        );
        const setColor = (key: "low" | "mid" | "high", ref: ColorRef, coalesce?: boolean) => {
          if (heatmap) replace({ ...heatmap, [key]: ref }, coalesce ? key : undefined);
        };
        return (
          <div key={id} role="group" aria-label={`Heatmap: ${label}`} className="flex flex-col gap-2">
            <label className="flex items-center gap-2 text-[13px] text-zinc-700">
              <input
                type="checkbox"
                checked={heatmap !== undefined}
                onChange={(e) => replace(e.target.checked
                  ? { field, ...(occurrence > 0 && { occurrence }), ...TWO_STOP }
                  : undefined)}
              />
              {label}
            </label>
            {heatmap && (
              <div className="flex flex-col gap-2 rounded-md border border-zinc-200 p-2">
                <select
                  aria-label="Scale"
                  className={selectClass}
                  value={heatmap.mid === undefined ? "two" : "three"}
                  onChange={(e) => {
                    const { mid: _mid, midValue: _midValue, ...rest } = heatmap;
                    replace(e.target.value === "three" ? { ...rest, ...THREE_STOP } : { ...rest, ...TWO_STOP });
                  }}
                >
                  <option value="two">Two colours</option>
                  <option value="three">Three colours (diverging)</option>
                </select>
                <ColorField label="Low colour" value={heatmap.low} theme={theme} tokens={SCALE_TOKENS}
                  onChange={(ref, coalesce) => setColor("low", ref, coalesce)} />
                {heatmap.mid !== undefined && (
                  <>
                    <ColorField label="Middle colour" value={heatmap.mid} theme={theme} tokens={SCALE_TOKENS}
                      onChange={(ref, coalesce) => setColor("mid", ref, coalesce)} />
                    <TextInput
                      aria-label="Middle value"
                      type="number"
                      step="any"
                      placeholder="Middle of range"
                      value={heatmap.midValue ?? ""}
                      onChange={(e) => {
                        const { midValue: _midValue, ...rest } = heatmap;
                        replace(Number.isFinite(e.target.valueAsNumber)
                          ? { ...rest, midValue: e.target.valueAsNumber }
                          : rest, "midValue");
                      }}
                    />
                  </>
                )}
                <ColorField label="High colour" value={heatmap.high} theme={theme} tokens={SCALE_TOKENS}
                  onChange={(ref, coalesce) => setColor("high", ref, coalesce)} />
              </div>
            )}
          </div>
        );
      })}
    </Section>
  );
}
