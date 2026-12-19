import type { Field, GeoSemantic, QuerySpec, WidgetType } from "../document/types";
import { isGeoSemantic, semanticOf } from "../document/fieldSemantics";
import { isAggregatedField } from "../query/formula";
import { chartMeta, isChartType } from "./meta";

const GEO_KIND_LABELS: Record<GeoSemantic, string> = { country: "country", region: "region", city: "city", latlong: "lat/long" };

function geoKinds(kinds: readonly GeoSemantic[]): string {
  const labels = kinds.map((k) => GEO_KIND_LABELS[k]);
  return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}` : (labels[0] ?? "");
}

export function specIssue(type: WidgetType, query: QuerySpec, fields?: Field[]): string | null {
  if (isChartType(type)) {
    const meta = chartMeta(type);
    const { requiredSlots } = meta;
    if ((requiredSlots === "dimension-and-metric" || requiredSlots === "dimension") && query.dimensions.length === 0) {
      return meta.numericDimension === 0 ? "Choose a numeric field" : "Choose a dimension";
    }
    if (query.metrics.length === 0 && requiredSlots !== "dimension") {
      if (requiredSlots !== "dimension-or-metric") return "Choose a metric";
      if (query.dimensions.length === 0) return "Add a dimension or metric";
    }
    if (meta.minDimensions && query.dimensions.length < meta.minDimensions) {
      const slotName = (meta.dimensionSlotLabels?.[query.dimensions.length] ?? "next dimension").toLowerCase();
      return meta.numericDimension === query.dimensions.length ? `Choose a numeric ${slotName} field` : `Choose the ${slotName}`;
    }
    if (meta.minMetrics && query.metrics.length < meta.minMetrics) {
      return `Choose the ${meta.metricSlotLabels?.[query.metrics.length] ?? "next"} metric`;
    }
    if (meta.numericDimension !== undefined && fields) {
      const ref = query.dimensions[meta.numericDimension];
      const field = ref ? fields.find((f) => f.id === ref.fieldId) : undefined;
      if (field && (field.type !== "number" || isAggregatedField(field, fields))) {
        return "Choose a numeric field";
      }
    }
    if (meta.geoDimension && fields) {
      const field = fields.find((f) => f.id === query.dimensions[0]?.fieldId);
      const semantic = field ? semanticOf(field) : undefined;
      // Checked before querying, so a filled map of cities never runs (or loads map data) only to be rejected.
      if (field && !(isGeoSemantic(semantic) && meta.geoDimension.includes(semantic))) return `Choose a ${geoKinds(meta.geoDimension)} field`;
    }
  }
  if (fields) {
    const known = new Set(fields.map((f) => f.id));
    const missing =
      query.dimensions.some((d) => !known.has(d.fieldId)) ||
      query.metrics.some((m) => m.fieldId !== "*" && !known.has(m.fieldId));
    if (missing) return "A field used here is no longer in the data";
  }
  return null;
}
