/** BigQuery's setup: which tables, billing settings and errors. It reads with the owner's Google account. */
import { BIGQUERY_PROJECT_ID_RE, DEFAULT_BIGQUERY_MAX_BYTES_BILLED, validateBigQueryParts } from "../../src/data/bigquery";
import type { AppDeps } from "../app";
import { createCredentials } from "../google/credentials";
import { BIGQUERY_READONLY_SCOPE } from "../google/google";
import { createTokenMinter } from "../google/tokenCache";
import type { LiveConnector, Refusal } from "../live/connector";
import { inactiveCredentials } from "../routes/bindings";
import { credentialFailure, googleConnectEnabled } from "../routes/google";
import { BigQueryError, createBigQueryApi } from "./client";
import { bigqueryBackend, type BigQueryTarget } from "./service";

const refuse = (error: string): { refusal: Refusal } => ({ refusal: { status: 400, error } });

/** `undefined`: the body doesn't say. `null`: no limit. */
function readMaxBytesBilled(raw: unknown): { value: number | null | undefined } | { refusal: Refusal } {
  if (raw === undefined || raw === null) return { value: raw };
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return { value: raw };
  return refuse("maxBytesBilled must be a positive integer or null (no limit).");
}

/** Null when Google connection isn't set up on this server. */
export function bigqueryConnector(deps: AppDeps): LiveConnector<BigQueryTarget> | null {
  const { db, log, googleConnect } = deps;
  if (!googleConnect || !googleConnectEnabled(deps)) return null;
  const { api, cipher, tokenCache } = googleConnect;
  const bq = googleConnect.bigqueryApi ?? createBigQueryApi();
  const credentials = createCredentials(db, cipher, deps.now ?? (() => new Date()), (owner) => tokenCache?.invalidate(owner));
  const minter = createTokenMinter({ credentials, api, cache: tokenCache, log });
  const withToken = <T>(owner: string, use: (accessToken: string) => Promise<T>) =>
    minter.withAccessToken(owner, ({ accessToken }) => use(accessToken), BIGQUERY_READONLY_SCOPE);

  return {
    id: "bigquery",
    backend: bigqueryBackend({ db, bq, minter }),
    rebindForbiddenMessage:
        "Only the person whose Google account is connected to this BigQuery source can change its table, billing project or byte cap, or switch it to Live.",

    async readTarget(body, _owner, existing) {
      const text = (value: unknown) => (typeof value === "string" ? value : "");
      const parts = validateBigQueryParts({
        projectId: text(body.projectId),
        datasetId: text(body.datasetId),
        tableId: text(body.tableId),
        billingProjectId: text(body.billingProjectId),
      });
      if (!parts.ok) return refuse(parts.error);
      const maxBytes = readMaxBytesBilled(body.maxBytesBilled);
      if ("refusal" in maxBytes) return maxBytes;
      const kept = existing ? existing.target.maxBytesBilled : DEFAULT_BIGQUERY_MAX_BYTES_BILLED;
      return {
        connectionId: null,
        target: {
          projectId: parts.ref.projectId,
          datasetId: parts.ref.datasetId,
          tableId: parts.ref.tableId,
          billingProjectId: parts.ref.billingProjectId ?? null,
          location: null,
          maxBytesBilled: maxBytes.value === undefined ? kept : maxBytes.value,
        },
      };
    },

    readChange(body, { target: current }) {
      const target: Partial<BigQueryTarget> = {};
      if ("maxBytesBilled" in body) {
        const maxBytes = readMaxBytesBilled(body.maxBytesBilled);
        if ("refusal" in maxBytes) return maxBytes;
        target.maxBytesBilled = maxBytes.value ?? null;
      }
      if ("billingProjectId" in body) {
        const raw = body.billingProjectId ?? "";
        const id = typeof raw === "string" ? raw.trim() : null;
        if (id === null || (id !== "" && !BIGQUERY_PROJECT_ID_RE.test(id))) return refuse("billingProjectId must be a valid BigQuery project ID or null.");
        target.billingProjectId = id !== "" && id !== current.projectId ? id : null;
      }
      if (Object.keys(target).length === 0) return null;
      const billingChanged = "billingProjectId" in target && target.billingProjectId !== current.billingProjectId;
      return {
        target,
        ownerOnly: billingChanged || ("maxBytesBilled" in target && target.maxBytesBilled !== current.maxBytesBilled),
        startsRevision: billingChanged,
      };
    },

    async describe({ credentialOwner, target }) {
      const { fields, rowCount, skipped, location } = await withToken(credentialOwner, (token) => bq.getTable(token, target));
      return { fields, rowCount, skipped, target: { location } };
    },

    preview: ({ credentialOwner, target }) =>
      withToken(credentialOwner, async (token) => {
        const table = await bq.getTable(token, target);
        if (table.tableType === "VIEW") {
          throw new BigQueryError("invalid_query", "Preview isn't available for BigQuery views.", 400, "viewPreviewUnsupported");
        }
        return bq.listTableData(token, target, table.schemaFields, 20);
      }),

    refuse: (binding) =>
      binding.lastErrorReason === "account_replaced"
        ? { status: 409, error: "The Google account that connected this BigQuery table was replaced. Reconnect it first.", code: "account_replaced" }
        : null,

    details: async ({ target: { maxBytesBilled, billingProjectId, location } }) => ({ maxBytesBilled, billingProjectId, location }),

    brokenOwners: (owners) => inactiveCredentials(db, owners),

    failure(c, error, what) {
      if (!(error instanceof BigQueryError)) return credentialFailure(c, error, log, `bigquery:${what}`);
      log.warn(`BigQuery ${what} failed (${error.kind}, HTTP ${error.status}): ${error.reason ?? "unknown"}`);
      switch (error.kind) {
        case "no_access":
          return c.json({ error: "Your Google account doesn't have permission to read that BigQuery table.", code: "no_access" }, 403);
        case "not_found":
          return c.json({ error: "That BigQuery table or dataset could not be found. Check the project, dataset, and table names.", code: "not_found" }, 404);
        case "unsupported_table_type":
        case "invalid_query":
          // oxlint-disable-next-line querycast/no-raw-error-to-client -- only an editor binding or previewing the table sees this, and the text says what to fix
          return c.json({ error: error.message, code: error.kind }, 400);
        case "rate_limited":
          if (error.retryAfterSeconds) c.header("retry-after", String(error.retryAfterSeconds));
          return c.json({ error: "BigQuery rate limit reached. Try again in a moment.", code: "rate_limited" }, 429);
        case "quota_exceeded":
          return c.json({ error: "BigQuery quota exceeded. Try again later.", code: "quota_exceeded" }, 429);
        default:
          return c.json({ error: "BigQuery couldn't complete this request. Try again.", code: error.kind }, 502);
      }
    },
  };
}
