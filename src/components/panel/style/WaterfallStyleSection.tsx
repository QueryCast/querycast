import { useDocumentStore } from "../../../document/store";
import type { DataWidget, WidgetStyle } from "../../../document/types";
import { Section, ToggleRow } from "../controls";

/** The style change for the Total bar toggle: absent means shown, so turning it on removes the key. */
export function setWaterfallTotal(style: WidgetStyle, show: boolean): void {
  if (show) delete style.waterfallTotal;
  else style.waterfallTotal = false;
}

export function WaterfallStyleSection({ widget }: { widget: DataWidget }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  return (
    <Section title="Waterfall">
      <ToggleRow
        label="Total bar"
        checked={widget.style.waterfallTotal !== false}
        onChange={(v) => updateWidget(widget.id, (w) => setWaterfallTotal(w.style, v))}
      />
    </Section>
  );
}
