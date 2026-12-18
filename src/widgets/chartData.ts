import type { ScalarValue } from "../document/types";
import { COMPARISON_SERIES_SUFFIX } from "../query/comparisonSpec";
import { hasBreakdown, PIE_OTHER_COLUMN } from "../query/sql";
import { alignComparison, comparisonDateAlignment, seriesKey } from "./charts/comparison";
import { labelMetrics } from "./charts/options";
import { dimensionLabel, formatDimensionValue, formatMetricValue, resolveMetricFormat } from "./format";
import { chartMeta, isChartType } from "./meta";
import type { ChartRendererProps } from "./types";

export type ChartDataColumn = { label: string; numeric: boolean };

export type ChartDataRow = {
  cells: string[];
  /** The values the chart's element menu acts on, exactly as in the result. Absent on an "Other" slice, which has none. */
  element?: { value: ScalarValue; second?: ScalarValue };
};

export type ChartData = { columns: ChartDataColumn[]; rows: ChartDataRow[]; totalRows: number };

export type ChartDataInput = Pick<
  ChartRendererProps,
  "widget" | "result" | "comparison" | "comparisonStatus" | "dimensionFields" | "metricFields" | "metricLabels" | "calendar"
>;

const scalarKey = (value: unknown) => `${typeof value}:${String(value)}`;

/**
 * The rows a drawn chart shows as a table: one column per dimension and metric, then one per comparison series, under
 * the chart's own labels and formatted as the chart formats them.
 */
export function chartData(input: ChartDataInput, limit?: number): ChartData {
  const { widget, result, dimensionFields, metricFields, calendar } = input;
  const { dimensions, metrics } = widget.query;
  const dimCols = dimensions.map((_, i) => result.columns.indexOf(`d${i}`));
  const metricCols = metrics.map((_, i) => result.columns.indexOf(`m${i}`));
  const otherCol = result.columns.indexOf(PIE_OTHER_COLUMN);
  const formats = metrics.map((m, i) => resolveMetricFormat(m, metricFields[i] ?? null, widget.style));
  const labels = labelMetrics(metrics, metricFields, input.metricLabels);
  const slice = limit === undefined ? result.rows : result.rows.slice(0, limit);
  const previous = comparisonValues(input, slice);
  const suffix = widget.comparison ? COMPARISON_SERIES_SUFFIX[widget.comparison] : "";
  const metricCell = (value: unknown, i: number) => formatMetricValue(value, metricFields[i] ?? null, formats[i]!);
  const twoDimensions = hasBreakdown(widget.type, widget.query) || (isChartType(widget.type) && chartMeta(widget.type).cellFilter === true);

  const columns: ChartDataColumn[] = [
    ...dimensions.map((d, i) => ({ label: dimensionLabel(d, dimensionFields[i] ?? null), numeric: false })),
    ...labels.map((label) => ({ label, numeric: true })),
    ...(previous ? labels.map((label) => ({ label: `${label} (${suffix})`, numeric: true })) : []),
  ];
  const rows = slice.map((row, r): ChartDataRow => {
    // The last dimension of a grouped remainder is null: the pie's "Other" slice, or a breakdown's "Others" series.
    const other = otherCol >= 0 && row[otherCol] === true;
    const dims = dimCols.map((col, i) => {
      const value = row[col];
      if (value === null) return other && i === dimCols.length - 1 ? (widget.type === "pie" ? "Other" : "Others") : "(blank)";
      return formatDimensionValue(value, dimensionFields[i] ?? null, dimensions[i]?.granularity, calendar?.fiscalYearStartMonth);
    });
    const cells = [...dims, ...metricCols.map((col, i) => metricCell(row[col], i)), ...(previous?.[r]?.map(metricCell) ?? [])];
    if (dimCols.length === 0 || (other && dimCols.length === 1)) return { cells };
    const value = row[dimCols[0]!] as ScalarValue;
    const second = twoDimensions && dimCols.length > 1 && !other ? (row[dimCols[1]!] as ScalarValue) : undefined;
    return { cells, element: second === undefined ? { value } : { value, second } };
  });
  return { columns, rows, totalRows: result.rows.length };
}

/** Each row's comparison-period values, matched to it the way the chart lines up its comparison series. */
function comparisonValues(input: ChartDataInput, slice: readonly (readonly unknown[])[]): unknown[][] | null {
  const { widget, result, comparison, comparisonStatus } = input;
  if (!comparison || comparisonStatus?.state !== "on" || !widget.comparison || widget.query.dimensions.length === 0) return null;
  if (slice.length === 0) return [];
  const metricCount = widget.query.metrics.length;
  const breakdown = hasBreakdown(widget.type, widget.query);
  const d0 = result.columns.indexOf("d0");
  const d1 = result.columns.indexOf("d1");
  const otherCol = result.columns.indexOf(PIE_OTHER_COLUMN);
  const categories: ScalarValue[] = [];
  const position = new Map<string, number>();
  for (const row of slice) {
    const key = scalarKey(row[d0]);
    if (position.has(key)) continue;
    position.set(key, categories.length);
    categories.push(row[d0] as ScalarValue);
  }
  const runningTotals = widget.query.metrics.map((m) => m.showAs === "runningTotal");
  const aligned = alignComparison({ categories, comparison, metricCount, breakdown, date: comparisonDateAlignment(input), runningTotals });
  return slice.map((row) => {
    const series = aligned.series.get(breakdown ? seriesKey(row[d1] as ScalarValue, otherCol >= 0 && row[otherCol] === true) : seriesKey(null, false));
    const at = position.get(scalarKey(row[d0]))!;
    return Array.from({ length: metricCount }, (_, m) => series?.[m]?.[at] ?? null);
  });
}
