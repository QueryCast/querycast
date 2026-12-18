import type { ComponentType } from "react";
import type { NumericRange, ScalarValue } from "../../document/types";
import type { ChartRendererProps } from "../types";
import { EChart, type ChartOption, type EChartClickEvent, type EChartContextMenuEvent } from "./EChart";
import { EmptyState } from "./EmptyState";

export type ChartHit = {
  category: ScalarValue;
  second?: ScalarValue;
  breakdown?: ScalarValue;
  range?: NumericRange;
};

export type ChartModel = {
  option: ChartOption;
  empty?: boolean;
  note?: string | null;
  /** null when the element is not a data element (a total bar, "Others"). */
  hitTest?: (event: { dataIndex: number; seriesIndex: number; data?: unknown }) => ChartHit | null;
};

export type ChartModelBuilder = (props: ChartRendererProps) => ChartModel;

const NOTE_HEIGHT = 22;
const NOOP = () => {};

export function createModelRenderer(build: ChartModelBuilder, displayName: string): ComponentType<ChartRendererProps> {
  const Renderer = function ModelRenderer(props: ChartRendererProps) {
    const {
      widget,
      result,
      comparison,
      totals,
      rowCount,
      sparkline,
      comparisonStatus,
      sparklineMeta,
      dimensionFields,
      metricFields,
      metricLabels,
      theme,
      calendar,
      selectedValues,
      selectedRange,
      sort,
      page,
      width,
      height,
      onElementClick,
      onElementRangeClick,
      onElementContextMenu,
      onElementRangeContextMenu,
    } = props;
    const clickable = Boolean(onElementClick || onElementRangeClick);
    const menu = Boolean(onElementContextMenu || onElementRangeContextMenu);
    // Measure the note first, so the chart gets the height that is left.
    const buildProps: ChartRendererProps = {
      widget,
      result,
      comparison,
      totals,
      rowCount,
      sparkline,
      comparisonStatus,
      sparklineMeta,
      dimensionFields,
      metricFields,
      metricLabels,
      theme,
      calendar,
      selectedValues,
      selectedRange,
      sort,
      page,
      width,
      height,
      onElementClick: onElementClick ? NOOP : undefined,
      onElementRangeClick: onElementRangeClick ? NOOP : undefined,
      onElementContextMenu: onElementContextMenu ? NOOP : undefined,
      onElementRangeContextMenu: onElementRangeContextMenu ? NOOP : undefined,
    };
    const draft = build(buildProps);
    const model = Boolean(draft.note) && height > NOTE_HEIGHT * 3 ? build({ ...buildProps, height: height - NOTE_HEIGHT }) : draft;
    const showNote = Boolean(model.note) && height > NOTE_HEIGHT * 3;
    const chartHeight = showNote ? height - NOTE_HEIGHT : height;

    const handleClick = (ev: EChartClickEvent) => {
      const hit = model.hitTest?.(ev);
      if (!hit) return;
      if (hit.range) {
        onElementRangeClick?.(hit.range);
        return;
      }
      if (onElementClick) onElementClick(hit.category, ev.additive, hit.second);
    };
    const handleContextMenu = (ev: EChartContextMenuEvent): boolean => {
      const hit = model.hitTest?.({ dataIndex: ev.dataIndex, seriesIndex: ev.seriesIndex ?? 0, data: ev.data });
      if (!hit) return false;
      if (hit.range) {
        if (!onElementRangeContextMenu) return false;
        onElementRangeContextMenu(hit.range, ev.clientX, ev.clientY, hit.breakdown);
        return true;
      }
      if (!onElementContextMenu) return false;
      onElementContextMenu(hit.category, ev.clientX, ev.clientY, hit.breakdown ?? hit.second);
      return true;
    };

    // An empty model's note says why (every treemap tile had a zero or negative size), instead of a bare "No data".
    if (model.empty) return <EmptyState width={width} height={height} theme={theme} message={model.note ?? undefined} />;
    return (
      <div style={{ width, height, display: "flex", flexDirection: "column" }}>
        <EChart
          option={model.option}
          width={width}
          height={chartHeight}
          type={widget.type}
          onClick={clickable && model.hitTest ? handleClick : undefined}
          onContextMenu={menu && model.hitTest ? handleContextMenu : undefined}
        />
        {showNote && (
          <div
            role="note"
            title={model.note ?? undefined}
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
            {model.note}
          </div>
        )}
      </div>
    );
  };
  Renderer.displayName = displayName;
  return Renderer;
}
