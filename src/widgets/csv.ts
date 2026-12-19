import type { DimensionRef, Field, QuerySpec, WidgetType } from "../document/types";
import { BOXPLOT_KIND_COLUMN } from "../query/boxplotQuery";
import { pivotColumnCount, PIVOT_KIND_COLUMN, PIVOT_ROW_LEVEL_COLUMN, type PivotRowKind } from "../query/pivotQuery";
import type { QueryResult } from "../query/result";
import { PIE_OTHER_COLUMN } from "../query/sql";
import { histogramBars, type HistogramSeries } from "./charts/histogram";
import { dimensionLabel, formatDimensionValue, metricLabel } from "./format";

type Column = { index: number; header: string; cell: (value: unknown, other: boolean) => string };

const COMPARISON_SUFFIX: Record<string, string> = { prev: "previous", delta: "Δ", pct: "Δ %" };

function pivotBodyKind(spec: QuerySpec): PivotRowKind {
  const columns = pivotColumnCount(spec);
  const rows = spec.dimensions.length - columns;
  return rows > 0 && columns > 0 ? "cell" : rows > 0 ? "row" : columns > 0 ? "col" : "all";
}

// Drops the noise floating-point sums leave in the last digits (606567.0300000012).
const exact = (n: number) => (Number.isInteger(n) ? n : Number(n.toPrecision(14)));

function plain(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(exact(value));
  return value === null || value === undefined ? "" : String(value);
}

// A spreadsheet runs a cell that starts with one of these as a formula.
function text(value: unknown): string {
  const s = plain(value);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

function percent(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? `${exact(value * 100)}%` : plain(value);
}

function quote(cell: string): string {
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

/**
 * The rows a widget shows, as CSV: one column per dimension and metric under the names the widget shows, coarse date
 * buckets formatted as on the chart, numbers unformatted. Planner-internal columns are left out.
 */
export function widgetCsv(input: {
  type: WidgetType;
  spec: QuerySpec;
  fields: readonly Field[];
  result: QueryResult;
  fiscalYearStartMonth: number;
}): { csv: string; rows: number } {
  const { type, spec, result, fiscalYearStartMonth } = input;
  const byId = new Map(input.fields.map((f) => [f.id, f]));

  if (type === "histogram") {
    const [valueRef, breakdownRef] = spec.dimensions;
    const fieldOf = (ref: DimensionRef | undefined) => (ref && byId.get(ref.fieldId)) ?? null;
    const breakdownField = fieldOf(breakdownRef);
    const bars = histogramBars({ widget: { query: spec, style: {} }, result, dimensionFields: spec.dimensions.map(fieldOf), calendar: undefined });
    const label = valueRef ? dimensionLabel(valueRef, fieldOf(valueRef)) : "Value";
    const header = [`${label} (from)`, `${label} (to)`, ...(breakdownRef ? [dimensionLabel(breakdownRef, breakdownField)] : []), "Count"];
    const bucketed = breakdownRef?.granularity !== undefined && breakdownRef.granularity !== "day";
    const breakdownCell = ({ other, breakdown: value }: HistogramSeries) =>
      other ? "Other"
        : value === null || value === undefined ? ""
          : bucketed ? formatDimensionValue(value, breakdownField, breakdownRef.granularity, fiscalYearStartMonth)
            : breakdownField?.type === "text" ? text(value) : plain(value);
    const rows = bars.empty
      ? []
      : bars.bins.flatMap((bin) =>
          bars.series.map((s) => [plain(bin.start), plain(bin.end), ...(breakdownRef ? [breakdownCell(s)] : []), plain(s.counts[bin.index])]),
        );
    const lines = [header.map(text), ...rows].map((cells) => cells.map(quote).join(","));
    return { csv: `${lines.join("\r\n")}\r\n`, rows: rows.length };
  }

  if (type === "boxplot") {
    const kindIdx = result.columns.indexOf(BOXPLOT_KIND_COLUMN);
    const d0Idx = result.columns.indexOf("d0");
    const catRef = spec.dimensions[0];
    const catField = catRef ? (byId.get(catRef.fieldId) ?? null) : null;
    const bucketed = catRef?.granularity !== undefined && catRef.granularity !== "day";
    const cols: Column[] = [];
    if (d0Idx >= 0 && catRef) {
      cols.push({
        index: d0Idx,
        header: dimensionLabel(catRef, catField),
        cell: (value) =>
          value === null || value === undefined ? ""
            : bucketed ? formatDimensionValue(value, catField, catRef.granularity, fiscalYearStartMonth)
              : catField?.type === "text" ? text(value) : plain(value),
      });
    }
    for (const [col, header] of [
      ["min", "Min"],
      ["low", "Lower whisker"],
      ["q1", "Q1"],
      ["median", "Median"],
      ["q3", "Q3"],
      ["high", "Upper whisker"],
      ["max", "Max"],
      ["n", "Count"],
    ] as const) {
      const idx = result.columns.indexOf(col);
      if (idx >= 0) cols.push({ index: idx, header, cell: plain });
    }
    const lines = [cols.map((c) => quote(text(c.header))).join(",")];
    for (const row of result.rows) {
      if (kindIdx >= 0 && row[kindIdx] !== "box") continue;
      lines.push(cols.map((c) => quote(c.cell(row[c.index], false))).join(","));
    }
    return { csv: `${lines.join("\r\n")}\r\n`, rows: lines.length - 1 };
  }

  const lastDimension = `d${spec.dimensions.length - 1}`;
  const columns: Column[] = [];
  result.columns.forEach((name, index) => {
    const dim = /^d(\d+)$/.exec(name);
    if (dim) {
      const ref = spec.dimensions[Number(dim[1])];
      if (!ref) return;
      const field = byId.get(ref.fieldId) ?? null;
      const bucketed = ref.granularity !== undefined && ref.granularity !== "day";
      columns.push({
        index,
        header: dimensionLabel(ref, field),
        cell: (value, other) =>
          other && name === lastDimension ? "Other"
            : value === null || value === undefined ? ""
              : bucketed ? formatDimensionValue(value, field, ref.granularity, fiscalYearStartMonth)
                : field?.type === "text" ? text(value) : plain(value),
      });
      return;
    }
    const metric = /^m(\d+)(?:_(prev|delta|pct))?$/.exec(name);
    const ref = metric ? spec.metrics[Number(metric[1])] : undefined;
    if (!metric || !ref) return;
    const label = metricLabel(ref, byId.get(ref.fieldId) ?? null);
    const suffix = metric[2];
    columns.push({
      index,
      header: suffix ? `${label} (${COMPARISON_SUFFIX[suffix]})` : label,
      cell: suffix === "pct" ? percent : plain,
    });
  });

  const otherIndex = result.columns.indexOf(PIE_OTHER_COLUMN);
  const kindIndex = type === "pivot" ? result.columns.indexOf(PIVOT_KIND_COLUMN) : -1;
  const bodyKind = kindIndex >= 0 ? pivotBodyKind(spec) : null;
  // Subtotal rows would count every value twice in a sum over the file.
  const levelIndex = kindIndex >= 0 ? result.columns.indexOf(PIVOT_ROW_LEVEL_COLUMN) : -1;
  const rowDimensions = spec.dimensions.length - pivotColumnCount(spec);
  const lines = [columns.map((c) => quote(text(c.header))).join(",")];
  for (const row of result.rows) {
    if (bodyKind !== null && row[kindIndex] !== bodyKind) continue;
    if (levelIndex >= 0 && row[levelIndex] !== null && Number(row[levelIndex]) < rowDimensions) continue;
    const other = otherIndex >= 0 && row[otherIndex] === true;
    lines.push(columns.map((c) => quote(c.cell(row[c.index], other))).join(","));
  }
  return { csv: `${lines.join("\r\n")}\r\n`, rows: lines.length - 1 };
}
