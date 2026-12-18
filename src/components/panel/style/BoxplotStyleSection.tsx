import { useDocumentStore } from "../../../document/store";
import type { DataWidget, WidgetStyle } from "../../../document/types";
import { Section, ToggleRow } from "../controls";

/** Absent uses the source's default (on for local sources, off for live sources), so matching it removes the key. */
export function setBoxplotOutliers(style: WidgetStyle, show: boolean, defaultOn = true): void {
  if (show === defaultOn) delete style.boxplotOutliers;
  else style.boxplotOutliers = show;
}

export function BoxplotStyleSection({ widget, live = false }: { widget: DataWidget; live?: boolean }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const s = widget.style;
  const defaultOutliers = !live;
  return (
    <Section title="Box plot">
      <ToggleRow
        label="Horizontal"
        checked={Boolean(s.horizontal)}
        onChange={(v) =>
          updateWidget(widget.id, (w) => {
            if (v) w.style.horizontal = true;
            else delete w.style.horizontal;
          })
        }
      />
      <ToggleRow
        label="Show outliers"
        checked={s.boxplotOutliers ?? defaultOutliers}
        onChange={(v) => updateWidget(widget.id, (w) => setBoxplotOutliers(w.style, v, defaultOutliers))}
      />
      <p role="note" className="text-xs leading-snug text-zinc-500">
        {live
          ? "Off by default on live sources to avoid extra table scans; on draws points beyond 1.5×IQR separately."
          : "Points beyond 1.5×IQR from the quartiles are drawn separately; off extends whiskers to min and max."}
      </p>
    </Section>
  );
}
