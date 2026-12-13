import { Hono, type Context } from "hono";
import {
  BIGQUERY_FRESHNESS_CHOICES,
  BIGQUERY_PROJECT_ID_RE,
  isBigQueryFreshnessChoice,
  validateBigQueryParts,
} from "../../src/data/bigquery";
import { isBrokenReason, type BrokenReason } from "../../src/data/refreshRules";
import { allows } from "../access";
import type { AppBindings, AppDeps } from "../app";
import { dataSourceIdsOf } from "../bindings/store";
import { inactiveCredentials, ownerNames } from "./bindings";
import { BigQueryError, createBigQueryApi } from "../bigquery/client";
import { OWNER_CANNOT_EDIT_MESSAGE } from "../bigquery/service";
import { credentialStillEdits, type EditAccessDeps } from "../bindings/editAccess";
import { admitsEmail } from "../auth";
import {
  deleteBigQueryBinding,
  getBigQueryBinding,
  listBigQueryBindings,
  recordBigQueryBindingError,
  refreshBigQueryBindingRevision,
  updateBigQueryBindingSettings,
  upsertBigQueryBinding,
  type BigQueryBinding,
} from "../bigquery/store";
import { createCredentials } from "../google/credentials";
import { BIGQUERY_READONLY_SCOPE } from "../google/google";
import { createTokenMinter } from "../google/tokenCache";
import { createGuard, FORBIDDEN } from "./guard";
import { credentialFailure, credentialOwner, CROSS_SITE, crossSite, googleConnectEnabled } from "./google";

const NOT_SET_UP = { error: "Google connection is not set up on this server" } as const;
const NOT_FOUND = { error: "Report not found" } as const;
const NOT_BOUND = { error: "This BigQuery data source is not connected on the server.", code: "not_bound" } as const;
const REBIND_FORBIDDEN =
  "Only the person whose Google account is connected to this BigQuery source can change its table, billing project or byte cap, or switch it to Live.";
const DATA_SOURCE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export type BigQueryBindingFailure = {
  kind: "broken";
  /** `not_editor`: the Google account it runs on belongs to someone who can no longer edit the report. */
  reason: BrokenReason | "not_editor";
  failedAt: string | null;
};

export type BigQueryBindingView = {
  freshnessSeconds: number;
  maxBytesBilled?: number | null;
  billingProjectId?: string | null;
  location?: string | null;
  revision: number;
  lastSyncedAt: string | null;
  canRebind?: boolean;
  owner?: string;
  failure?: BigQueryBindingFailure;
};

function bindingViewOf(
  binding: BigQueryBinding,
  opts: { isEditor: boolean; viewerOwner: string | null; ownerEmail?: string; credentialBroken: boolean },
): BigQueryBindingView {
  if (!opts.isEditor) {
    return {
      freshnessSeconds: binding.freshnessSeconds,
      revision: binding.revision,
      lastSyncedAt: binding.lastSyncedAt,
    };
  }
  const canRebind = Boolean(opts.viewerOwner && binding.credentialOwner === opts.viewerOwner);
  let failure: BigQueryBindingFailure | undefined;
  if (isBrokenReason(binding.lastErrorReason) || binding.lastErrorReason === "not_editor") {
    failure = { kind: "broken", reason: binding.lastErrorReason, failedAt: binding.lastErrorAt };
  } else if (opts.credentialBroken) {
    failure = { kind: "broken", reason: "credential_broken", failedAt: binding.lastErrorAt };
  }
  return {
    freshnessSeconds: binding.freshnessSeconds,
    maxBytesBilled: binding.maxBytesBilled,
    billingProjectId: binding.billingProjectId,
    location: binding.location,
    revision: binding.revision,
    lastSyncedAt: binding.lastSyncedAt,
    canRebind,
    ...(!canRebind && opts.ownerEmail && { owner: opts.ownerEmail }),
    ...(failure && { failure }),
  };
}

function bigqueryRouteFailure(c: Context<AppBindings>, error: unknown, deps: Pick<AppDeps, "log">, what: string) {
  if (error instanceof BigQueryError) {
    deps.log.warn(`BigQuery ${what} failed (${error.kind}, HTTP ${error.status}): ${error.reason ?? "unknown"}`);
    if (error.kind === "no_access") {
      return c.json({ error: "Your Google account doesn't have permission to read that BigQuery table.", code: "no_access" }, 403);
    }
    if (error.kind === "not_found") {
      return c.json({ error: "That BigQuery table or dataset could not be found. Check the project, dataset, and table names.", code: "not_found" }, 404);
    }
    if (error.kind === "unsupported_table_type") {
      // oxlint-disable-next-line querycast/no-raw-error-to-client -- our own wording from getTable, and only editors reach this route
      return c.json({ error: error.message, code: "unsupported_table_type" }, 400);
    }
    if (error.kind === "rate_limited") {
      if (error.retryAfterSeconds) c.header("retry-after", String(error.retryAfterSeconds));
      return c.json({ error: "BigQuery rate limit reached. Try again in a moment.", code: "rate_limited" }, 429);
    }
    if (error.kind === "quota_exceeded") {
      return c.json({ error: "BigQuery quota exceeded. Try again later.", code: "quota_exceeded" }, 429);
    }
    if (error.kind === "invalid_query") {
      // oxlint-disable-next-line querycast/no-raw-error-to-client -- only an editor binding or previewing the table sees this, and BigQuery's text says what to fix
      return c.json({ error: error.message, code: "invalid_query" }, 400);
    }
    return c.json({ error: "BigQuery couldn't complete this request. Try again.", code: error.kind }, 502);
  }
  return credentialFailure(c, error, deps.log, `bigquery:${what}`);
}

function readOptionalMaxBytesBilled(raw: unknown): { ok: true; value: number | null | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return { ok: true, value: raw };
  return { ok: false, error: "maxBytesBilled must be a positive integer or null (no limit)." };
}

export function bigqueryRoutes(deps: AppDeps): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  const { db, settings, log, googleConnect } = deps;
  const prefix = "/api/reports/:reportId/bigquery/*";
  if (!googleConnect || !googleConnectEnabled(deps)) {
    app.all(prefix, (c) => c.json(NOT_SET_UP, 404));
    return app;
  }

  const nowFn = deps.now ?? (() => new Date());
  const guard = createGuard(deps);
  const { api, cipher, tokenCache } = googleConnect;
  const bq = googleConnect.bigqueryApi ?? createBigQueryApi();
  const credentials = createCredentials(db, cipher, nowFn, (owner) => tokenCache?.invalidate(owner));
  const minter = createTokenMinter({ credentials, api, cache: tokenCache, log });
  const admits = admitsEmail(settings);
  const editAccess: EditAccessDeps = { auth: settings.auth, ...(admits && { admits }), now: nowFn };

  /** Refresh now and preview spend the binding owner's Google access too. */
  async function ownerCannotEdit(c: Context<AppBindings>, binding: BigQueryBinding, workspaceId: string): Promise<Response | null> {
    if (await credentialStillEdits(db, editAccess, { credentialOwner: binding.credentialOwner, reportId: binding.reportId, workspaceId })) {
      return null;
    }
    await recordBigQueryBindingError(db, binding.reportId, binding.dataSourceId, "not_editor", nowFn());
    return c.json({ error: OWNER_CANNOT_EDIT_MESSAGE, code: "not_editor" }, 409);
  }

  app.use(prefix, async (c, next) => {
    if (!c.get("principal")) return c.json({ error: "Unauthorized" }, 401);
    if (c.req.method !== "GET" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
    return next();
  });

  async function requireEditor(c: Context<AppBindings>, reportId: string, dataSourceId?: string) {
    if (dataSourceId !== undefined && !DATA_SOURCE_ID.test(dataSourceId)) {
      return c.json({ error: "Not a data source id" }, 400);
    }
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const owner = credentialOwner(c.get("principal"));
    if (!allows(scope.access, "edit") || !owner) return c.json(FORBIDDEN, 403);
    return { scope, owner };
  }

  app.post("/api/reports/:reportId/bigquery/bind", async (c) => {
    c.header("cache-control", "no-store");
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "Expected JSON body" }, 400);
    const reportId = c.req.param("reportId");
    const dataSourceId = typeof body.dataSourceId === "string" ? body.dataSourceId : "";
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;

    const validated = validateBigQueryParts({
      projectId: typeof body.projectId === "string" ? body.projectId : "",
      datasetId: typeof body.datasetId === "string" ? body.datasetId : "",
      tableId: typeof body.tableId === "string" ? body.tableId : "",
      billingProjectId: typeof body.billingProjectId === "string" ? body.billingProjectId : null,
    });
    if (!validated.ok) return c.json({ error: validated.error }, 400);

    let freshnessSeconds: number | undefined;
    if (body.freshnessSeconds !== undefined) {
      if (!isBigQueryFreshnessChoice(body.freshnessSeconds)) {
        return c.json({ error: `freshnessSeconds must be one of ${BIGQUERY_FRESHNESS_CHOICES.join(", ")}` }, 400);
      }
      freshnessSeconds = body.freshnessSeconds;
    }
    const maxBytes = readOptionalMaxBytesBilled(body.maxBytesBilled);
    if (!maxBytes.ok) return c.json({ error: maxBytes.error }, 400);

    const existing = await getBigQueryBinding(db, reportId, dataSourceId);
    // Another editor may take the source over only once its owner can no longer edit the report (`not_editor`).
    if (
      existing &&
      existing.credentialOwner !== auth.owner &&
      (await credentialStillEdits(db, editAccess, { credentialOwner: existing.credentialOwner, reportId, workspaceId: auth.scope.workspaceId }))
    ) {
      return c.json({ error: REBIND_FORBIDDEN, code: "rebind_forbidden" }, 403);
    }

    try {
      const table = await minter.withAccessToken(
        auth.owner,
        ({ accessToken }) => bq.getTable(accessToken, validated.ref),
        BIGQUERY_READONLY_SCOPE,
      );
      const binding = await upsertBigQueryBinding(
        db,
        {
          reportId,
          dataSourceId,
          credentialOwner: auth.owner,
          projectId: validated.ref.projectId,
          datasetId: validated.ref.datasetId,
          tableId: validated.ref.tableId,
          billingProjectId: validated.ref.billingProjectId ?? null,
          location: table.location,
          ...(freshnessSeconds !== undefined && { freshnessSeconds }),
          ...(maxBytes.value !== undefined && { maxBytesBilled: maxBytes.value }),
        },
        nowFn(),
      );
      return c.json({
        binding: bindingViewOf(binding, { isEditor: true, viewerOwner: auth.owner, credentialBroken: false }),
        fields: table.fields,
        rowCount: table.rowCount,
        location: table.location,
        skipped: table.skipped,
      });
    } catch (error) {
      return bigqueryRouteFailure(c, error, deps, "bind");
    }
  });

  app.get("/api/reports/:reportId/bigquery/bindings", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    const principal = c.get("principal")!;
    const isEditor = allows(scope.access, "edit") && principal.kind !== "share-link";
    const viewerOwner = credentialOwner(principal);

    let bindings = await listBigQueryBindings(db, reportId);
    if (!isEditor) {
      const reportRow = await db.selectFrom("reports").select("json").where("id", "=", reportId).executeTakeFirst();
      const ids = reportRow ? dataSourceIdsOf(reportRow.json) : new Set<string>();
      bindings = bindings.filter((b) => ids.has(b.dataSourceId));
    }

    const brokenCreds = isEditor ? await inactiveCredentials(db, bindings.map((b) => b.credentialOwner)) : new Set<string>();
    const foreignIds =
      isEditor && viewerOwner
        ? bindings.filter((b) => b.credentialOwner !== viewerOwner).map((b) => b.credentialOwner)
        : [];
    const owners = foreignIds.length > 0 ? await ownerNames(db, foreignIds) : new Map<string, string>();

    const out: Record<string, BigQueryBindingView> = {};
    for (const binding of bindings) {
      out[binding.dataSourceId] = bindingViewOf(binding, {
        isEditor,
        viewerOwner,
        ownerEmail: owners.get(binding.credentialOwner),
        credentialBroken: brokenCreds.has(binding.credentialOwner),
      });
    }
    return c.json({ bindings: out });
  });

  app.patch("/api/reports/:reportId/bigquery/bindings/:dataSourceId", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const dataSourceId = c.req.param("dataSourceId");
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;

    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "Expected JSON body" }, 400);

    const patch: { freshnessSeconds?: number; maxBytesBilled?: number | null; billingProjectId?: string | null } = {};
    if ("freshnessSeconds" in body) {
      if (!isBigQueryFreshnessChoice(body.freshnessSeconds)) {
        return c.json({ error: `freshnessSeconds must be one of ${BIGQUERY_FRESHNESS_CHOICES.join(", ")}` }, 400);
      }
      patch.freshnessSeconds = body.freshnessSeconds;
    }
    if ("maxBytesBilled" in body) {
      const parsed = readOptionalMaxBytesBilled(body.maxBytesBilled);
      if (!parsed.ok) return c.json({ error: parsed.error }, 400);
      patch.maxBytesBilled = parsed.value ?? null;
    }
    if ("billingProjectId" in body) {
      const raw = body.billingProjectId;
      if (raw === null || raw === "") {
        patch.billingProjectId = null;
      } else if (typeof raw === "string" && BIGQUERY_PROJECT_ID_RE.test(raw.trim())) {
        patch.billingProjectId = raw.trim();
      } else {
        return c.json({ error: "billingProjectId must be a valid BigQuery project ID or null." }, 400);
      }
    }
    if (Object.keys(patch).length === 0) {
      return c.json({ error: "Send at least one setting to update (freshnessSeconds, maxBytesBilled, or billingProjectId)." }, 400);
    }

    const existing = await getBigQueryBinding(db, reportId, dataSourceId);
    if (!existing) return c.json(NOT_BOUND, 404);
    // The billing project, the byte cap and switching to Live spend the connection owner's money: only they may change
    // them.
    const ownerOnlyChange =
      ("billingProjectId" in patch && patch.billingProjectId !== existing.billingProjectId) ||
      ("maxBytesBilled" in patch && patch.maxBytesBilled !== existing.maxBytesBilled) ||
      (patch.freshnessSeconds === 0 && existing.freshnessSeconds !== 0);
    if (ownerOnlyChange && existing.credentialOwner !== auth.owner) {
      return c.json({ error: REBIND_FORBIDDEN, code: "rebind_forbidden" }, 403);
    }

    const updated = await updateBigQueryBindingSettings(db, reportId, dataSourceId, patch, nowFn());
    if (!updated) return c.json(NOT_BOUND, 404);
    const brokenCreds = await inactiveCredentials(db, [updated.credentialOwner]);
    const owners =
      updated.credentialOwner !== auth.owner ? await ownerNames(db, [updated.credentialOwner]) : new Map<string, string>();
    return c.json({
      binding: bindingViewOf(updated, {
        isEditor: true,
        viewerOwner: auth.owner,
        ownerEmail: owners.get(updated.credentialOwner),
        credentialBroken: brokenCreds.has(updated.credentialOwner),
      }),
    });
  });

  app.post("/api/reports/:reportId/bigquery/bindings/:dataSourceId/refresh", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const dataSourceId = c.req.param("dataSourceId");
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;

    const existing = await getBigQueryBinding(db, reportId, dataSourceId);
    if (!existing) return c.json(NOT_BOUND, 404);
    if (existing.lastErrorReason === "account_replaced") {
      return c.json(
        { error: "The Google account that connected this BigQuery table was replaced. Reconnect it first.", code: "account_replaced" },
        409,
      );
    }
    const refused = await ownerCannotEdit(c, existing, auth.scope.workspaceId);
    if (refused) return refused;

    try {
      const table = await minter.withAccessToken(
        existing.credentialOwner,
        ({ accessToken }) => bq.getTable(accessToken, existing),
        BIGQUERY_READONLY_SCOPE,
      );
      const updated = await refreshBigQueryBindingRevision(db, reportId, dataSourceId, { location: table.location }, nowFn());
      if (!updated) return c.json(NOT_BOUND, 404);
      const owners =
        updated.credentialOwner !== auth.owner ? await ownerNames(db, [updated.credentialOwner]) : new Map<string, string>();
      return c.json({
        binding: bindingViewOf(updated, {
          isEditor: true,
          viewerOwner: auth.owner,
          ownerEmail: owners.get(updated.credentialOwner),
          credentialBroken: false,
        }),
        fields: table.fields,
        rowCount: table.rowCount,
        location: table.location,
        skipped: table.skipped,
      });
    } catch (error) {
      if (error instanceof BigQueryError && (error.kind === "no_access" || error.kind === "not_found")) {
        await recordBigQueryBindingError(db, reportId, dataSourceId, error.kind, nowFn()).catch(() => undefined);
      }
      return bigqueryRouteFailure(c, error, deps, "refresh");
    }
  });

  app.delete("/api/reports/:reportId/bigquery/bindings/:dataSourceId", async (c) => {
    const reportId = c.req.param("reportId");
    const dataSourceId = c.req.param("dataSourceId");
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;
    const existing = await getBigQueryBinding(db, reportId, dataSourceId);
    if (existing && existing.credentialOwner !== auth.owner) {
      return c.json({ error: REBIND_FORBIDDEN, code: "rebind_forbidden" }, 403);
    }
    await deleteBigQueryBinding(db, reportId, dataSourceId);
    return c.body(null, 204);
  });

  app.post("/api/reports/:reportId/bigquery/bindings/:dataSourceId/preview", async (c) => {
    c.header("cache-control", "no-store");
    const reportId = c.req.param("reportId");
    const dataSourceId = c.req.param("dataSourceId");
    const auth = await requireEditor(c, reportId, dataSourceId);
    if (auth instanceof Response) return auth;

    const existing = await getBigQueryBinding(db, reportId, dataSourceId);
    if (!existing) return c.json(NOT_BOUND, 404);
    if (existing.lastErrorReason === "account_replaced") {
      return c.json(
        { error: "The Google account that connected this BigQuery table was replaced. Reconnect it first.", code: "account_replaced" },
        409,
      );
    }
    const refused = await ownerCannotEdit(c, existing, auth.scope.workspaceId);
    if (refused) return refused;

    try {
      const preview = await minter.withAccessToken(
        existing.credentialOwner,
        async ({ accessToken }) => {
          const table = await bq.getTable(accessToken, existing);
          if (table.tableType === "VIEW") {
            throw new BigQueryError("invalid_query", "Preview isn't available for BigQuery views.", 400, "viewPreviewUnsupported");
          }
          return bq.listTableData(accessToken, existing, table.schemaFields, 20);
        },
        BIGQUERY_READONLY_SCOPE,
      );
      return c.json(preview);
    } catch (error) {
      return bigqueryRouteFailure(c, error, deps, "preview");
    }
  });

  return app;
}
