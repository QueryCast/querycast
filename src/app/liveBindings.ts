import { create } from "zustand";
import { DEFAULT_LIVE_FRESHNESS_SECONDS, isLiveFreshnessChoice } from "../data/liveSources";
import { isBrokenReason, isCredentialReason, type BrokenReason } from "../data/refreshRules";
import { isLiveSource, type DataSource, type Field } from "../document/types";
import { SHARE_TOKEN_HEADER } from "../persistence/httpRepositories";
import type { QueryResult } from "../query/result";
import type { BindingStatusDeps } from "./sheetBindings";

export type LiveBindingFailure = {
  kind: "broken";
  /** `not_editor`: the person who connected it can no longer edit the report. */
  reason: BrokenReason | "not_editor";
  failedAt: string | null;
};

export type LiveBindingState = {
  freshnessSeconds: number;
  revision: number;
  lastSyncedAt: string | null;
  canRebind: boolean;
  /** Sent to editors only, like everything below. */
  connector?: string;
  owner?: string;
  failure?: LiveBindingFailure;
  /** The connector's own settings, which it reads itself. */
  details: Record<string, unknown>;
};

/** Who is looking at a failure: whether the source runs on their own connection, and whose it is. */
export type FailureViewer = { ownConnection: boolean; owner?: string };

type Deps = Pick<BindingStatusDeps, "fetch">;
type Answer = { status: number; json: Record<string, unknown> | null } | null;
export type ServerFailure = { ok: false; error: string; code?: string };

const UNREACHABLE = "Couldn't reach the server. Check your connection and try again.";
const UNEXPECTED = "The server returned an unexpected response.";
const enc = encodeURIComponent;
const bindingsUrl = (reportId: string) => `/api/reports/${enc(reportId)}/live-bindings`;
const bindingUrl = (reportId: string, dataSourceId: string) => `${bindingsUrl(reportId)}/${enc(dataSourceId)}`;

export async function callServer(deps: Deps, method: string, path: string, body?: unknown): Promise<Answer> {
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

export function serverFailure(res: Answer): ServerFailure {
  if (!res) return { ok: false, error: UNREACHABLE };
  if (res.status < 300) return { ok: false, error: UNEXPECTED };
  const error = typeof res.json?.error === "string" && res.json.error ? res.json.error : `The server answered ${res.status}. Try again.`;
  return { ok: false, error, ...(typeof res.json?.code === "string" && { code: res.json.code }) };
}

function readFailure(raw: unknown): LiveBindingFailure | undefined {
  const f = raw as { kind?: unknown; reason?: unknown; failedAt?: unknown } | null | undefined;
  if (f?.kind !== "broken" || !(isBrokenReason(f.reason) || f.reason === "not_editor")) return undefined;
  return { kind: "broken", reason: f.reason, failedAt: typeof f.failedAt === "string" ? f.failedAt : null };
}

function readBinding(raw: unknown): LiveBindingState | null {
  const b = raw as Record<string, unknown> | null | undefined;
  if (!b || typeof b !== "object") return null;
  const failure = readFailure(b.failure);
  const owner = typeof b.owner === "string" ? b.owner.trim() : "";
  return {
    freshnessSeconds: isLiveFreshnessChoice(b.freshnessSeconds) ? b.freshnessSeconds : DEFAULT_LIVE_FRESHNESS_SECONDS,
    revision: typeof b.revision === "number" && Number.isFinite(b.revision) ? b.revision : 1,
    lastSyncedAt: typeof b.lastSyncedAt === "string" ? b.lastSyncedAt : null,
    canRebind: b.canRebind !== false,
    ...(typeof b.connector === "string" && { connector: b.connector }),
    ...(owner && { owner }),
    ...(failure && { failure }),
    details: b.details && typeof b.details === "object" ? (b.details as Record<string, unknown>) : {},
  };
}

export type BoundLiveTable =
  | { ok: true; binding: LiveBindingState; fields: Field[]; rowCount: number | null }
  | ServerFailure;

function readBound(res: Answer): BoundLiveTable {
  const binding = res?.status === 200 ? readBinding(res.json?.binding) : null;
  const fields = Array.isArray(res?.json?.fields) ? (res.json.fields as Field[]) : null;
  if (!binding || !fields) return serverFailure(res);
  return { ok: true, binding, fields, rowCount: typeof res?.json?.rowCount === "number" ? res.json.rowCount : null };
}

/** `table` names what to read, in the connector's own terms. */
export async function bindLiveTable(
  deps: Deps,
  reportId: string,
  input: { connector: string; dataSourceId: string; table: Record<string, unknown> },
): Promise<BoundLiveTable> {
  const { table, connector, dataSourceId } = input;
  return readBound(await callServer(deps, "POST", bindingsUrl(reportId), { ...table, connector, dataSourceId }));
}

export async function refreshLiveBinding(deps: Deps, reportId: string, dataSourceId: string): Promise<BoundLiveTable> {
  return readBound(await callServer(deps, "POST", `${bindingUrl(reportId, dataSourceId)}/refresh`, {}));
}

export async function updateLiveBinding(
  deps: Deps,
  reportId: string,
  dataSourceId: string,
  patch: Record<string, unknown>,
): Promise<{ ok: true; binding: LiveBindingState } | ServerFailure> {
  const res = await callServer(deps, "PATCH", bindingUrl(reportId, dataSourceId), patch);
  const binding = res?.status === 200 ? readBinding(res.json?.binding) : null;
  return binding ? { ok: true, binding } : serverFailure(res);
}

export async function deleteLiveBinding(deps: Deps, reportId: string, dataSourceId: string): Promise<void> {
  await callServer(deps, "DELETE", bindingUrl(reportId, dataSourceId));
}

export async function fetchLivePreview(deps: Deps, reportId: string, dataSourceId: string): Promise<{ ok: true; result: QueryResult } | ServerFailure> {
  const res = await callServer(deps, "POST", `${bindingUrl(reportId, dataSourceId)}/preview`, {});
  const columns = Array.isArray(res?.json?.columns) ? (res.json.columns as string[]) : null;
  const rows = Array.isArray(res?.json?.rows) ? (res.json.rows as unknown[][]) : null;
  return res?.status === 200 && columns && rows ? { ok: true, result: { columns, rows } } : serverFailure(res);
}

export async function loadLiveBindings(deps: BindingStatusDeps, reportId: string): Promise<Record<string, LiveBindingState> | null> {
  const headers = new Headers();
  const share = deps.shareToken?.() ?? null;
  if (share) headers.set(SHARE_TOKEN_HEADER, share);
  try {
    const res = await deps.fetch(bindingsUrl(reportId), { method: "GET", headers });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { bindings?: unknown } | null;
    if (!body?.bindings || typeof body.bindings !== "object") return null;
    const out: Record<string, LiveBindingState> = {};
    for (const [id, raw] of Object.entries(body.bindings)) {
      const parsed = readBinding(raw);
      if (parsed) out[id] = parsed;
    }
    return out;
  } catch {
    return null;
  }
}

let latestLoad = 0;

export function loadLiveBindingsFor(
  deps: BindingStatusDeps,
  report: { id: string; dataSources: readonly Pick<DataSource, "kind">[] },
  stillOpen: () => boolean,
): void {
  const load = ++latestLoad;
  useLiveBindings.getState().reset();
  if (!report.dataSources.some(isLiveSource)) return;
  void loadLiveBindings(deps, report.id).then((loaded) => {
    // A source connected or changed while this loaded is newer than the answer.
    if (loaded && load === latestLoad && stillOpen()) useLiveBindings.getState().reset({ ...loaded, ...useLiveBindings.getState().bindings });
  });
}

type Bindings = Record<string, LiveBindingState>;

/** Applies `change` to the bindings of `connector` that run on this person's own connection; null removes one. */
const changeOwn = (bindings: Bindings, connector: string, change: (binding: LiveBindingState) => LiveBindingState | null): Bindings =>
  Object.fromEntries(
    Object.entries(bindings).flatMap(([id, binding]) => {
      const next = binding.canRebind && binding.connector === connector ? change(binding) : binding;
      return next ? [[id, next]] : [];
    }),
  );

export const useLiveBindings = create<{
  bindings: Bindings;
  /** Whether `bindings` holds the server's answer for the open report (until then a missing binding means nothing). */
  loaded: boolean;
  reset(bindings?: Bindings): void;
  set(dataSourceId: string, state: LiveBindingState): void;
  markNotEditor(dataSourceId: string): void;
  remove(dataSourceId: string): void;
  clearOwned(connector: string): void;
  clearReconnected(connector: string): void;
  markAccountReplaced(connector: string, at: string): void;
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
  clearOwned: (connector) => set((current) => ({ bindings: changeOwn(current.bindings, connector, () => null) })),
  clearReconnected: (connector) =>
    set((current) => ({
      bindings: changeOwn(current.bindings, connector, (entry) => {
        if (!entry.failure || !isCredentialReason(entry.failure.reason)) return entry;
        const { failure: _cleared, ...rest } = entry;
        return rest;
      }),
    })),
  markAccountReplaced: (connector, at) =>
    set((current) => ({
      bindings: changeOwn(current.bindings, connector, (entry) => ({ ...entry, failure: { kind: "broken", reason: "account_replaced", failedAt: at } })),
    })),
}));
