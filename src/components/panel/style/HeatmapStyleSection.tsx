import { useDocumentStore } from "../../../document/store";
import type { DataWidget, HeatmapScale } from "../../../document/types";
import { DEFAULT_HEATMAP_AXIS_LIMIT } from "../../../query/heatmapQuery";
import { Row, Section, Segmented, ToggleRow } from "../controls";
import { ColumnLimitRow } from "./ColumnLimitRow";

const MAX_Y_VALUES = 200;

export function HeatmapStyleSection({ widget }: { widget: DataWidget }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const scale = widget.style.heatmapScale ?? "sequential";
  return (
    <Section title="Heatmap">
      <Row label="Colour scale" stacked>
        <Segmented<HeatmapScale>
          ariaLabel="Colour scale"
          value={scale}
          onChange={(next) =>
            updateWidget(widget.id, (w) => {
              if (next === "sequential") delete w.style.heatmapScale;
              else w.style.heatmapScale = next;
            })
          }
          options={[
            { value: "sequential", label: "Sequential", title: "Light to the accent colour" },
            { value: "diverging", label: "Diverging", title: "Negative through neutral to positive, centred on zero" },
          ]}
        />
      </Row>
      <ToggleRow
        label="Colour key"
        checked={widget.style.showLegend === true}
        onChange={(on) => updateWidget(widget.id, (w) => void (w.style.showLegend = on))}
      />
      <ColumnLimitRow
        widget={widget}
        label="Y axis values"
        id={`heatmap-y-limit-${widget.id}`}
        max={MAX_Y_VALUES}
        placeholder={DEFAULT_HEATMAP_AXIS_LIMIT}
      />
    </Section>
  );
}
