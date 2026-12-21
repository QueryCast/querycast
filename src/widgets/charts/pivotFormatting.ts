// Rules apply in order and the first match wins; a cell rule beats a row or column rule. A header merged over several
// rows or columns takes a row or column rule only when every row or column it spans has it. A rule's background beats
// the heatmap; its text colour still applies where it reads (`paintOverHeat`). Totals and subtotals are never painted.
import type { ColumnHeatmap, ConditionalFormatRule, QuerySpec, Theme } from "../../document/types";
import { pivotColumnCount } from "../../query/pivotQuery";
import { paintOfRule, ruleColumnId, ruleMatches, type CellPaint } from "./conditionalFormatting";
import { compileHeatmaps, paintOverHeat } from "./heatmap";
import type { PivotTable } from "./pivot";

export type PivotFormatting = {
  cell(i: number, j: number, m: number): CellPaint | undefined;
  /** `rows` lists every row a merged header spans. */
  rowHeader(i: number, k: number, rows?: readonly number[]): CellPaint | undefined;
  columnHeader(j: number, span?: number): CellPaint | undefined;
};

type Compiled = { rule: ConditionalFormatRule; paint: CellPaint } & (
  | { on: "metric"; metric: number }
  | { on: "row"; dim: number }
  | { on: "column"; dim: number }
);

export function compilePivotFormatting(
  rules: readonly ConditionalFormatRule[] | undefined,
  heatmaps: readonly ColumnHeatmap[] | undefined,
  query: QuerySpec,
  table: PivotTable,
  theme: Theme,
): PivotFormatting | undefined {
  const c = pivotColumnCount(query);
  const r = query.dimensions.length - c;
  const compiled: Compiled[] = (rules ?? []).flatMap((rule): Compiled[] => {
    if (rule.background === undefined && rule.text === undefined) return [];
    const id = ruleColumnId(rule, query);
    if (!id) return [];
    const index = Number(id.slice(1));
    const paint = paintOfRule(rule, theme);
    if (id.startsWith("m")) return [{ rule, paint, on: "metric", metric: index }];
    return index < r ? [{ rule, paint, on: "row", dim: index }] : [{ rule, paint, on: "column", dim: index - r }];
  });

  const metricCount = query.metrics.length;
  const hasHeatmaps = Boolean(heatmaps && heatmaps.length > 0);
  if (compiled.length === 0 && !hasHeatmaps) return undefined;
  const isSubtotal = (i: number) => (table.rowLevels[i] ?? r) < r;
  let heat: ReturnType<typeof compileHeatmaps> = undefined;
  if (hasHeatmaps) {
    const columns = query.metrics.map((_, m) => ({ id: `m${m}`, colIdx: m }));
    const bodyCells: (number | null)[][] = [];
    for (let i = 0; i < table.cells.length; i++) {
      if (isSubtotal(i)) continue;
      const row = table.cells[i]!;
      for (let j = 0; j < row.length; j++) {
        const v = row[j];
        if (Array.isArray(v)) bodyCells.push(v);
      }
    }
    heat = compileHeatmaps(heatmaps, query, columns, bodyCells, theme);
  }
  if (compiled.length === 0 && !heat) return undefined;

  const rowMatches = (i: number, rule: Compiled): boolean => {
    if (rule.on === "row") return ruleMatches(rule.rule, table.rowHeaders[i]?.[rule.dim] ?? null);
    if (rule.on === "metric") return (table.cells[i] ?? []).some((cell) => ruleMatches(rule.rule, cell?.[rule.metric] ?? null));
    return false;
  };
  const columnMatches = (j: number, rule: Compiled): boolean =>
    rule.on === "column" && ruleMatches(rule.rule, table.columnHeaders[j]?.[rule.dim] ?? null);

  type Hit = { index: number; paint: CellPaint } | undefined;
  const firstHit = (test: (x: Compiled) => boolean): Hit => {
    const index = compiled.findIndex(test);
    return index < 0 ? undefined : { index, paint: compiled[index]!.paint };
  };
  const rowHit = table.rowHeaders.map((_, i) => isSubtotal(i) ? undefined : firstHit((x) => x.rule.target === "row" && x.on !== "column" && rowMatches(i, x)));
  const columnHit = table.columnHeaders.map((_, j) => firstHit((x) => x.on === "column" && columnMatches(j, x)));

  const rulePaint = (i: number, j: number, m: number): CellPaint | undefined => {
    const value = table.cells[i]?.[j]?.[m] ?? null;
    const own = compiled.find((x) => x.on === "metric" && x.metric === m && x.rule.target === "cell" && ruleMatches(x.rule, value));
    if (own) return own.paint;
    const row = rowHit[i];
    const col = columnHit[j];
    if (row && col) return row.index < col.index ? row.paint : col.paint;
    return (row ?? col)?.paint;
  };

  return {
    cell(i, j, m) {
      if (m < 0 || m >= metricCount || isSubtotal(i)) return undefined;
      const paint = rulePaint(i, j, m);
      if (paint?.background !== undefined) return paint;
      const cell = table.cells[i]?.[j];
      const scale = cell ? heat?.paint(`m${m}`, cell) : undefined;
      return scale ? paintOverHeat(scale, paint) : paint;
    },
    rowHeader(i, k, rows = [i]) {
      if (isSubtotal(i)) return undefined;
      const own = compiled.find((x) => x.on === "row" && x.dim === k && x.rule.target === "cell" && ruleMatches(x.rule, table.rowHeaders[i]?.[k] ?? null));
      if (own) return own.paint;
      return sharedHit(rows.map((n) => rowHit[n]));
    },
    columnHeader(j, span = 1) {
      return sharedHit(columnHit.slice(j, j + span));
    },
  };
}

function sharedHit(hits: readonly ({ index: number; paint: CellPaint } | undefined)[]): CellPaint | undefined {
  const first = hits[0];
  return hits.every((hit) => hit?.index === first?.index) ? first?.paint : undefined;
}
