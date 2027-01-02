import type { DimensionRef } from "../document/types";
import type { QueryResult } from "./result";
import { PIE_OTHER_COLUMN, type SqlSource } from "./sql";

/** The result columns that hold true or false, where the source's engine sends them as 1 and 0. */
export function booleanColumns(dimensions: readonly DimensionRef[], source: Pick<SqlSource, "dialect" | "fields">): string[] {
  if (!source.dialect?.numericBooleans) return [];
  const isBoolean = (dim: DimensionRef | undefined) => source.fields.find((f) => f.id === dim?.fieldId)?.type === "boolean";
  return [
    PIE_OTHER_COLUMN,
    // A control's options.
    ...(isBoolean(dimensions[0]) ? ["value"] : []),
    ...dimensions.flatMap((dim, i) => (isBoolean(dim) ? [`d${i}`] : [])),
  ];
}

export function readBooleans(result: QueryResult, columns: readonly string[]): QueryResult {
  const booleans = new Set(columns.map((name) => result.columns.indexOf(name)).filter((i) => i >= 0));
  if (booleans.size === 0) return result;
  return { ...result, rows: result.rows.map((row) => row.map((value, i) => (booleans.has(i) && value !== null ? Boolean(value) : value))) };
}
