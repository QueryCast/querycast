// `variant` rotates through candidates so the 2nd bar chart does not just duplicate the 1st.
import type { ChartType, ControlType, DimensionRef, Field, FieldSemantic, MetricRef, QuerySpec, WidgetStyle } from "../document/types";
import { semanticOf } from "../document/fieldSemantics";
import { isAggregatedField } from "../query/formula";
import { CHART_META, chartMeta, defaultAggregation } from "./meta";

export type Cardinality = Record<string, number | undefined>;
export type DefaultSpec = { query: QuerySpec; style: WidgetStyle };

export const RECORD_COUNT: MetricRef = { fieldId: "*", agg: "count" };

function rotate<T>(list: T[], variant: number): T | undefined {
  return list.length ? list[((variant % list.length) + list.length) % list.length] : undefined;
}

const isCategorical = (f: Field) => f.role === "dimension" && (f.type === "text" || f.type === "boolean");

export function metricFor(field: Field, fields: readonly Field[]): MetricRef {
  return isAggregatedField(field, fields) ? { fieldId: field.id } : { fieldId: field.id, agg: defaultAggregation(field) };
}

export function dimensionFor(field: Field): DimensionRef {
  return field.type === "date" ? { fieldId: field.id, granularity: "month" } : { fieldId: field.id };
}

function metricCandidates(fields: Field[]): Field[] {
  return fields.filter((f) => f.role === "metric" && f.type === "number");
}

function numericValueCandidates(fields: Field[]): Field[] {
  const nonAgg = fields.filter((f) => f.type === "number" && !isAggregatedField(f, fields));
  const metrics = nonAgg.filter((f) => f.role === "metric");
  return metrics.length > 0 ? metrics : nonAgg;
}

function pickMetric(fields: Field[], variant: number): MetricRef {
  const f = rotate(metricCandidates(fields), variant);
  return f ? metricFor(f, fields) : RECORD_COUNT;
}

function baseStyle(type: ChartType): WidgetStyle {
  // Scorecards already print their metric label under the number, so a title would just repeat it.
  const { showLabels = false, ...rest } = chartMeta(type).defaultStyle;
  return { ...rest, showLabels, numberFormat: "auto" };
}

function pickBarDimension(fields: Field[], card: Cardinality, variant: number): Field | undefined {
  const cats = fields.filter(isCategorical);
  const reasonable = cats.filter((f) => (card[f.id] ?? 0) <= 50);
  return (
    rotate(reasonable.length ? reasonable : cats, variant) ??
    rotate(fields.filter((f) => f.role === "dimension"), variant) ??
    undefined
  );
}

function pickPieDimension(fields: Field[], card: Cardinality, variant: number): Field | undefined {
  const cats = fields.filter(isCategorical);
  const small = cats.filter((f) => {
    const c = card[f.id];
    return c !== undefined && c >= 2 && c <= 8;
  });
  if (small.length) return rotate(small, variant);
  const known = cats.filter((f) => (card[f.id] ?? 0) >= 2).sort((a, b) => card[a.id]! - card[b.id]!);
  return known[0] ?? rotate(cats, variant) ?? rotate(fields.filter((f) => f.role === "dimension"), variant);
}

export function defaultSpecFor(type: ChartType, fields: Field[], variant = 0, card: Cardinality = {}): DefaultSpec {
  const style = baseStyle(type);
  const empty: QuerySpec = { dimensions: [], metrics: [], filters: [], sort: [] };

  switch (type) {
    case "scorecard":
      return { query: { ...empty, metrics: [pickMetric(fields, variant)] }, style };

    case "bar": {
      const dim = pickBarDimension(fields, card, variant);
      return {
        query: {
          ...empty,
          dimensions: dim ? [dimensionFor(dim)] : [],
          metrics: [pickMetric(fields, variant)],
          sort: dim?.type === "date" ? [{ column: "d0", dir: "asc" }] : [{ column: "m0", dir: "desc" }],
          ...(dim?.type === "date" ? {} : { limit: CHART_META.bar.rowLimit.defaultValue }),
        },
        style,
      };
    }

    case "line": {
      const dates = fields.filter((f) => f.type === "date");
      const dim =
        rotate(dates, variant) ??
        fields.find((f) => f.role === "dimension" && f.type === "number") ??
        fields.find((f) => f.role === "dimension");
      return {
        query: {
          ...empty,
          dimensions: dim ? [dimensionFor(dim)] : [],
          metrics: [pickMetric(fields, variant)],
          sort: [{ column: "d0", dir: "asc" }],
        },
        style,
      };
    }

    case "area":
      return { ...defaultSpecFor("line", fields, variant, card), style };

    case "combo": {
      // Bars for the first metric and a line for a second one (a different number field, else the record count).
      const date = rotate(fields.filter((f) => f.type === "date"), variant);
      const dim = date ?? pickBarDimension(fields, card, variant);
      const first = pickMetric(fields, variant);
      const second = metricCandidates(fields).find((f) => f.id !== first.fieldId);
      return {
        query: {
          ...empty,
          dimensions: dim ? [dimensionFor(dim)] : [],
          metrics: [first, second ? metricFor(second, fields) : RECORD_COUNT],
          sort: dim?.type === "date" ? [{ column: "d0", dir: "asc" }] : [{ column: "m0", dir: "desc" }],
          // As on bar charts, a date axis shows every period rather than the first few.
          ...(dim?.type === "date" ? {} : { limit: CHART_META.combo.rowLimit.defaultValue }),
        },
        style,
      };
    }

    case "scatter": {
      // Each point is a category; X and Y are two different metrics. The point limit keeps the largest Y values.
      const dim = pickBarDimension(fields, card, variant);
      const x = pickMetric(fields, variant);
      const other = metricCandidates(fields).find((f) => f.id !== x.fieldId);
      return {
        query: {
          ...empty,
          dimensions: dim ? [dimensionFor(dim)] : [],
          metrics: [x, other ? metricFor(other, fields) : RECORD_COUNT],
          sort: [{ column: "m1", dir: "desc" }],
          limit: CHART_META.scatter.rowLimit.defaultValue,
        },
        style,
      };
    }

    case "pie": {
      const dim = pickPieDimension(fields, card, variant);
      return {
        query: {
          ...empty,
          dimensions: dim ? [dimensionFor(dim)] : [],
          metrics: [pickMetric(fields, variant)],
          sort: [{ column: "m0", dir: "desc" }],
          limit: CHART_META.pie.rowLimit.defaultValue,
        },
        style,
      };
    }

    case "funnel":
    case "treemap": {
      const dim = pickBarDimension(fields, card, variant);
      return {
        query: {
          ...empty,
          dimensions: dim ? [dimensionFor(dim)] : [],
          metrics: [pickMetric(fields, variant)],
          sort: [{ column: "m0", dir: "desc" }],
          limit: CHART_META[type].rowLimit.defaultValue,
        },
        style,
      };
    }

    case "waterfall": {
      const date = rotate(fields.filter((f) => f.type === "date"), variant);
      const dim = date ?? pickBarDimension(fields, card, variant);
      return {
        query: {
          ...empty,
          dimensions: dim ? [dimensionFor(dim)] : [],
          metrics: [pickMetric(fields, variant)],
          sort: dim?.type === "date" ? [{ column: "d0", dir: "asc" }] : [{ column: "m0", dir: "desc" }],
          limit: CHART_META.waterfall.rowLimit.defaultValue,
        },
        style,
      };
    }

    case "gauge":
      return { query: { ...empty, metrics: [pickMetric(fields, variant)] }, style };

    case "heatmap": {
      const date = fields.find((f) => f.type === "date");
      const cats = fields.filter(isCategorical).filter((f) => (card[f.id] ?? 0) <= 50);
      const x = date ?? cats[0];
      const y = cats.find((f) => f !== x);
      return {
        query: {
          ...empty,
          dimensions: [x, y].filter((f): f is Field => f !== undefined).map(dimensionFor),
          metrics: [pickMetric(fields, variant)],
          sort: [],
          limit: CHART_META.heatmap.rowLimit.defaultValue,
        },
        style,
      };
    }

    case "pivot": {
      const row = fields.filter(isCategorical)[0] ?? fields.find((f) => f.role === "dimension" && f.type !== "date");
      const date = fields.find((f) => f.type === "date");
      const column = date ? { fieldId: date.id, granularity: "year" as const } : (() => {
        const other = fields.filter(isCategorical).find((f) => f !== row);
        return other ? dimensionFor(other) : undefined;
      })();
      const dimensions = [row ? dimensionFor(row) : undefined, column].filter((d): d is DimensionRef => d !== undefined);
      return {
        query: {
          ...empty,
          dimensions,
          ...(column && row && { pivotColumns: 1 }),
          metrics: [pickMetric(fields, variant)],
          sort: [],
          limit: CHART_META.pivot.rowLimit.defaultValue,
        },
        style,
      };
    }

    case "filledMap":
    case "bubbleMap": {
      const order: FieldSemantic[] = type === "filledMap" ? ["country", "region"] : ["latlong", "city", "region", "country"];
      const dim = order.map((s) => fields.find((f) => semanticOf(f) === s)).find((f) => f !== undefined);
      return {
        query: {
          ...empty,
          dimensions: dim ? [dimensionFor(dim)] : [],
          metrics: [pickMetric(fields, variant)],
          sort: [{ column: "m0", dir: "desc" }],
          limit: CHART_META[type].rowLimit.defaultValue,
        },
        style,
      };
    }

    case "histogram": {
      const num = rotate(numericValueCandidates(fields), variant);
      return {
        query: { ...empty, dimensions: num ? [{ fieldId: num.id }] : [] },
        style,
      };
    }

    case "boxplot": {
      const cat = pickBarDimension(fields, card, variant);
      const num = rotate(numericValueCandidates(fields), variant);
      const dimensions = [cat ? dimensionFor(cat) : undefined, num ? { fieldId: num.id } : undefined].filter(
        (d): d is DimensionRef => d !== undefined,
      );
      return {
        query: {
          ...empty,
          dimensions,
          sort: cat?.type === "date" ? [{ column: "d0", dir: "asc" }] : [],
          ...(cat?.type === "date" ? {} : { limit: CHART_META.boxplot.rowLimit.defaultValue }),
        },
        style,
      };
    }

    case "table": {
      const dims = fields.filter(isCategorical);
      const dimFields = (dims.length ? dims : fields.filter((f) => f.role === "dimension")).slice(0, 2);
      const metrics = metricCandidates(fields).slice(0, 2).map((f) => metricFor(f, fields));
      return {
        query: {
          ...empty,
          dimensions: dimFields.map(dimensionFor),
          metrics: metrics.length ? metrics : [RECORD_COUNT],
          sort: [{ column: `m0`, dir: "desc" }],
          limit: CHART_META.table.rowLimit.defaultValue,
        },
        style,
      };
    }
  }
}

export function specForDroppedField(field: Field, fields: Field[], card: Cardinality = {}): { type: ChartType; spec: DefaultSpec } {
  if (field.type === "date") {
    const spec = defaultSpecFor("line", fields, 0, card);
    spec.query.dimensions = [dimensionFor(field)];
    return { type: "line", spec };
  }
  if (field.role === "metric" && field.type === "number") {
    const spec = defaultSpecFor("scorecard", fields, 0, card);
    spec.query.metrics = [metricFor(field, fields)];
    return { type: "scorecard", spec };
  }
  const spec = defaultSpecFor("bar", fields, 0, card);
  spec.query.dimensions = [dimensionFor(field)];
  spec.query.sort = [{ column: "m0", dir: "desc" }];
  spec.query.limit = CHART_META.bar.rowLimit.defaultValue;
  return { type: "bar", spec };
}

export function defaultControlField(type: ControlType, fields: Field[], variant = 0, card: Cardinality = {}): Field | undefined {
  if (type === "parameter") return undefined;
  if (type === "daterange") return fields.find((f) => f.type === "date");
  if (type === "input") return fields.find((f) => f.type === "text");
  if (type === "slider") return fields.find((f) => f.type === "number" && f.role === "metric") ?? fields.find((f) => f.type === "number");
  if (type === "checkbox") return fields.find((f) => f.type === "boolean");
  const cats = fields.filter(isCategorical);
  const sane = cats.filter((f) => (card[f.id] ?? 0) <= 200);
  return rotate(sane.length ? sane : cats, variant) ?? fields.find((f) => f.role === "dimension" && f.type !== "date");
}
