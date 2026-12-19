import type { Aggregation, Field, DataWidget, Granularity, MetricRef } from "../document/types";
import { widgetTypeLabel } from "./meta";
import { customLabel, withCalculation } from "./format";

const aggregationPrefix: Record<Aggregation, string> = {
  sum: "",
  avg: "average ",
  min: "minimum ",
  max: "maximum ",
  count: "count of ",
  count_distinct: "distinct count of ",
};

const metricDisplayPrefix: Record<Aggregation, string> = {
  sum: "Sum of ",
  avg: "Average of ",
  min: "Minimum of ",
  max: "Maximum of ",
  count: "Count of ",
  count_distinct: "Distinct count of ",
};

export function metricDisplayName(metric: MetricRef, field: Field | null): string {
  const name = field?.name ?? metric.fieldId;
  const label = metric.fieldId === "*" ? "Record count" : metric.agg ? `${metricDisplayPrefix[metric.agg]}${name}` : name;
  return customLabel(metric) ?? withCalculation(label, metric.showAs);
}

function joinLabels(labels: string[]): string {
  if (labels.length < 2) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

function lowercaseWords(name: string): string {
  return name.replace(/[\p{L}\d]+/gu, (word) =>
    /^\p{Lu}{2,}[\p{Lu}\d]*$/u.test(word) ? word : word.toLowerCase(),
  );
}

const GRANULARITY_WORDS: Partial<Record<Granularity, string>> = { fiscalYear: "fiscal year", fiscalQuarter: "fiscal quarter", fiscalPeriod: "fiscal period" };

export function autoTitle(widget: DataWidget, fields: Field[]): string {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const metrics = widget.query.metrics.map((m) => {
    const label = m.fieldId === "*" ? "records" : (m.agg ? aggregationPrefix[m.agg] : "") + lowercaseWords(byId.get(m.fieldId)?.name ?? m.fieldId);
    return customLabel(m) ?? withCalculation(label, m.showAs);
  });
  const dims = widget.query.dimensions.flatMap((d) => {
    const custom = customLabel(d);
    if (custom) return [custom];
    const { fieldId, granularity } = d;
    const field = byId.get(fieldId);
    if (!field?.name) return [];
    return [field.type === "date" && granularity ? (GRANULARITY_WORDS[granularity] ?? granularity) : lowercaseWords(field.name)];
  });
  if (!metrics.length && !dims.length) return widgetTypeLabel(widget.type);
  if (widget.type === "histogram" && dims.length > 0) {
    const base = `Distribution of ${dims[0]}`;
    return dims.length > 1 ? `${base} by ${dims[1]}` : base;
  }
  if (widget.type === "boxplot" && dims.length >= 2) {
    return `Distribution of ${dims[1]} by ${dims[0]}`;
  }
  const title = [joinLabels(metrics), joinLabels(dims)].filter(Boolean).join(" by ");
  return title.replace(/^\p{L}/u, (letter) => letter.toUpperCase());
}
