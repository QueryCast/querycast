/**
 * A chart's metric pool is its own metrics (`m0..mN`) then its `optionalMetrics` (`o0..oM`). `metricChoice[widgetId]` holds
 * ordered keys from that pool; absent means the chart's own metrics.
 */
import type { DataWidget, MetricRef, SortSpec, WidgetType } from "../document/types";
import { CHART_META, chartMeta, isChartType } from "../widgets/meta";

export const MAX_OPTIONAL_METRICS = 10;

export type MetricOption = {
  key: string;
  metric: MetricRef;
  optional: boolean;
};

export function supportsOptionalMetrics(type: WidgetType): boolean {
  return isChartType(type) && chartMeta(type).optionalMetrics === true;
}

export function hasOptionalMetrics(widget: Pick<DataWidget, "type" | "optionalMetrics">): boolean {
  return supportsOptionalMetrics(widget.type) && (widget.optionalMetrics?.length ?? 0) > 0;
}

export function maxShownMetrics(widget: Pick<DataWidget, "type">): number {
  return isChartType(widget.type) ? CHART_META[widget.type].maxMetrics : 1;
}

export function isSingleMetricChart(widget: Pick<DataWidget, "type">): boolean {
  return maxShownMetrics(widget) === 1;
}

const METRIC_KEY_RE = /^([mo])(\d+)$/;

export function parseMetricKey(key: string): { kind: "m" | "o"; index: number } | null {
  const match = METRIC_KEY_RE.exec(key);
  if (!match) return null;
  const index = Number(match[2]);
  if (!Number.isSafeInteger(index) || String(index) !== match[2]) return null;
  return { kind: match[1] as "m" | "o", index };
}

function resolveMetricKey(
  widget: Pick<DataWidget, "query" | "optionalMetrics">,
  key: string,
): MetricRef | null {
  const parsed = parseMetricKey(key);
  if (!parsed) return null;
  const list = parsed.kind === "m" ? widget.query.metrics : widget.optionalMetrics;
  return list?.[parsed.index] ?? null;
}

export function defaultMetricKeys(widget: Pick<DataWidget, "query">): string[] {
  return widget.query.metrics.map((_, i) => `m${i}`);
}

export function sameMetricKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

export function availableMetrics(widget: Pick<DataWidget, "query" | "optionalMetrics">): MetricOption[] {
  const own: MetricOption[] = widget.query.metrics.map((metric, i) => ({
    key: `m${i}`,
    metric,
    optional: false,
  }));
  const opt: MetricOption[] = (widget.optionalMetrics ?? []).map((metric, i) => ({
    key: `o${i}`,
    metric,
    optional: true,
  }));
  return [...own, ...opt];
}

/** `undefined` means fall back to the default. Keeps the input array reference when already clean. */
export function pruneMetricChoice(
  widget: Pick<DataWidget, "type" | "query" | "optionalMetrics">,
  choice: readonly string[] | undefined,
): string[] | undefined {
  if (!choice || !hasOptionalMetrics(widget)) return undefined;
  const max = maxShownMetrics(widget);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const key of choice) {
    if (kept.length >= max) break;
    if (seen.has(key)) continue;
    if (resolveMetricKey(widget, key) === null) continue;
    seen.add(key);
    kept.push(key);
  }
  if (kept.length === 0) return undefined;
  if (sameMetricKeys(kept, choice)) return choice as string[];
  return kept;
}

export function activeMetricKeys(
  widget: Pick<DataWidget, "type" | "query" | "optionalMetrics">,
  choice: readonly string[] | undefined,
): string[] {
  const pruned = pruneMetricChoice(widget, choice);
  return pruned ?? defaultMetricKeys(widget);
}

/** Returns `widget.query.metrics` by reference whenever the choice is absent, unsupported, or matches the default. */
export function shownMetrics(
  widget: Pick<DataWidget, "type" | "query" | "optionalMetrics">,
  choice: readonly string[] | undefined,
): MetricRef[] {
  const pruned = pruneMetricChoice(widget, choice);
  if (!pruned) return widget.query.metrics;
  if (sameMetricKeys(pruned, defaultMetricKeys(widget))) return widget.query.metrics;
  return pruned.map((k) => resolveMetricKey(widget, k)!);
}

/** `undefined` when the result equals the chart's default metrics, clearing the override. */
export function toggleMetric(
  widget: Pick<DataWidget, "type" | "query" | "optionalMetrics">,
  choice: readonly string[] | undefined,
  key: string,
): string[] | undefined {
  if (!hasOptionalMetrics(widget) || resolveMetricKey(widget, key) === null) {
    const pruned = pruneMetricChoice(widget, choice);
    if (!pruned || sameMetricKeys(pruned, defaultMetricKeys(widget))) return undefined;
    return pruned;
  }

  const defaults = defaultMetricKeys(widget);
  const current = activeMetricKeys(widget, choice);
  const max = maxShownMetrics(widget);
  let next: string[];

  if (max === 1) {
    next = [key];
  } else if (current.includes(key)) {
    if (current.length <= 1) {
      next = current;
    } else {
      next = current.filter((k) => k !== key);
    }
  } else {
    if (current.length >= max) {
      next = current;
    } else {
      next = [...current, key];
    }
  }

  if (sameMetricKeys(next, defaults)) return undefined;
  return next;
}

const METRIC_SORT_RE = /^m(\d+)(_(?:prev|delta|pct))?$/;

/** Saved sorts name metrics by position (`mN`, `mN_prev`...), so they follow the metric to its shown position. */
export function remapSortForMetricChoice(sort: readonly SortSpec[], keys: readonly string[]): SortSpec[] {
  if (sort.length === 0) return sort as SortSpec[];
  let changed = false;
  const out: SortSpec[] = [];
  for (const s of sort) {
    const match = METRIC_SORT_RE.exec(s.column);
    if (!match) {
      out.push(s);
      continue;
    }
    const index = Number(match[1]);
    const suffix = match[2] ?? "";
    const pos = keys.indexOf(`m${index}`);
    if (pos === -1) {
      changed = true;
      continue;
    }
    const nextColumn = `m${pos}${suffix}`;
    if (nextColumn !== s.column) {
      changed = true;
      out.push({ ...s, column: nextColumn });
    } else {
      out.push(s);
    }
  }
  return changed ? out : (sort as SortSpec[]);
}
