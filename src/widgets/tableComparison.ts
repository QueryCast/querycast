import type { Field, NumberFormatSettings, SortSpec, TableComparisonDisplay } from "../document/types";
import { deltaTone, describeComparison, type DeltaTone } from "./delta";
import { formatValue } from "./format";

export type TableComparisonColumnKind = "comparison-prev" | "comparison-delta" | "comparison-pct";

export type TableComparisonColumnDef = {
  id: string;
  kind: TableComparisonColumnKind;
  label: string;
  ariaLabel: string;
};

export const TABLE_COMPARISON_MODES: { value: TableComparisonDisplay; label: string }[] = [
  { value: "percent", label: "Δ %" },
  { value: "previousAndPercent", label: "Previous + Δ %" },
  { value: "deltaAndPercent", label: "Δ + Δ %" },
];

const COMPARISON_SORT_RE = /^m\d+(_prev|_delta|_pct)$/;

export function isComparisonSortColumn(column: string): boolean {
  return COMPARISON_SORT_RE.test(column);
}

export function comparisonColumnDefs(
  display: TableComparisonDisplay | undefined,
  metricIndex: number,
  metricLabel: string,
): TableComparisonColumnDef[] {
  const mode = display ?? "percent";
  const prefix = `m${metricIndex}`;
  const out: TableComparisonColumnDef[] = [];
  if (mode === "previousAndPercent") {
    out.push({
      id: `${prefix}_prev`,
      kind: "comparison-prev",
      label: "Previous",
      ariaLabel: `${metricLabel} · Previous`,
    });
  } else if (mode === "deltaAndPercent") {
    out.push({
      id: `${prefix}_delta`,
      kind: "comparison-delta",
      label: "Δ",
      ariaLabel: `${metricLabel} · Δ`,
    });
  }
  out.push({
    id: `${prefix}_pct`,
    kind: "comparison-pct",
    label: "Δ %",
    ariaLabel: `${metricLabel} · Δ %`,
  });
  return out;
}

export function pruneHiddenComparisonSorts(
  sort: readonly SortSpec[],
  display: TableComparisonDisplay | undefined,
): SortSpec[] {
  const mode = display ?? "percent";
  const allowed = new Set<string>(["_pct"]);
  if (mode === "previousAndPercent") allowed.add("_prev");
  if (mode === "deltaAndPercent") allowed.add("_delta");
  return sort.filter((s) => {
    const m = COMPARISON_SORT_RE.exec(s.column);
    return !m || allowed.has(m[1]!);
  });
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function formatComparisonCell(
  kind: TableComparisonColumnKind,
  current: unknown,
  previous: unknown,
  field: Field | null,
  format: NumberFormatSettings,
): { text: string; tooltip: string; tone: DeltaTone } {
  const desc = describeComparison(current, previous, {
    display: kind === "comparison-delta" ? "absolute" : "percent",
    field,
    style: format,
  });
  if (kind === "comparison-prev") {
    return {
      text: isNumber(previous) ? formatValue(previous, field, format) : "—",
      tooltip: desc.tooltip,
      tone: "neutral",
    };
  }
  if (kind === "comparison-pct") {
    return {
      text: desc.text,
      tooltip: desc.tooltip,
      tone: desc.delta?.percent == null ? "neutral" : deltaTone(desc.delta, false),
    };
  }
  return {
    text: desc.text,
    tooltip: desc.tooltip,
    tone: deltaTone(desc.delta, false),
  };
}
