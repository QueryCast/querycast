/**
 * A widget never applies a filter it produced itself: a chart highlights its own selection instead, and a control does
 * not narrow its own option list. Output is canonical so identical meaning gives identical SQL (and cache keys), and the
 * widget's own spec object is returned as-is whenever nothing changes.
 */
import type {
  ActiveFilter,
  DimensionRef,
  DrillState,
  FilterClause,
  FilterState,
  MetricChoiceState,
  QuerySpec,
  ScalarValue,
  TableSortState,
  DataWidget,
} from "../document/types";
import { chartMeta, isChartType } from "../widgets/meta";
import { defaultMetricKeys, pruneMetricChoice, remapSortForMetricChoice, sameMetricKeys, shownMetrics } from "./optionalMetrics";

export type EffectiveSpec = { spec: QuerySpec; extraFilters: FilterClause[] };

const NO_FILTERS: FilterClause[] = [];
const NO_PATH: ScalarValue[] = [];

export const CROSS_FILTER_PREFIX = "xf:";
export const crossFilterKey = (widgetId: string) => `${CROSS_FILTER_PREFIX}${widgetId}`;
export const isCrossFilterKey = (key: string) => key.startsWith(CROSS_FILTER_PREFIX);

const typeRank = (v: ScalarValue): number => (v === null ? 0 : typeof v === "boolean" ? 1 : typeof v === "number" ? 2 : 3);

/** null < booleans < numbers < strings. */
export function compareScalars(a: ScalarValue, b: ScalarValue): number {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (a === b) return 0;
  return (a as string | number | boolean) < (b as string | number | boolean) ? -1 : 1;
}

export function sameScalar(a: ScalarValue, b: ScalarValue): boolean {
  return a === b;
}

function canonicalValues(values: ScalarValue[]): ScalarValue[] {
  const unique = values.filter((v, i) => values.findIndex((o) => sameScalar(o, v)) === i);
  const sorted = [...unique].sort(compareScalars);
  const unchanged = sorted.length === values.length && sorted.every((v, i) => v === values[i]);
  return unchanged ? values : sorted;
}

function canonicalClause(c: FilterClause): FilterClause | null {
  if (c.kind === "in") {
    if (c.values.length === 0) return null;
    const values = canonicalValues(c.values);
    return values === c.values ? c : { ...c, values };
  }
  if (c.kind === "contains") return c.text === "" ? null : c;
  if (c.from === undefined && c.to === undefined) return null;
  return c;
}

/**
 * A saved report can hold a drill on a widget that offers none, such as a scorecard, a control or a histogram. Its
 * levels would let a view link filter by fields no widget shows, so only charts the editor offers drill on follow one.
 */
export function drillLevels(widget: Pick<DataWidget, "type" | "drill">): DimensionRef[] | null {
  if (!isChartType(widget.type)) return null;
  const meta = chartMeta(widget.type);
  if (meta.maxDimensions === 0 || meta.drill === false) return null;
  const h = widget.drill?.hierarchy;
  return h && h.length >= 2 ? h : null;
}

/** A stale path longer than the hierarchy is cut off. */
export function drillDepth(widget: Pick<DataWidget, "type" | "drill">, path: ScalarValue[] | undefined): number {
  const levels = drillLevels(widget);
  if (!levels) return 0;
  return Math.min(path?.length ?? 0, levels.length - 1);
}

export function currentDimension(widget: DataWidget, path: ScalarValue[] | undefined): DimensionRef | undefined {
  const levels = drillLevels(widget);
  if (levels) return levels[drillDepth(widget, path)];
  return widget.query.dimensions[0];
}

const sameDimension = (a: DimensionRef | undefined, b: DimensionRef | undefined) =>
  a === b || (!!a && !!b && a.fieldId === b.fieldId && a.granularity === b.granularity);

export function filterAppliesToWidget(
  filter: Pick<ActiveFilter, "dataSourceId" | "sourceWidgetId" | "targetWidgetIds">,
  widget: Pick<DataWidget, "id" | "dataSourceId">,
): boolean {
  if (filter.dataSourceId !== widget.dataSourceId || filter.sourceWidgetId === widget.id) return false;
  return filter.targetWidgetIds === undefined || filter.targetWidgetIds.includes(widget.id);
}

export function filtersFromOtherWidgets(widget: Pick<DataWidget, "id" | "dataSourceId">, filters: FilterState): FilterClause[] {
  const extra: FilterClause[] = [];

  // Filters in key order: the same set of filters always yields the same SQL, whatever order they were set in.
  const keys = Object.keys(filters);
  if (keys.length > 1) keys.sort();
  for (const key of keys) {
    const f = filters[key]!;
    if (!filterAppliesToWidget(f, widget)) continue;
    for (const candidate of f.clauses ?? [f.clause]) {
      const clause = canonicalClause(candidate);
      if (clause) extra.push(clause);
    }
  }

  return extra;
}

export function effectiveSpec(
  widget: DataWidget,
  filters: FilterState,
  drill: DrillState,
  tableSort?: TableSortState,
  metricChoice?: MetricChoiceState,
): EffectiveSpec {
  const extra = filtersFromOtherWidgets(widget, filters);
  let spec = widget.query;
  const levels = drillLevels(widget);
  if (levels && widget.query.dimensions.length > 0) {
    const path = drill[widget.id] ?? NO_PATH;
    const depth = drillDepth(widget, path);
    for (let i = 0; i < depth; i++) {
      extra.push({ kind: "in", dimension: levels[i]!, values: [path[i]!] });
    }
    const level = levels[depth]!;
    if (!sameDimension(level, widget.query.dimensions[0])) {
      spec = { ...spec, dimensions: [level, ...spec.dimensions.slice(1)] };
    }
  }

  const rawChoice = metricChoice?.[widget.id];
  const activeKeys = rawChoice ? pruneMetricChoice(widget, rawChoice) : undefined;
  if (activeKeys && !sameMetricKeys(activeKeys, defaultMetricKeys(widget))) {
    const metrics = shownMetrics(widget, activeKeys);
    const sort = remapSortForMetricChoice(spec.sort, activeKeys);
    spec = { ...spec, metrics, sort };
  }

  if ((widget.type === "table" || widget.type === "pivot") && tableSort && Object.hasOwn(tableSort, widget.id)) {
    const override = tableSort[widget.id]!;
    if (override !== spec.sort) {
      spec = { ...spec, sort: override };
    }
  }

  return { spec, extraFilters: extra.length === 0 ? NO_FILTERS : extra };
}
