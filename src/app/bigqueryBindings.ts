import { create } from "zustand";
import {
  DEFAULT_BIGQUERY_FRESHNESS_SECONDS,
  DEFAULT_BIGQUERY_MAX_BYTES_BILLED,
  isBigQueryFreshnessChoice,
} from "../data/bigquery";
import { isBrokenReason, isCredentialReason, type BrokenReason } from "../data/refreshRules";
import type { Field } from "../document/types";
import { SHARE_TOKEN_HEADER } from "../persistence/httpRepositories";
import type { QueryResult } from "../query/result";
import type { GoogleConnectionDeps } from "./googleConnection";
import type { BindingStatusDeps } from "./sheetBindings";

export type BigQueryBindingFailure = {
  kind: "broken";
  /** `not_editor`: the Google account it runs on belongs to someone who can no longer edit the report. */
  reason: BrokenReason | "not_editor";
  failedAt: string | null;
};

export type BigQueryBindingState = {
  freshnessSeconds: number;
  maxBytesBilled: number | null;
  billingProjectId: string | null;
  location: string | null;
  revision: number;
  lastSyncedAt: string | null;
  canRebind: boolean;
  owner?: string;
  failure?: BigQueryBindingFailure;
};

export type SkippedColumn = { name: string; type: string };

export type BindBigQueryInput = {
  dataSourceId: string;
  projectId: string;
  datasetId: string;
  tableId: string;
  billingProjectId?: string | null;
  freshnessSeconds?: number;
  maxBytesBilled?: number | null;
};

export type BindBigQueryResult =
  | {
      ok: true;
      binding: BigQueryBindingState;
      fields: Field[];
      rowCount: number | null;
      location: string | null;
      skipped: SkippedColumn[];
    }
  | { ok: false; error: string; code?: string; scope?: string };

export type UpdateBigQueryPatch = {
  freshnessSeconds?: number;
  maxBytesBilled?: number | null;
  billingProjectId?: string | null;
};

export type UpdateBigQueryResult =
  | { ok: true; binding: BigQueryBindingState }
  | { ok: false; error: string; code?: string };

export type PreviewBigQueryResult =
  | { ok: true; result: QueryResult }
  | { ok: false; error: string; code?: string };

const UNREACHABLE = "Couldn't reach the server. Check your connection and try again.";
const enc = encodeURIComponent;

function errorOf(json: Record<string, unknown> | null, status: number): string {
  return typeof json?.error === "string" && json.error ? json.error : `The server answered ${status}. Try again.`;
}

function codeOf(json: Record<string, unknown> | null): string | undefined {
  return typeof json?.code === "string" ? json.code : undefined;
}

function readFailure(raw: unknown): BigQueryBindingFailure | undefined {
  const f = raw as { kind?: unknown; reason?: unknown; failedAt?: unknown } | null;
  if (!f || typeof f !== "object" || f.kind !== "broken" || !(isBrokenReason(f.reason) || f.reason === "not_editor")) return undefined;
  return { kind: "broken", reason: f.reason, failedAt: typeof f.failedAt === "string" ? f.failedAt : null };
}

export function readBigQueryBinding(raw: unknown): BigQueryBindingState | null {
  const b = raw as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return null;
  const freshness = isBigQueryFreshnessChoice(b.freshnessSeconds)
    ? b.freshnessSeconds
    : DEFAULT_BIGQUERY_FRESHNESS_SECONDS;
  const maxBytes =
    b.maxBytesBilled === null
      ? null
      : typeof b.maxBytesBilled === "number" && Number.isFinite(b.maxBytesBilled) && b.maxBytesBilled > 0
        ? b.maxBytesBilled
        : DEFAULT_BIGQUERY_MAX_BYTES_BILLED;
  const failure = readFailure(b.failure);
  const owner = typeof b.owner === "string" && b.owner.trim() ? b.owner.trim() : undefined;
  return {
    freshnessSeconds: freshness,
    maxBytesBilled: maxBytes,
    billingProjectId: typeof b.billingProjectId === "string" && b.billingProjectId ? b.billingProjectId : null,
    location: typeof b.location === "string" && b.location ? b.location : null,
    revision: typeof b.revision === "number" && Number.isFinite(b.revision) ? b.revision : 1,
    lastSyncedAt: typeof b.lastSyncedAt === "string" ? b.lastSyncedAt : null,
    canRebind: b.canRebind !== false,
    ...(owner && { owner }),
    ...(failure && { failure }),
  };
}

function readSkipped(raw: unknown): SkippedColumn[] {
  if (!Array.isArray(raw)) return [];
  const out: SkippedColumn[] = [];
  for (const item of raw) {
    const entry = item as { name?: unknown; type?: unknown } | null;
    if (entry && typeof entry.name === "string" && typeof entry.type === "string") {
      out.push({ name: entry.name, type: entry.type });
    }
  }
  return out;
}

async function call(
  deps: GoogleConnectionDeps,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null } | null> {
  const headers = new Headers({ "x-requested-with": "QueryCast" });
  if (body !== undefined) headers.set("content-type", "application/json");
  try {
    const res = await deps.fetch(path, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (res.status === 204) return { status: 204, json: null };
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  } catch {
    return null;
  }
}

export async function bindBigQueryTable(
  deps: GoogleConnectionDeps,
  reportId: string,
  input: BindBigQueryInput,
): Promise<BindBigQueryResult> {
  const res = await call(deps, "POST", `/api/reports/${enc(reportId)}/bigquery/bind`, input);
  if (!res) return { ok: false, error: UNREACHABLE };
  if (res.status !== 200) {
    return {
      ok: false,
      error: errorOf(res.json, res.status),
      code: codeOf(res.json),
      ...(typeof res.json?.scope === "string" && { scope: res.json.scope }),
    };
  }
  const binding = readBigQueryBinding(res.json?.binding);
  const fields = Array.isArray(res.json?.fields) ? (res.json.fields as Field[]) : null;
  if (!binding || !fields) return { ok: false, error: "The server returned an unexpected BigQuery schema." };
  return {
    ok: true,
    binding,
    fields,
    rowCount: typeof res.json?.rowCount === "number" ? res.json.rowCount : null,
    location: typeof res.json?.location === "string" ? res.json.location : null,
    skipped: readSkipped(res.json?.skipped),
  };
}

export async function loadBigQueryBindings(
  deps: BindingStatusDeps,
  reportId: string,
): Promise<Record<string, BigQueryBindingState> | null> {
  const headers = new Headers();
  const share = deps.shareToken?.() ?? null;
  if (share) headers.set(SHARE_TOKEN_HEADER, share);
  try {
    const res = await deps.fetch(`/api/reports/${enc(reportId)}/bigquery/bindings`, { method: "GET", headers });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { bindings?: unknown } | null;
    if (!body?.bindings || typeof body.bindings !== "object") return null;
    const out: Record<string, BigQueryBindingState> = {};
    for (const [id, raw] of Object.entries(body.bindings as Record<string, unknown>)) {
      const parsed = readBigQueryBinding(raw);
      if (parsed) out[id] = parsed;
    }
    return out;
  } catch {
    return null;
  }
}

export async function updateBigQueryBinding(
  deps: GoogleConnectionDeps,
  reportId: string,
  dataSourceId: string,
  patch: UpdateBigQueryPatch,
): Promise<UpdateBigQueryResult> {
  const res = await call(
    deps,
    "PATCH",
    `/api/reports/${enc(reportId)}/bigquery/bindings/${enc(dataSourceId)}`,
    patch,
  );
  if (!res) return { ok: false, error: UNREACHABLE };
  if (res.status !== 200) return { ok: false, error: errorOf(res.json, res.status), code: codeOf(res.json) };
  const binding = readBigQueryBinding(res.json?.binding);
  if (!binding) return { ok: false, error: "The server returned an unexpected response." };
  return { ok: true, binding };
}

export async function refreshBigQueryBinding(
  deps: GoogleConnectionDeps,
  reportId: string,
  dataSourceId: string,
): Promise<BindBigQueryResult> {
  const res = await call(
    deps,
    "POST",
    `/api/reports/${enc(reportId)}/bigquery/bindings/${enc(dataSourceId)}/refresh`,
    {},
  );
  if (!res) return { ok: false, error: UNREACHABLE };
  if (res.status !== 200) {
    return {
      ok: false,
      error: errorOf(res.json, res.status),
      code: codeOf(res.json),
      ...(typeof res.json?.scope === "string" && { scope: res.json.scope }),
    };
  }
  const binding = readBigQueryBinding(res.json?.binding);
  const fields = Array.isArray(res.json?.fields) ? (res.json.fields as Field[]) : null;
  if (!binding || !fields) return { ok: false, error: "The server returned an unexpected BigQuery schema." };
  return {
    ok: true,
    binding,
    fields,
    rowCount: typeof res.json?.rowCount === "number" ? res.json.rowCount : null,
    location: typeof res.json?.location === "string" ? res.json.location : null,
    skipped: readSkipped(res.json?.skipped),
  };
}

export async function deleteBigQueryBinding(
  deps: GoogleConnectionDeps,
  reportId: string,
  dataSourceId: string,
): Promise<void> {
  await call(deps, "DELETE", `/api/reports/${enc(reportId)}/bigquery/bindings/${enc(dataSourceId)}`);
}

export async function fetchBigQueryPreview(
  deps: GoogleConnectionDeps,
  reportId: string,
  dataSourceId: string,
): Promise<PreviewBigQueryResult> {
  const res = await call(
    deps,
    "POST",
    `/api/reports/${enc(reportId)}/bigquery/bindings/${enc(dataSourceId)}/preview`,
    {},
  );
  if (!res) return { ok: false, error: UNREACHABLE };
  if (res.status !== 200) return { ok: false, error: errorOf(res.json, res.status), code: codeOf(res.json) };
  const columns = Array.isArray(res.json?.columns) ? (res.json.columns as string[]) : null;
  const rows = Array.isArray(res.json?.rows) ? (res.json.rows as unknown[][]) : null;
  if (!columns || !rows) return { ok: false, error: "The server returned an unexpected preview." };
  return { ok: true, result: { columns, rows } };
}

const BIGQUERY_FAILURE_TEXT: Partial<Record<BigQueryBindingFailure["reason"], string>> = {
  not_editor: "The Google account that connected this table can't edit this report any more",
  no_access: "The connected Google account can't read this table any more",
  not_found: "This BigQuery table or view can't be found any more",
  account_replaced: "The Google account that connected this table was replaced",
};

export function bigQueryFailureText(failure: BigQueryBindingFailure, viewer: { ownConnection: boolean; owner?: string }): string {
  // Its owner can't fix it: they no longer edit the report, so another editor connects the table with their own account.
  if (failure.reason === "not_editor") return `${BIGQUERY_FAILURE_TEXT.not_editor}. Reconnect it with your own Google account to run queries.`;
  const text = isCredentialReason(failure.reason)
    ? "Google connection expired"
    : (BIGQUERY_FAILURE_TEXT[failure.reason] ?? "This BigQuery table can't be queried");
  return viewer.ownConnection ? `${text}. Reconnect it to run queries.` : `${text} · Ask ${viewer.owner ?? "the connection's owner"} to reconnect it`;
}

export function loadBigQueryBindingsFor(
  deps: BindingStatusDeps,
  report: { id: string; dataSources: readonly { kind: string }[] },
  stillOpen: () => boolean,
): void {
  useBigQueryBindings.getState().reset();
  if (!report.dataSources.some((ds) => ds.kind === "bigquery")) return;
  void loadBigQueryBindings(deps, report.id).then((loaded) => {
    if (loaded && stillOpen()) useBigQueryBindings.getState().reset(loaded);
  });
}

export const useBigQueryBindings = create<{
  bindings: Record<string, BigQueryBindingState>;
  /** Whether `bindings` holds the server's answer for the open report (until then a missing binding means nothing). */
  loaded: boolean;
  reset(bindings?: Record<string, BigQueryBindingState>): void;
  set(dataSourceId: string, state: BigQueryBindingState): void;
  markNotEditor(dataSourceId: string): void;
  remove(dataSourceId: string): void;
  clearOwned(): void;
  clearReconnected(): void;
  markAccountReplaced(at: string): void;
}>((set) => ({
  bindings: {},
  loaded: false,
  reset: (bindings) => set({ bindings: bindings ? { ...bindings } : {}, loaded: bindings !== undefined }),
  set: (dataSourceId, state) =>
    set((current) => ({ bindings: { ...current.bindings, [dataSourceId]: state } })),
  markNotEditor: (dataSourceId) =>
    set((current) => {
      const entry = current.bindings[dataSourceId];
      if (!entry || entry.failure?.reason === "not_editor") return current;
      return {
        bindings: {
          ...current.bindings,
          [dataSourceId]: { ...entry, failure: { kind: "broken", reason: "not_editor", failedAt: new Date().toISOString() } },
        },
      };
    }),
  remove: (dataSourceId) =>
    set((current) => {
      if (!(dataSourceId in current.bindings)) return current;
      const next = { ...current.bindings };
      delete next[dataSourceId];
      return { bindings: next };
    }),
  clearOwned: () =>
    set((current) => ({
      bindings: Object.fromEntries(Object.entries(current.bindings).filter(([, entry]) => !entry.canRebind)),
    })),
  clearReconnected: () =>
    set((current) => ({
      bindings: Object.fromEntries(
        Object.entries(current.bindings).map(([id, entry]) => {
          if (!entry.canRebind || !entry.failure || !isCredentialReason(entry.failure.reason)) return [id, entry];
          const { failure: _cleared, ...rest } = entry;
          return [id, rest];
        }),
      ),
    })),
  markAccountReplaced: (at) =>
    set((current) => ({
      bindings: Object.fromEntries(
        Object.entries(current.bindings).map(([id, entry]) =>
          entry.canRebind
            ? [id, { ...entry, failure: { kind: "broken", reason: "account_replaced", failedAt: at } }]
            : [id, entry],
        ),
      ),
    })),
}));
