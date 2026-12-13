/** Imported by the server too: no browser-only code. */
import { SEMANTIC_TYPE } from "../document/fieldSemantics";
import type { Field } from "../document/types";
import { isCalculatedField } from "../query/formula";

/** 0 = Live (no cache). */
export const BIGQUERY_FRESHNESS_CHOICES = [0, 900, 3600, 14_400, 43_200, 86_400] as const;
export type BigQueryFreshnessChoice = (typeof BIGQUERY_FRESHNESS_CHOICES)[number];

export const DEFAULT_BIGQUERY_FRESHNESS_SECONDS: BigQueryFreshnessChoice = 900;

export const isBigQueryFreshnessChoice = (value: unknown): value is BigQueryFreshnessChoice =>
  (BIGQUERY_FRESHNESS_CHOICES as readonly unknown[]).includes(value);

export const BIGQUERY_FRESHNESS_OPTIONS: readonly { seconds: BigQueryFreshnessChoice; label: string }[] = [
  { seconds: 0, label: "Live (no cache)" },
  { seconds: 900, label: "15 minutes" },
  { seconds: 3600, label: "1 hour" },
  { seconds: 14_400, label: "4 hours" },
  { seconds: 43_200, label: "12 hours" },
  { seconds: 86_400, label: "24 hours" },
];

export const GIB = 1024 * 1024 * 1024;

/** Enforced by BigQuery itself as `maximumBytesBilled`. */
export const DEFAULT_BIGQUERY_MAX_BYTES_BILLED = 10 * GIB;

export const BIGQUERY_MAX_BYTES_PRESETS: readonly { bytes: number | null; label: string }[] = [
  { bytes: 1 * GIB, label: "1 GB" },
  { bytes: 10 * GIB, label: "10 GB" },
  { bytes: 100 * GIB, label: "100 GB" },
  { bytes: null, label: "No limit" },
];

export const BIGQUERY_PROJECT_ID_RE = /^[\w.:-]+$/;
export const BIGQUERY_DATASET_ID_RE = /^\w+$/;
export const BIGQUERY_TABLE_ID_RE = /^[\w-]+$/;

export type ParsedBigQueryRef = {
  projectId: string;
  datasetId: string;
  tableId: string;
  billingProjectId?: string;
};

export type BigQueryRefValidation =
  | { ok: true; ref: ParsedBigQueryRef }
  | { ok: false; error: string };

export function validateBigQueryParts(input: {
  projectId: string;
  datasetId: string;
  tableId: string;
  billingProjectId?: string | null;
}): BigQueryRefValidation {
  const projectId = input.projectId.trim();
  const datasetId = input.datasetId.trim();
  const tableId = input.tableId.trim();
  const billingRaw = typeof input.billingProjectId === "string" ? input.billingProjectId.trim() : "";

  if (!projectId) return { ok: false, error: "Enter a BigQuery project ID." };
  if (!BIGQUERY_PROJECT_ID_RE.test(projectId)) {
    return { ok: false, error: "Project ID may contain only letters, digits, underscores, hyphens, dots, and colons." };
  }
  if (!datasetId) return { ok: false, error: "Enter a BigQuery dataset ID." };
  if (!BIGQUERY_DATASET_ID_RE.test(datasetId)) {
    return { ok: false, error: "Dataset ID may contain only letters, digits, and underscores." };
  }
  if (!tableId) return { ok: false, error: "Enter a BigQuery table or view name." };
  if (!BIGQUERY_TABLE_ID_RE.test(tableId)) {
    return { ok: false, error: "Table ID may contain only letters, digits, underscores, and hyphens." };
  }
  if (billingRaw && !BIGQUERY_PROJECT_ID_RE.test(billingRaw)) {
    return { ok: false, error: "Billing project ID may contain only letters, digits, underscores, hyphens, dots, and colons." };
  }

  return {
    ok: true,
    ref: {
      projectId,
      datasetId,
      tableId,
      ...(billingRaw && billingRaw !== projectId ? { billingProjectId: billingRaw } : {}),
    },
  };
}

/** Splits on the last two dots: a domain-scoped project (`example.com:my-proj`) has a dot of its own. */
export function parseBigQueryTablePath(raw: string, billingProjectId?: string | null): BigQueryRefValidation {
  const cleaned = raw.trim().replace(/^`+|`+$/g, "").trim();
  if (!cleaned) return { ok: false, error: "Enter a table path as project.dataset.table." };
  const lastDot = cleaned.lastIndexOf(".");
  if (lastDot <= 0) return { ok: false, error: "Enter a full table path as project.dataset.table." };
  const secondLastDot = cleaned.lastIndexOf(".", lastDot - 1);
  if (secondLastDot <= 0) return { ok: false, error: "Enter a full table path as project.dataset.table." };

  const projectId = cleaned.slice(0, secondLastDot).replace(/`/g, "");
  const datasetId = cleaned.slice(secondLastDot + 1, lastDot).replace(/`/g, "");
  const tableId = cleaned.slice(lastDot + 1).replace(/`/g, "");
  return validateBigQueryParts({ projectId, datasetId, tableId, billingProjectId });
}

export type MergeBigQueryFieldsResult = {
  fields: Field[];
  added: number;
  removed: number;
  updated: number;
};

/** Keeps the author's edits to existing fields and every calculated field. */
export function mergeBigQueryFields(
  existing: readonly Field[],
  synced: readonly Field[],
): MergeBigQueryFieldsResult {
  const existingPhysical = new Map<string, Field>();
  const calculated: Field[] = [];
  for (const field of existing) {
    if (isCalculatedField(field)) calculated.push(field);
    else existingPhysical.set(field.id, field);
  }

  const syncedIds = new Set<string>();
  const mergedPhysical: Field[] = [];
  let added = 0;
  let updated = 0;

  for (const next of synced) {
    syncedIds.add(next.id);
    const prev = existingPhysical.get(next.id);
    if (!prev) {
      mergedPhysical.push(next);
      added++;
      continue;
    }

    const typeChanged = prev.type !== next.type;
    const nativeChanged = prev.nativeType !== next.nativeType;
    if (typeChanged || nativeChanged) updated++;

    const merged: Field = {
      id: next.id,
      sourceName: next.sourceName,
      name: prev.name,
      type: next.type,
      role: typeChanged ? next.role : prev.role,
      ...(next.nativeType !== undefined && { nativeType: next.nativeType }),
      ...(prev.description !== undefined
        ? { description: prev.description }
        : next.description !== undefined
          ? { description: next.description }
          : {}),
      ...(prev.numberFormat !== undefined && next.type === "number" && { numberFormat: prev.numberFormat }),
      ...(prev.currency !== undefined && next.type === "number" && { currency: prev.currency }),
      ...(prev.semantic !== undefined && SEMANTIC_TYPE[prev.semantic] === next.type && { semantic: prev.semantic }),
      ...(next.type === "number"
        ? { defaultAgg: prev.defaultAgg ?? next.defaultAgg ?? "sum" }
        : prev.defaultAgg !== undefined && !typeChanged
          ? { defaultAgg: prev.defaultAgg }
          : {}),
    };
    mergedPhysical.push(merged);
  }

  let removed = 0;
  for (const id of existingPhysical.keys()) {
    if (!syncedIds.has(id)) removed++;
  }

  return {
    fields: [...mergedPhysical, ...calculated],
    added,
    removed,
    updated,
  };
}

export function formatMaxBytesBilled(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "No limit";
  if (bytes >= GIB && bytes % GIB === 0) return `${bytes / GIB} GB`;
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GB`;
  const mib = 1024 * 1024;
  if (bytes >= mib) return `${Math.round(bytes / mib)} MB`;
  return `${bytes.toLocaleString("en-US")} B`;
}
