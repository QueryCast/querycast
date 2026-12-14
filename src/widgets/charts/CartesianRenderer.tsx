import type { ChartRendererProps } from "../types";
import { ComparisonNote } from "./ComparisonNote";
import { EChart, type EChartClickEvent, type EChartContextMenuEvent } from "./EChart";
import { EmptyState } from "./EmptyState";
import { buildComboModel } from "./combo";
import { buildBarModel, buildLineModel, type CartesianChartModel, type CartesianChartType, type CartesianModelProps } from "./options";

const NOTE_HEIGHT = 22;

/** An area chart is a line chart filled to the axis, so it shares the line model. */
const BUILDERS: Record<CartesianChartType, (props: CartesianModelProps) => CartesianChartModel> = {
  bar: buildBarModel,
  line: buildLineModel,
  area: buildLineModel,
  combo: buildComboModel,
};

export function CartesianRenderer({
  kind,
  widget,
  result,
  comparison,
  comparisonStatus,
  dimensionFields,
  metricFields,
  metricLabels,
  theme,
  calendar,
  namedPeriods,
  selectedValues,
  onElementClick,
  onElementContextMenu,
  width,
  height,
}: ChartRendererProps & { kind: CartesianChartType }) {
  const hasDimension = widget.query.dimensions.length > 0;
  const clickable = Boolean(onElementClick && hasDimension);
  const contextMenuEnabled = Boolean(onElementContextMenu && hasDimension);
  // Line and area charts take a right-click anywhere on the plot (their points are small targets).
  const lineContextMenuEnabled = (kind === "line" || kind === "area") && contextMenuEnabled;
  const model = BUILDERS[kind]({
    widget,
    result,
    comparison,
    comparisonStatus,
    dimensionFields,
    metricFields,
    metricLabels,
    theme,
    calendar,
    namedPeriods,
    selectedValues,
    clickable,
    contextMenuEnabled: lineContextMenuEnabled,
    width,
    height,
  });
  const { option, categoryAxis, categoryCount, hitTest } = model;
  // A note (values a log scale or a trend left out) takes a line under the chart, when the card has room for it. The
  // option is built once, for the full height: its grid is relative, so it fits the chart 22 px shorter.
  const note = model.note && height > NOTE_HEIGHT * 3 ? model.note : null;
  const chartHeight = note ? height - NOTE_HEIGHT : height;

  const handleClick = (ev: EChartClickEvent) => {
    const hit = hitTest(ev.dataIndex);
    if (hit) onElementClick?.(hit.category, ev.additive);
  };

  const handleContextMenu = (ev: EChartContextMenuEvent): boolean => {
    if (!onElementContextMenu) return false;
    const hit = hitTest(ev.dataIndex, ev.seriesIndex);
    if (!hit) return false;
    onElementContextMenu(hit.category, ev.clientX, ev.clientY, hit.breakdown);
    return true;
  };

  if (result.rows.length === 0 || widget.query.metrics.length === 0) {
    return <EmptyState width={width} height={height} theme={theme} />;
  }

  return (
    <ComparisonNote status={comparisonStatus} requested={widget.comparison !== undefined} theme={theme} width={width} height={height}>
      <EChart
        option={option}
        width={width}
        height={chartHeight}
        type={widget.type}
        onClick={clickable ? handleClick : undefined}
        onContextMenu={contextMenuEnabled ? handleContextMenu : undefined}
        plotClickAxis={clickable ? categoryAxis : undefined}
        plotContextMenuAxis={lineContextMenuEnabled ? categoryAxis : undefined}
        plotCategoryCount={categoryCount}
      />
      {note && (
        <div
          role="note"
          title={note}
          data-testid="chart-options-note"
          style={{
            height: NOTE_HEIGHT,
            lineHeight: `${NOTE_HEIGHT}px`,
            padding: "0 8px",
            fontSize: 11,
            color: theme.mutedText,
            fontFamily: theme.fontFamily,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {note}
        </div>
      )}
    </ComparisonNote>
  );
}
