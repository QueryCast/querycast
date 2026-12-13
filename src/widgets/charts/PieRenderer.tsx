import type { ChartRendererProps } from "../types";
import { EChart, type EChartClickEvent, type EChartContextMenuEvent } from "./EChart";
import { EmptyState } from "./EmptyState";
import { buildPieOption, preparePieSlices } from "./options";

const NOOP = () => {};

export function PieRenderer(props: ChartRendererProps) {
  const {
    widget,
    result,
    dimensionFields,
    metricFields,
    metricLabels,
    theme,
    calendar,
    selectedValues,
    onElementClick,
    onElementContextMenu,
    width,
    height,
  } = props;

  const dimCount = widget.query.dimensions.length;
  const clickable = Boolean(onElementClick && dimCount > 0);
  const contextMenuEnabled = Boolean(onElementContextMenu && dimCount > 0);

  const rendererProps: ChartRendererProps = {
    widget,
    result,
    dimensionFields,
    metricFields,
    metricLabels,
    theme,
    calendar,
    selectedValues,
    onElementClick: clickable ? NOOP : undefined,
    width,
    height,
  };
  const slices = preparePieSlices(rendererProps);
  const option = buildPieOption(rendererProps);

  const handleClick = (ev: EChartClickEvent) => {
    if (!onElementClick || dimCount === 0) return;
    const slice = slices[ev.dataIndex];
    if (!slice || slice.isOther) return;
    onElementClick(slice.rawValue, ev.additive);
  };

  const handleContextMenu = (ev: EChartContextMenuEvent): boolean => {
    if (!onElementContextMenu || dimCount === 0) return false;
    const slice = slices[ev.dataIndex];
    if (!slice || slice.isOther) return false;
    onElementContextMenu(slice.rawValue, ev.clientX, ev.clientY);
    return true;
  };

  if (slices.length === 0 || widget.query.metrics.length === 0) {
    return <EmptyState width={width} height={height} theme={theme} />;
  }

  return (
    <EChart
      option={option}
      width={width}
      height={height}
      type={widget.type}
      onClick={clickable ? handleClick : undefined}
      onContextMenu={contextMenuEnabled ? handleContextMenu : undefined}
    />
  );
}
