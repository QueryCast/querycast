/** Imported by the server too: no browser-only code. */
export const GIB = 1024 * 1024 * 1024;

/** Enforced by BigQuery itself as `maximumBytesBilled`. */
export const DEFAULT_BIGQUERY_MAX_BYTES_BILLED = GIB;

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

export type BigQueryDetails = { maxBytesBilled: number | null; billingProjectId: string | null; location: string | null };

/** A BigQuery binding's own settings, as the server sends them to editors. */
export function readBigQueryDetails(details: Record<string, unknown>): BigQueryDetails {
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  const max = details.maxBytesBilled;
  return {
    maxBytesBilled: max === null || (typeof max === "number" && max > 0) ? max : DEFAULT_BIGQUERY_MAX_BYTES_BILLED,
    billingProjectId: text(details.billingProjectId),
    location: text(details.location),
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
