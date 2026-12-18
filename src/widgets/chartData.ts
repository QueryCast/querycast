import type { ScalarValue } from "../document/types";
import { COMPARISON_SERIES_SUFFIX } from "../query/comparisonSpec";
import { hasBreakdown, PIE_OTHER_COLUMN } from "../query/sql";
import { alignComparison, comparisonDateAlignment, seriesKey } from "./charts/comparison";
import { cartesianData, fillMissing, labelMetrics, preparePieSlices, toNumericValue, type CartesianChartType } from "./charts/options";
import { scatterLogScale, scatterSkip } from "./charts/scatter";
import { drawsTreemapValue } from "./charts/treemap";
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
type Point = { dims: unknown[]; other: boolean; values: unknown[]; previous?: unknown[]; element?: ChartDataRow["element"] };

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
  // Only bar, line and area charts compare periods.
  const points = cartesian ? cartesianPoints(input, compared) : widget.type === "pie" ? piePoints(input) : resultPoints(input);
  const slice = limit === undefined ? points : points.slice(0, limit);
  const previous = cartesian && compared ? slice.map((point) => point.previous ?? []) : null;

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

// Which result rows a chart draws, by its metric values; the rest draw each row.
const DRAWS: Partial<Record<string, (values: (number | null)[], widget: ChartDataInput["widget"]) => boolean>> = {
  scatter: ([x = null, y = null], widget) => scatterSkip(x, y, scatterLogScale(widget)) === null,
  treemap: ([value = null]) => drawsTreemapValue(value),
  heatmap: ([value = null]) => value !== null,
};

/** The result rows a chart draws, as they are. */
function resultPoints(input: ChartDataInput): Point[] {
  const { widget, result } = input;
  const dimCols = widget.query.dimensions.map((_, i) => result.columns.indexOf(`d${i}`));
  const metricCols = widget.query.metrics.map((_, i) => result.columns.indexOf(`m${i}`));
  const otherCol = result.columns.indexOf(PIE_OTHER_COLUMN);
  const twoDimensions = offersSecond(input);
  const draws = DRAWS[widget.type];
  return result.rows.flatMap((row) => {
    const values = metricCols.map((col) => row[col]);
    if (draws && !draws(values.map(toNumericValue), widget)) return [];
    const other = otherCol >= 0 && row[otherCol] === true;
    const dims = dimCols.map((col) => row[col]);
    const point: Point = { dims, other, values };
    if (dims.length === 0 || (other && dims.length === 1)) return [point];
    const value = dims[0] as ScalarValue;
    const second = twoDimensions && dims.length > 1 && !other ? (dims[1] as ScalarValue) : undefined;
    return [{ ...point, element: second === undefined ? { value } : { value, second } }];
  });
}

/** A pie's slices: it leaves out values it can't draw and gathers what's past its slice limit into "Other". */
function piePoints(input: ChartDataInput): Point[] {
  const dimensional = input.widget.query.dimensions.length > 0;
  return preparePieSlices(input).map((slice) => ({
    dims: dimensional ? [slice.isOther ? null : slice.rawValue] : [],
    other: slice.isOther,
    values: [slice.value],
    ...(dimensional && !slice.isOther && { element: { value: slice.rawValue } }),
  }));
}

/**
 * Every category and series a bar, line or area chart draws a value or a comparison point for, with the values it
 * draws. Points the chart made up (a filled-in date, a running total carried through a month without rows, a
 * comparison period with no current rows) have no element to filter by.
 */
function cartesianPoints(input: ChartDataInput, compared: boolean): Point[] {
  const { widget, result, comparison } = input;
  const { dimensions, metrics } = widget.query;
  const { pivot, policy, rawCategories, sourceIndex, remap, blanks } = cartesianData(widget.type as CartesianChartType, input);
  const series = pivot
    ? pivot.series.map((s) => ({ dims: [s.value], other: s.other, key: seriesKey(s.value, s.other), raw: s.values }))
    : [{ dims: [], other: false, key: seriesKey(null, false), raw: metrics.map((_, m) => result.rows.map((row) => toNumericValue(row[result.columns.indexOf(`m${m}`)]))) }];
  const drawn = series.map((s) => s.raw.map((values, m) => remap(values, m)));
  // A breakdown series has no value in a category its breakdown value doesn't occur in, even where "Treat as zero" draws one.
  const present = series.map((s) => (pivot ? s.raw.map((values, m) => blanks(values, m).map((blank) => !blank)) : null));
  const aligned =
    compared && comparison
      ? alignComparison({
          categories: rawCategories,
          comparison,
          metricCount: metrics.length,
          breakdown: pivot !== null,
          date: comparisonDateAlignment(input),
          runningTotals: metrics.map((m) => m.showAs === "runningTotal"),
        })
      : null;
  const previous = series.map((s) => aligned?.series.get(s.key));
  const previousDrawn = previous.map((values) => values?.map((v, m) => fillMissing(v, metrics[m], policy)));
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
      const current = present[i] ? present[i].some((m) => m[c]) : drawn[i]!.some((values) => values[c] !== null);
      if (!real && !current && !previous[i]?.some((values) => values[c] !== null)) return;
      const point: Point = {
        dims: dimensions.length === 0 ? [] : [category, ...s.dims],
        other: s.other,
        values: drawn[i]!.map((values) => values[c]),
        ...(aligned && { previous: metrics.map((_, m) => previousDrawn[i]?.[m]?.[c] ?? null) }),
      };
      if (!real || dimensions.length === 0) points.push(point);
      else points.push({ ...point, element: twoDimensions && pivot && !s.other ? { value: category, second: s.dims[0] } : { value: category } });
    });
  });
  return points;
}
