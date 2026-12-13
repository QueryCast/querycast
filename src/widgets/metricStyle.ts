// Called inside the same document update as the slot edit, so the edit and its style fix-up are one undo step.
import { comboSeriesOf } from "../document/chartStyle";
import type { DataWidget, ReferenceLine } from "../document/types";

/** `remap(oldIndex)` gives a metric's new index, or null when it was removed. */
function remapMetrics(widget: DataWidget, metricCountBefore: number, remap: (index: number) => number | null): void {
  const style = widget.style;
  if (widget.type === "combo" && metricCountBefore > 0) {
    // Defaults depend on the position (the first metric is bars), so each metric keeps the look it had, made explicit.
    const resolved = Array.from({ length: metricCountBefore }, (_, i) => comboSeriesOf(style, i));
    const next: typeof resolved = [];
    resolved.forEach((entry, i) => {
      const to = remap(i);
      if (to !== null) next[to] = entry;
    });
    const changed = next.some((entry, i) => {
      const fallback = comboSeriesOf({}, i);
      return entry.type !== fallback.type || entry.axis !== fallback.axis;
    });
    if (changed) style.comboSeries = next;
    else delete style.comboSeries;
  }
  if (style.referenceLines) {
    style.referenceLines = style.referenceLines.flatMap((line) => {
      const to = remap(line.metric ?? 0);
      // A line follows its metric; on a scatter it can only measure X or Y, so a metric moved into Size takes it away.
      if (to === null || (widget.type === "scatter" && to >= 2)) return [];
      const moved: ReferenceLine = { ...line, metric: to };
      if (to === 0) delete moved.metric;
      return [moved];
    });
    if (style.referenceLines.length === 0) delete style.referenceLines;
  }
}

export function removeMetricStyle(widget: DataWidget, index: number, metricCountBefore: number): void {
  remapMetrics(widget, metricCountBefore, (i) => (i === index ? null : i > index ? i - 1 : i));
}

export function moveMetricStyle(widget: DataWidget, from: number, to: number, metricCountBefore: number): void {
  if (from === to) return;
  remapMetrics(widget, metricCountBefore, (i) => {
    if (i === from) return to;
    if (from < to && i > from && i <= to) return i - 1;
    if (from > to && i >= to && i < from) return i + 1;
    return i;
  });
}
