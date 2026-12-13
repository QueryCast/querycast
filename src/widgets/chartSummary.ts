import { formatDimensionValue, formatMetricValue, resolveMetricFormat } from "./format";
import { widgetTypeLabel } from "./meta";
import type { ChartRendererProps } from "./types";

const MAX_ROWS = 10;

type SummaryInput = Pick<ChartRendererProps, "widget" | "result" | "dimensionFields" | "metricFields" | "metricLabels" | "calendar">;

/** The text alternative for a drawn chart: its type, then the first rows of its data, formatted as the chart shows them. */
export function chartSummary({ widget, result, dimensionFields, metricFields, metricLabels, calendar }: SummaryInput): string {
  const { dimensions, metrics } = widget.query;
  const dimCols = dimensions.map((_, i) => result.columns.indexOf(`d${i}`));
  const metricCols = metrics.map((_, i) => result.columns.indexOf(`m${i}`));
  const otherCol = result.columns.indexOf("other");
  const formats = metrics.map((m, i) => resolveMetricFormat(m, metricFields[i] ?? null, widget.style));
  const rows = result.rows.slice(0, MAX_ROWS).map((row) => {
    const other = otherCol >= 0 && row[otherCol] === true;
    const label = dimCols
      .map((col, i) => {
        const value = row[col];
        if (value === null) return other && i === dimCols.length - 1 ? (widget.type === "pie" ? "Other" : "Others") : "(blank)";
        return formatDimensionValue(value, dimensionFields[i] ?? null, dimensions[i]?.granularity, calendar?.fiscalYearStartMonth);
      })
      .join(", ");
    const values = metricCols.map((col, i) => formatMetricValue(row[col], metricFields[i] ?? null, formats[i]!));
    const text = values.length === 1 ? values[0]! : values.map((v, i) => `${metricLabels[i]} ${v}`).join(", ");
    return label ? `${label}: ${text}` : text;
  });
  const more = result.rows.length - rows.length;
  const data = rows.length ? rows.join("; ") + (more > 0 ? `; and ${more} more` : "") : "No data";
  return `${widgetTypeLabel(widget.type)}. ${data}.`;
}
