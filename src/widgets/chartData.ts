import type { MissingDataPolicy, ScalarValue } from "../document/types";
import { COMPARISON_SERIES_SUFFIX } from "../query/comparisonSpec";
import { hasBreakdown, PIE_OTHER_COLUMN } from "../query/sql";
import { alignComparison, comparisonDateAlignment, seriesKey } from "./charts/comparison";
import { cartesianData, fillMissing, labelMetrics, toNumericValue, type CartesianChartType } from "./charts/options";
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

const CARTESIAN: readonly string[] = ["bar", "line", "area", "combo"] satisfies CartesianChartType[];

/** One row of the table before formatting. A null last dimension on an `other` point is a grouped remainder. */
type Point = { dims: unknown[]; other: boolean; key: string; values: unknown[]; element?: ChartDataRow["element"] };

/**
 * The rows a drawn chart shows as a table: one column per dimension and metric, then one per comparison series, under
 * the chart's own labels and formatted as the chart formats them.
 */
export function chartData(input: ChartDataInput, limit?: number): ChartData {
  const { widget, comparison, comparisonStatus, dimensionFields, metricFields, calendar } = input;
  const { dimensions, metrics } = widget.query;
  const formats = metrics.map((m, i) => resolveMetricFormat(m, metricFields[i] ?? null, widget.style));
  const labels = labelMetrics(metrics, metricFields, input.metricLabels);
  const compared = Boolean(comparison && comparisonStatus?.state === "on" && widget.comparison && dimensions.length > 0);
  const suffix = widget.comparison ? COMPARISON_SERIES_SUFFIX[widget.comparison] : "";
  const metricCell = (value: unknown, i: number) => formatMetricValue(value, metricFields[i] ?? null, formats[i]!);

  // Bar, line and area charts fill in dates and carry running totals: the table shows the values they draw.
  const cartesian = CARTESIAN.includes(widget.type) && (dimensions.length < 2 || hasBreakdown(widget.type, widget.query));
  const { points, policy } = cartesian ? cartesianPoints(input) : { points: resultPoints(input), policy: null };
  const slice = limit === undefined ? points : points.slice(0, limit);
  const previous = compared ? comparisonValues(input, slice, policy) : null;

  const columns: ChartDataColumn[] = [
    ...dimensions.map((d, i) => ({ label: dimensionLabel(d, dimensionFields[i] ?? null), numeric: false })),
    ...labels.map((label) => ({ label, numeric: true })),
    ...(previous ? labels.map((label) => ({ label: `${label} (${suffix})`, numeric: true })) : []),
  ];
  const rows = slice.map((point, r): ChartDataRow => {
    const dims = point.dims.map((value, i) => {
      if (value === null) return point.other && i === point.dims.length - 1 ? (widget.type === "pie" ? "Other" : "Others") : "(blank)";
      return formatDimensionValue(value, dimensionFields[i] ?? null, dimensions[i]?.granularity, calendar?.fiscalYearStartMonth);
    });
    const cells = [...dims, ...point.values.map(metricCell), ...(previous?.[r]?.map(metricCell) ?? [])];
    return point.element ? { cells, element: point.element } : { cells };
  });
  return { columns, rows, totalRows: points.length };
}

const offersSecond = ({ widget }: ChartDataInput) =>
  hasBreakdown(widget.type, widget.query) || (isChartType(widget.type) && chartMeta(widget.type).cellFilter === true);

/** The result's own rows, for charts that draw each row as it is. */
function resultPoints(input: ChartDataInput): Point[] {
  const { widget, result } = input;
  const dimCols = widget.query.dimensions.map((_, i) => result.columns.indexOf(`d${i}`));
  const metricCols = widget.query.metrics.map((_, i) => result.columns.indexOf(`m${i}`));
  const otherCol = result.columns.indexOf(PIE_OTHER_COLUMN);
  const breakdown = hasBreakdown(widget.type, widget.query);
  const twoDimensions = offersSecond(input);
  return result.rows.map((row) => {
    const other = otherCol >= 0 && row[otherCol] === true;
    const dims = dimCols.map((col) => row[col]);
    const point: Point = { dims, other, key: seriesKey(breakdown ? (row[dimCols[1]!] as ScalarValue) : null, breakdown && other), values: metricCols.map((col) => row[col]) };
    if (dims.length === 0 || (other && dims.length === 1)) return point;
    const value = dims[0] as ScalarValue;
    const second = twoDimensions && dims.length > 1 && !other ? (dims[1] as ScalarValue) : undefined;
    return { ...point, element: second === undefined ? { value } : { value, second } };
  });
}

/**
 * Every category and series a bar, line or area chart draws a value for, with the value it draws. Points the chart
 * made up (a filled-in date, a running total carried through a month without rows) have no element to filter by.
 */
function cartesianPoints(input: ChartDataInput): { points: Point[]; policy: MissingDataPolicy } {
  const { widget, result } = input;
  const { dimensions, metrics } = widget.query;
  const { pivot, policy, rawCategories, sourceIndex, remap, blanks } = cartesianData(widget.type as CartesianChartType, input);
  const series = pivot
    ? pivot.series.map((s) => ({ dims: [s.value], other: s.other, key: seriesKey(s.value, s.other), raw: s.values }))
    : [{ dims: [], other: false, key: seriesKey(null, false), raw: metrics.map((_, m) => result.rows.map((row) => toNumericValue(row[result.columns.indexOf(`m${m}`)]))) }];
  const drawn = series.map((s) => s.raw.map((values, m) => remap(values, m)));
  // A breakdown series has no value in a category its breakdown value doesn't occur in, even where "Treat as zero" draws one.
  const present = series.map((s) => (pivot ? s.raw.map((values, m) => blanks(values, m).map((blank) => !blank)) : null));
  const twoDimensions = offersSecond(input);
  // Which category and series pairs have a row of their own, whatever their values: an average of no values is null.
  const d0 = result.columns.indexOf("d0");
  const d1 = result.columns.indexOf("d1");
  const otherCol = result.columns.indexOf(PIE_OTHER_COLUMN);
  const pair = (category: unknown, key: string) => JSON.stringify([scalarKey(category), key]);
  const rowPairs = pivot ? new Set(result.rows.map((row) => pair(row[d0], seriesKey(row[d1] as ScalarValue, otherCol >= 0 && row[otherCol] === true)))) : null;
  const points: Point[] = [];
  rawCategories.forEach((category, c) => {
    const source = sourceIndex[c] ?? null;
    series.forEach((s, i) => {
      const real = source !== null && (!rowPairs || rowPairs.has(pair(category, s.key)));
      if (!real && !(present[i] ? present[i].some((m) => m[c]) : drawn[i]!.some((values) => values[c] !== null))) return;
      const point: Point = { dims: dimensions.length === 0 ? [] : [category, ...s.dims], other: s.other, key: s.key, values: drawn[i]!.map((values) => values[c]) };
      if (!real || dimensions.length === 0) points.push(point);
      else points.push({ ...point, element: twoDimensions && pivot && !s.other ? { value: category, second: s.dims[0] } : { value: category } });
    });
  });
  return { points, policy };
}

/** Each point's comparison-period values, matched to it the way the chart lines up its comparison series. */
function comparisonValues(input: ChartDataInput, points: readonly Point[], policy: MissingDataPolicy | null): unknown[][] {
  const { widget, comparison } = input;
  if (points.length === 0 || !comparison) return [];
  const { metrics } = widget.query;
  const categories: ScalarValue[] = [];
  const position = new Map<string, number>();
  for (const point of points) {
    const key = scalarKey(point.dims[0]);
    if (position.has(key)) continue;
    position.set(key, categories.length);
    categories.push(point.dims[0] as ScalarValue);
  }
  const runningTotals = metrics.map((m) => m.showAs === "runningTotal");
  const breakdown = hasBreakdown(widget.type, widget.query);
  const aligned = alignComparison({ categories, comparison, metricCount: metrics.length, breakdown, date: comparisonDateAlignment(input), runningTotals });
  const filled = new Map<string, (number | null)[][] | undefined>();
  const seriesFor = (key: string) => {
    if (!filled.has(key)) filled.set(key, aligned.series.get(key)?.map((values, m) => (policy ? fillMissing(values, metrics[m], policy) : values)));
    return filled.get(key);
  };
  return points.map((point) => {
    const at = position.get(scalarKey(point.dims[0]))!;
    return metrics.map((_, m) => seriesFor(point.key)?.[m]?.[at] ?? null);
  });
}
