import type { Field, FieldSemantic, FieldType, GeoSemantic } from "./types";

export const SEMANTIC_TYPE: Record<FieldSemantic, FieldType> = {
  currency: "number",
  percent: "number",
  latitude: "number",
  longitude: "number",
  country: "text",
  region: "text",
  city: "text",
  latlong: "text",
  url: "text",
  image: "text",
};

export const FIELD_SEMANTICS = Object.keys(SEMANTIC_TYPE) as FieldSemantic[];

export function semanticOf(field: Pick<Field, "type" | "semantic">): FieldSemantic | undefined {
  const s = field.semantic;
  return s !== undefined && SEMANTIC_TYPE[s] === field.type ? s : undefined;
}

const GEO: ReadonlySet<string> = new Set<GeoSemantic>(["country", "region", "city", "latlong"]);
export const isGeoSemantic = (s: FieldSemantic | undefined): s is GeoSemantic => s !== undefined && GEO.has(s);

export const isCoordinateSemantic = (s: FieldSemantic | undefined): s is "latitude" | "longitude" => s === "latitude" || s === "longitude";

export type FieldTypeOption = FieldType | FieldSemantic;

export function typeOptionOf(field: Pick<Field, "type" | "semantic">): FieldTypeOption {
  return semanticOf(field) ?? field.type;
}

export function typeOptionPatch(option: FieldTypeOption): { type: FieldType; semantic: FieldSemantic | undefined } {
  return Object.hasOwn(SEMANTIC_TYPE, option)
    ? { type: SEMANTIC_TYPE[option as FieldSemantic], semantic: option as FieldSemantic }
    : { type: option as FieldType, semantic: undefined };
}

// Aggregated calculated fields are always metrics, so they cannot be coordinate dimensions.
export function calculatedFieldFits(option: FieldTypeOption, field: Pick<Field, "type">, aggregated: boolean): boolean {
  const { type, semantic } = typeOptionPatch(option);
  return type === field.type && !(aggregated && isCoordinateSemantic(semantic));
}

export const currencyCodeInput = (typed: string): string | undefined => typed.toUpperCase().replace(/[^A-Z]/g, "") || undefined;

export const TYPE_OPTION_LABELS: Record<FieldTypeOption, string> = {
  text: "Text",
  number: "Number",
  date: "Date",
  boolean: "Boolean",
  currency: "Currency",
  percent: "Percent",
  country: "Country",
  region: "Region",
  city: "City",
  latlong: "Lat/long",
  latitude: "Latitude",
  longitude: "Longitude",
  url: "URL",
  image: "Image",
};

const group = (label: string | null, values: FieldTypeOption[]) => ({
  label,
  options: values.map((value) => ({ value, label: TYPE_OPTION_LABELS[value] })),
});

export const TYPE_OPTION_GROUPS: { label: string | null; options: { value: FieldTypeOption; label: string }[] }[] = [
  group(null, ["text", "number", "date", "boolean"]),
  group("Number", ["currency", "percent"]),
  group("Geo", ["country", "region", "city", "latlong", "latitude", "longitude"]),
  group("Link", ["url", "image"]),
];

export function semanticNumberFormat(field: Pick<Field, "type" | "semantic" | "currency">): { numberFormat: "currency"; currency?: string } | { numberFormat: "percent" } | null {
  switch (semanticOf(field)) {
    case "currency":
      return field.currency === undefined ? { numberFormat: "currency" } : { numberFormat: "currency", currency: field.currency };
    case "percent":
      return { numberFormat: "percent" };
    default:
      return null;
  }
}

export const MAX_DESCRIPTION_LENGTH = 500;
