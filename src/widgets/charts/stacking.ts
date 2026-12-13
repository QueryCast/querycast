// The renderers and the Style tab (log scale switch, axis range) share this one answer, so an imported style can't
// make them disagree.
import type { QuerySpec, WidgetStyle, WidgetType } from "../../document/types";
import { hasBreakdown } from "../../query/sql";
import { isBarStacked, isLineStacked } from "./breakdown";

export function isPercentStacked(type: WidgetType, style: WidgetStyle): boolean {
  return type === "area" && Boolean(style.percentStacked);
}

// Charts only stack with more than one series, so a saved `stacked` on a one-series chart can't disable its log scale.
// Combo and scatter charts never stack, whatever the style says.
export function isChartStacked(widget: { type: WidgetType; style: WidgetStyle; query: QuerySpec }): boolean {
  const { type, style } = widget;
  const breakdown = hasBreakdown(type, widget.query);
  const metricCount = widget.query.metrics.length;
  switch (type) {
    case "bar":
      return isBarStacked(style, breakdown, metricCount);
    case "line":
      return isLineStacked(style, breakdown, metricCount);
    case "area":
      return isLineStacked(style, breakdown, metricCount) || isPercentStacked(type, style);
    default:
      return false;
  }
}
