import { comboSeriesOf } from "../../../document/chartStyle";
import { useDocumentStore } from "../../../document/store";
import type { ComboSeries, DataWidget, Field, WidgetStyle } from "../../../document/types";
import { metricLabel } from "../../../widgets/format";
import { Section, Segmented } from "../controls";

// Earlier metrics without an entry get an empty one (their defaults), so the list stays aligned with the metrics.
export function setComboSeries(style: WidgetStyle, index: number, patch: ComboSeries): void {
  // Picking the setting already in effect changes nothing, so it records no undo step.
  const current = comboSeriesOf(style, index);
  if ((patch.type === undefined || patch.type === current.type) && (patch.axis === undefined || patch.axis === current.axis)) return;
  const list: ComboSeries[] = [...(style.comboSeries ?? [])];
  while (list.length <= index) list.push({});
  list[index] = { ...comboSeriesOf(style, index), ...patch };
  style.comboSeries = list;
}

export function ComboSeriesSection({ widget, fields }: { widget: DataWidget; fields: Field[] }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const metrics = widget.query.metrics;
  if (metrics.length === 0) return null;
  return (
    <Section title="Series">
      {metrics.map((m, i) => {
        const field = fields.find((f) => f.id === m.fieldId) ?? null;
        const name = metricLabel(m, field);
        const current = comboSeriesOf(widget.style, i);
        const set = (patch: ComboSeries) => updateWidget(widget.id, (w) => setComboSeries(w.style, i, patch));
        return (
          <div key={i} role="group" aria-label={`Metric ${i + 1}: ${name}`} className="flex flex-col gap-1.5">
            <div className="truncate text-[12px] font-medium text-zinc-700" title={name}>
              {name}
            </div>
            <div className="flex gap-1.5">
              <div className="flex-1">
                <Segmented<"bar" | "line">
                  ariaLabel={`Metric ${i + 1} drawn as`}
                  value={current.type}
                  onChange={(type) => set({ type })}
                  options={[
                    { value: "bar", label: "Bars" },
                    { value: "line", label: "Line" },
                  ]}
                />
              </div>
              <div className="flex-1">
                <Segmented<"left" | "right">
                  ariaLabel={`Metric ${i + 1} axis`}
                  value={current.axis}
                  onChange={(axis) => set({ axis })}
                  options={[
                    { value: "left", label: "Left" },
                    { value: "right", label: "Right" },
                  ]}
                />
              </div>
            </div>
          </div>
        );
      })}
    </Section>
  );
}
