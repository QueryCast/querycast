import { create } from "zustand";
import { DEFAULT_BIGQUERY_FRESHNESS_SECONDS, isBigQueryFreshnessChoice } from "../data/bigquery";
import type { PostgresConnectionInput, PostgresSslMode } from "../data/postgres";
import { isBrokenReason, type BrokenReason } from "../data/refreshRules";
import type { Field } from "../document/types";
import { SHARE_TOKEN_HEADER } from "../persistence/httpRepositories";
import type { QueryResult } from "../query/result";
import type { SkippedColumn } from "./bigqueryBindings";
import type { BindingStatusDeps } from "./sheetBindings";

/** A connection the signed-in person saved. The server never sends its password back. */
export type PostgresConnection = {
  id: string;
  label: string;
  host: string;
  port: number;
  database: string;
  user: string;
  sslmode: PostgresSslMode;
};

export type PostgresRelation = { schema: string; name: string; kind: "table" | "view" };

export type PostgresBindingFailure = { kind: "broken"; reason: BrokenReason | "not_editor"; failedAt: string | null };

export type PostgresBindingState = {
  freshnessSeconds: number;
  revision: number;
  lastSyncedAt: string | null;
  canRebind: boolean;
  owner?: string;
  /** The connection's label, shown to its owner only. */
  connection?: string;
  failure?: PostgresBindingFailure;
};

/** Either a connection URL, or the parts; a blank password on an edit keeps the stored one. */
export type PostgresConnectionRequest = { url: string } | PostgresConnectionInput;

type Fail = { ok: false; error: string; code?: string };
type Deps = Pick<BindingStatusDeps, "fetch">;

const UNREACHABLE = "Couldn't reach the server. Check your connection and try again.";
const UNEXPECTED = "The server returned an unexpected response.";
const enc = encodeURIComponent;

async function call(
  deps: Deps,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null } | null> {
  const headers = new Headers({ "x-requested-with": "QueryCast" });
  if (body !== undefined) headers.set("content-type", "application/json");
  try {
    const res = await deps.fetch(path, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) });
    if (res.status === 204) return { status: 204, json: null };
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  } catch {
    return null;
  }
}

function failed(res: { status: number; json: Record<string, unknown> | null } | null): Fail {
  if (!res) return { ok: false, error: UNREACHABLE };
  const error = typeof res.json?.error === "string" && res.json.error ? res.json.error : `The server answered ${res.status}. Try again.`;
  return { ok: false, error, ...(typeof res.json?.code === "string" && { code: res.json.code }) };
}

function readConnection(raw: unknown): PostgresConnection | null {
  const c = raw as Partial<PostgresConnection> | null;
  if (!c || typeof c.id !== "string" || typeof c.label !== "string") return null;
  return {
    id: c.id,
    label: c.label,
    host: String(c.host ?? ""),
    port: typeof c.port === "number" ? c.port : 5432,
    database: String(c.database ?? ""),
    user: String(c.user ?? ""),
    sslmode: c.sslmode === "disable" || c.sslmode === "verify-full" ? c.sslmode : "require",
  };
}

function readRelations(raw: unknown): PostgresRelation[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const r = item as Partial<PostgresRelation> | null;
    return r && typeof r.schema === "string" && typeof r.name === "string" ? [{ schema: r.schema, name: r.name, kind: r.kind === "view" ? "view" : "table" } as const] : [];
  });
}

function readSkipped(raw: unknown): SkippedColumn[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const e = item as { name?: unknown; type?: unknown } | null;
    return e && typeof e.name === "string" && typeof e.type === "string" ? [{ name: e.name, type: e.type }] : [];
  });
}

export function readPostgresBinding(raw: unknown): PostgresBindingState | null {
  const b = raw as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return null;
  const f = b.failure as { kind?: unknown; reason?: unknown; failedAt?: unknown } | null | undefined;
  const reason = f?.reason;
  const failure: PostgresBindingFailure | undefined =
    f?.kind === "broken" && (isBrokenReason(reason) || reason === "not_editor")
      ? { kind: "broken", reason, failedAt: typeof f.failedAt === "string" ? f.failedAt : null }
      : undefined;
  return {
    freshnessSeconds: isBigQueryFreshnessChoice(b.freshnessSeconds) ? b.freshnessSeconds : DEFAULT_BIGQUERY_FRESHNESS_SECONDS,
    revision: typeof b.revision === "number" ? b.revision : 1,
    lastSyncedAt: typeof b.lastSyncedAt === "string" ? b.lastSyncedAt : null,
    canRebind: b.canRebind !== false,
    ...(typeof b.owner === "string" && b.owner && { owner: b.owner }),
    ...(typeof b.connection === "string" && b.connection && { connection: b.connection }),
    ...(failure && { failure }),
  };
}

export async function listPostgresConnections(deps: Deps): Promise<{ ok: true; connections: PostgresConnection[]; privateNetworks: "allow" | "deny" } | Fail> {
  const res = await call(deps, "GET", "/api/postgres/connections");
  if (res?.status !== 200 || !Array.isArray(res.json?.connections)) return failed(res);
  return {
    ok: true,
    connections: res.json.connections.map(readConnection).filter((c): c is PostgresConnection => c !== null),
    privateNetworks: res.json.privateNetworks === "deny" ? "deny" : "allow",
  };
}

export type SavedPostgresConnection = { ok: true; connection: PostgresConnection; tables: PostgresRelation[] };

/** Connects first: the server saves only a connection that works, and answers with the tables it can read. */
export async function savePostgresConnection(deps: Deps, request: PostgresConnectionRequest, id?: string): Promise<SavedPostgresConnection | Fail> {
  const res = await call(deps, id ? "PUT" : "POST", id ? `/api/postgres/connections/${enc(id)}` : "/api/postgres/connections", request);
  const connection = readConnection(res?.json?.connection);
  if (!res || (res.status !== 200 && res.status !== 201) || !connection) return failed(res);
  return { ok: true, connection, tables: readRelations(res.json?.tables) };
}

export async function deletePostgresConnection(deps: Deps, id: string): Promise<{ ok: true } | Fail> {
  const res = await call(deps, "DELETE", `/api/postgres/connections/${enc(id)}`);
  return res?.status === 204 ? { ok: true } : failed(res);
}

export async function listPostgresTables(deps: Deps, id: string): Promise<{ ok: true; tables: PostgresRelation[] } | Fail> {
  const res = await call(deps, "GET", `/api/postgres/connections/${enc(id)}/tables`);
  if (res?.status !== 200 || !Array.isArray(res.json?.tables)) return failed(res);
  return { ok: true, tables: readRelations(res.json.tables) };
}

export type BindPostgresResult = { ok: true; binding: PostgresBindingState; fields: Field[]; rowCount: number | null; skipped: SkippedColumn[] } | Fail;

function readBound(res: { status: number; json: Record<string, unknown> | null } | null): BindPostgresResult {
  if (res?.status !== 200) return failed(res);
  const binding = readPostgresBinding(res.json?.binding);
  const fields = Array.isArray(res.json?.fields) ? (res.json.fields as Field[]) : null;
  if (!binding || !fields) return { ok: false, error: UNEXPECTED };
  return { ok: true, binding, fields, rowCount: typeof res.json?.rowCount === "number" ? res.json.rowCount : null, skipped: readSkipped(res.json?.skipped) };
}

export async function bindPostgresTable(
  deps: Deps,
  reportId: string,
  input: { dataSourceId: string; connectionId: string; schema: string; table: string },
): Promise<BindPostgresResult> {
  return readBound(await call(deps, "POST", `/api/reports/${enc(reportId)}/postgres/bind`, input));
}

export async function refreshPostgresBinding(deps: Deps, reportId: string, dataSourceId: string): Promise<BindPostgresResult> {
  return readBound(await call(deps, "POST", `/api/reports/${enc(reportId)}/postgres/bindings/${enc(dataSourceId)}/refresh`, {}));
}

export async function updatePostgresFreshness(
  deps: Deps,
  reportId: string,
  dataSourceId: string,
  freshnessSeconds: number,
): Promise<{ ok: true; binding: PostgresBindingState } | Fail> {
  const res = await call(deps, "PATCH", `/api/reports/${enc(reportId)}/postgres/bindings/${enc(dataSourceId)}`, { freshnessSeconds });
  const binding = res?.status === 200 ? readPostgresBinding(res.json?.binding) : null;
  return binding ? { ok: true, binding } : failed(res);
}

export async function deletePostgresBinding(deps: Deps, reportId: string, dataSourceId: string): Promise<void> {
  await call(deps, "DELETE", `/api/reports/${enc(reportId)}/postgres/bindings/${enc(dataSourceId)}`);
}

export async function fetchPostgresPreview(deps: Deps, reportId: string, dataSourceId: string): Promise<{ ok: true; result: QueryResult } | Fail> {
  const res = await call(deps, "POST", `/api/reports/${enc(reportId)}/postgres/bindings/${enc(dataSourceId)}/preview`, {});
  if (res?.status !== 200) return failed(res);
  const columns = Array.isArray(res.json?.columns) ? (res.json.columns as string[]) : null;
  const rows = Array.isArray(res.json?.rows) ? (res.json.rows as unknown[][]) : null;
  return columns && rows ? { ok: true, result: { columns, rows } } : { ok: false, error: UNEXPECTED };
}

async function loadPostgresBindings(deps: BindingStatusDeps, reportId: string): Promise<Record<string, PostgresBindingState> | null> {
  const headers = new Headers();
  const share = deps.shareToken?.() ?? null;
  if (share) headers.set(SHARE_TOKEN_HEADER, share);
  try {
    const res = await deps.fetch(`/api/reports/${enc(reportId)}/postgres/bindings`, { method: "GET", headers });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { bindings?: unknown } | null;
    if (!body?.bindings || typeof body.bindings !== "object") return null;
    const out: Record<string, PostgresBindingState> = {};
    for (const [id, raw] of Object.entries(body.bindings as Record<string, unknown>)) {
      const parsed = readPostgresBinding(raw);
      if (parsed) out[id] = parsed;
    }
    return out;
  } catch {
    return null;
  }
}

export function loadPostgresBindingsFor(
  deps: BindingStatusDeps,
  report: { id: string; dataSources: readonly { kind: string }[] },
  stillOpen: () => boolean,
): void {
  usePostgresBindings.getState().reset();
  if (!report.dataSources.some((ds) => ds.kind === "postgres")) return;
  void loadPostgresBindings(deps, report.id).then((loaded) => {
    if (loaded && stillOpen()) usePostgresBindings.getState().reset(loaded);
  });
}

const FAILURE_TEXT: Partial<Record<PostgresBindingFailure["reason"], string>> = {
  not_editor: "The person who connected this table can't edit this report any more",
  no_access: "The connected database user can't read this table any more",
  not_found: "This table or view can't be found any more",
};

export function postgresFailureText(failure: PostgresBindingFailure, viewer: { ownConnection: boolean; owner?: string }): string {
  if (failure.reason === "not_editor") return `${FAILURE_TEXT.not_editor}. Connect it again with your own connection to run queries.`;
  const text = FAILURE_TEXT[failure.reason] ?? "This table can't be queried";
  return viewer.ownConnection ? `${text}. Check the connection, then choose Refresh now.` : `${text} · Ask ${viewer.owner ?? "the connection's owner"} to fix it`;
}

export const usePostgresBindings = create<{
  bindings: Record<string, PostgresBindingState>;
  loaded: boolean;
  reset(bindings?: Record<string, PostgresBindingState>): void;
  set(dataSourceId: string, state: PostgresBindingState): void;
  markNotEditor(dataSourceId: string): void;
  remove(dataSourceId: string): void;
}>((set) => ({
  bindings: {},
  loaded: false,
  reset: (bindings) => set({ bindings: bindings ? { ...bindings } : {}, loaded: bindings !== undefined }),
  set: (dataSourceId, state) => set((current) => ({ bindings: { ...current.bindings, [dataSourceId]: state } })),
  markNotEditor: (dataSourceId) =>
    set((current) => {
      const entry = current.bindings[dataSourceId];
      if (!entry || entry.failure?.reason === "not_editor") return current;
      return { bindings: { ...current.bindings, [dataSourceId]: { ...entry, failure: { kind: "broken", reason: "not_editor", failedAt: new Date().toISOString() } } } };
    }),
  remove: (dataSourceId) =>
    set((current) => {
      if (!(dataSourceId in current.bindings)) return current;
      const next = { ...current.bindings };
      delete next[dataSourceId];
      return { bindings: next };
    }),
}));
