import { chartData, type ChartDataInput } from "./chartData";
import { widgetTypeLabel } from "./meta";

const MAX_ROWS = 10;

const list = (labels: string[]) => (labels.length < 3 ? labels.join(" and ") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`);

/** The text alternative for a drawn chart: what it plots, then its first rows, formatted as the chart shows them. */
export function chartSummary(input: ChartDataInput): string {
  const { columns, rows, totalRows } = chartData(input, MAX_ROWS);
  // Label columns come first; a chart without metrics (a histogram or box plot) reads every value column.
  const firstValue = columns.findIndex((c) => c.numeric);
  const dimCount = firstValue < 0 ? columns.length : firstValue;
  const metricCount = input.widget.query.metrics.length || columns.length - dimCount;
  const dimLabels = columns.slice(0, dimCount).map((c) => c.label);
  const metricLabels = columns.slice(dimCount, dimCount + metricCount).map((c) => c.label);
  const what = `${widgetTypeLabel(input.widget.type)} of ${list(metricLabels)}${dimLabels.length ? ` by ${list(dimLabels)}` : ""}`;
  const shown = rows.map(({ cells }) => {
    const label = cells.slice(0, dimCount).join(", ");
    const values = cells.slice(dimCount);
    const named = values.flatMap((v, i) => (v ? [`${columns[dimCount + i]!.label} ${v}`] : []));
    const text = (values.length === 1 ? values[0] : named.join(", ")) || "no value";
    return label ? `${label}: ${text}` : text;
  });
  const more = totalRows - shown.length;
  const data = shown.length ? shown.join("; ") + (more > 0 ? `; and ${more} more` : "") : "No data";
  return `${what}. ${data}.`;
}
