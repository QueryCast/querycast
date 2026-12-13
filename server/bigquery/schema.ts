/** Values are decoded to match DuckDB's conventions, so chart renderers cannot tell the engines apart. */
import type { Field, FieldType } from "../../src/document/types";
import type { QueryResult } from "../../src/query/result";

export type BigQuerySchemaField = {
  name: string;
  type: string;
  mode?: string;
  fields?: BigQuerySchemaField[];
  description?: string;
};

const FIELD_TYPES: Readonly<Record<string, FieldType>> = {
  STRING: "text",
  TIME: "text",
  INTEGER: "number",
  INT64: "number",
  FLOAT: "number",
  FLOAT64: "number",
  NUMERIC: "number",
  BIGNUMERIC: "number",
  BOOLEAN: "boolean",
  BOOL: "boolean",
  DATE: "date",
  DATETIME: "date",
  TIMESTAMP: "date",
};

/** The REST API still reports legacy type names (`INTEGER`, `FLOAT`, `BOOLEAN`). */
export function normalizeBigQueryType(type: string): string {
  const upper = type.toUpperCase();
  if (upper === "INTEGER") return "INT64";
  if (upper === "FLOAT") return "FLOAT64";
  if (upper === "BOOLEAN") return "BOOL";
  return upper;
}

export type SkippedBigQueryColumn = { name: string; type: string };

export type BigQuerySchemaMapping = {
  fields: Field[];
  skipped: SkippedBigQueryColumn[];
};

export function fieldsFromBigQuerySchema(columns: readonly BigQuerySchemaField[]): BigQuerySchemaMapping {
  const fields: Field[] = [];
  const skipped: SkippedBigQueryColumn[] = [];
  for (const column of columns) {
    const upper = column.type.toUpperCase();
    const mapped = FIELD_TYPES[upper];
    if (!mapped || column.mode?.toUpperCase() === "REPEATED") {
      skipped.push({
        name: column.name,
        type: column.mode?.toUpperCase() === "REPEATED" ? `ARRAY<${normalizeBigQueryType(column.type)}>` : normalizeBigQueryType(column.type),
      });
      continue;
    }
    const field: Field = {
      id: column.name,
      sourceName: column.name,
      name: column.name,
      type: mapped,
      role: mapped === "number" ? "metric" : "dimension",
      nativeType: normalizeBigQueryType(column.type),
      ...(mapped === "number" && { defaultAgg: "sum" as const }),
      ...(column.description && { description: column.description.slice(0, 500) }),
    };
    fields.push(field);
  }
  return { fields, skipped };
}

function isoFromEpochMillis(ms: number): string | null {
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso.replace(/\.000Z$/, "").replace(/Z$/, "");
}

/** `"2026-01-02 03:04:05.123456"` -> `"2026-01-02T03:04:05.123"`. */
function normalizeDateTime(value: string): string {
  const [base, fraction] = value.replace(" ", "T").split(".");
  if (!fraction) return base!;
  const ms = fraction.slice(0, 3).padEnd(3, "0");
  return ms === "000" ? base! : `${base}.${ms}`;
}

export function decodeBigQueryValue(v: unknown, field: BigQuerySchemaField): unknown {
  if (v === null || v === undefined) return null;
  const upper = field.type.toUpperCase();
  if (field.mode?.toUpperCase() === "REPEATED" || upper === "RECORD" || upper === "STRUCT") {
    return typeof v === "string" ? v : JSON.stringify(v);
  }
  switch (upper) {
    case "INTEGER":
    case "INT64":
    case "FLOAT":
    case "FLOAT64":
    case "NUMERIC":
    case "BIGNUMERIC": {
      if (typeof v === "number") return v;
      if (typeof v !== "string") return Number(v);
      if (v === "NaN") return NaN;
      if (v === "Infinity") return Infinity;
      if (v === "-Infinity") return -Infinity;
      return Number(v);
    }
    case "BOOLEAN":
    case "BOOL": {
      if (typeof v === "boolean") return v;
      if (typeof v === "string") return v.toLowerCase() === "true";
      return Boolean(v);
    }
    case "TIMESTAMP": {
      if (typeof v === "number") {
        const ms = Math.abs(v) >= 1e14 ? Math.floor(v / 1000) : Math.round(v * 1000);
        return isoFromEpochMillis(ms);
      }
      if (typeof v !== "string") return String(v);
      const parsed = Number(v);
      if (Number.isFinite(parsed) && v.trim() !== "") {
        // BigQuery REST returns epoch seconds ("1.7040672E9"), or microseconds (>= 1e14) with useInt64Timestamp.
        const ms = Math.abs(parsed) >= 1e14 ? Math.floor(parsed / 1000) : Math.round(parsed * 1000);
        return isoFromEpochMillis(ms);
      }
      return v.replace(/\.000Z$/, "").replace(/Z$/, "").replace(" ", "T");
    }
    case "DATETIME":
      return typeof v === "string" ? normalizeDateTime(v) : String(v);
    default:
      return typeof v === "string" ? v : String(v);
  }
}

export type BigQueryRawRow = { f?: { v?: unknown }[] };

export function decodeBigQueryRows(
  rawRows: readonly BigQueryRawRow[] | undefined,
  schema: readonly BigQuerySchemaField[],
  includeIndices?: readonly number[],
): QueryResult {
  const indices = includeIndices ?? schema.map((_, i) => i);
  const columns = indices.map((i) => schema[i]!.name);
  const rows = (rawRows ?? []).map((row) =>
    indices.map((i) => decodeBigQueryValue(row.f?.[i]?.v, schema[i]!)),
  );
  return { columns, rows };
}
