import { create } from "zustand";
import { DEFAULT_FRESHNESS_SECONDS, isBrokenReason, isCredentialReason, isRefreshReason, type BrokenReason, type RefreshReason } from "../data/refreshRules";
import type { BoundSource, BoundSourceFailure, BoundSources } from "../persistence/boundSources";
import { SHARE_TOKEN_HEADER } from "../persistence/httpRepositories";
import { noteConnectionBroken, type GoogleConnectionDeps } from "./googleConnection";

export type ServerSnapshot = { hash: string; rowCount: number; asOf: string };

/** `tabName` is for the reports that use the same saved data: they show it beside the tab's data. */
export type BindingTarget = { fileId: string; sheetId: number; range?: string; tabName?: string } | { public: true; fileId: string; sheetId?: number; range?: string };

export type BindResult =
  | { ok: true; snapshot: ServerSnapshot | null; freshnessSeconds: number | null; refreshError?: string; refreshReason?: RefreshReason; refreshLimitMb?: number }
  | { ok: false; error: string; code?: string };

export type RefreshNowResult =
  | { ok: true; outcome: "updated" | "unchanged"; snapshot: ServerSnapshot }
  | { ok: true; outcome: "refreshing" }
  | { ok: false; error: string; code?: string; retryAfterSeconds?: number; broken?: BrokenReason; limitMb?: number };

const reasonOf = (json: Record<string, unknown> | null | undefined): RefreshReason | undefined => (isRefreshReason(json?.reason) ? json.reason : undefined);

type Deps = GoogleConnectionDeps;

const UNREACHABLE = "Couldn't reach the server. Check your connection and try again.";

async function call(deps: Deps, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> | null } | null> {
  const headers = new Headers({ "x-requested-with": "QueryCast" });
  if (body !== undefined) headers.set("content-type", "application/json");
  try {
    const res = await deps.fetch(path, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  } catch {
    return null;
  }
}

function readSnapshot(value: unknown): ServerSnapshot | null {
  const s = value as Partial<ServerSnapshot> | null | undefined;
  return s && typeof s.hash === "string" && typeof s.rowCount === "number" && typeof s.asOf === "string" ? { hash: s.hash, rowCount: s.rowCount, asOf: s.asOf } : null;
}

const errorOf = (json: Record<string, unknown> | null, status: number) =>
  typeof json?.error === "string" ? json.error : `The server answered ${status}. Try again.`;
const codeOf = (json: Record<string, unknown> | null) => (typeof json?.code === "string" ? json.code : undefined);
const path = (reportId: string, dataSourceId: string) => `/api/reports/${encodeURIComponent(reportId)}/bindings/${encodeURIComponent(dataSourceId)}`;

export async function bindSheetSource(deps: Deps, reportId: string, dataSourceId: string, target: BindingTarget): Promise<BindResult> {
  const res = await call(deps, "PUT", path(reportId, dataSourceId), target);
  if (!res) return { ok: false, error: UNREACHABLE };
  if (res.status !== 200) return { ok: false, error: errorOf(res.json, res.status), code: codeOf(res.json) };
  const refresh = res.json?.refresh as Record<string, unknown> | undefined;
  const freshness = res.json?.freshnessSeconds;
  return {
    ok: true,
    snapshot: readSnapshot(res.json?.snapshot),
    freshnessSeconds: freshness === null ? null : typeof freshness === "number" ? freshness : DEFAULT_FRESHNESS_SECONDS,
    ...(refresh?.ok === false && {
      refreshError: typeof refresh.error === "string" ? refresh.error : "The server couldn't read the sheet yet.",
      ...(reasonOf(refresh) && { refreshReason: reasonOf(refresh) }),
      ...(typeof refresh.limitMb === "number" && { refreshLimitMb: refresh.limitMb }),
    }),
  };
}

export async function unbindSheetSource(deps: Deps, reportId: string, dataSourceId: string): Promise<void> {
  await call(deps, "DELETE", path(reportId, dataSourceId));
}

export async function refreshBoundSheet(deps: Deps, reportId: string, dataSourceId: string): Promise<RefreshNowResult> {
  const res = await call(deps, "POST", `${path(reportId, dataSourceId)}/refresh`, {});
  if (!res) return { ok: false, error: UNREACHABLE };
  if (res.status === 202) return { ok: true, outcome: "refreshing" };
  const snapshot = readSnapshot(res.json?.snapshot);
  if (res.status === 200 && snapshot && (res.json?.outcome === "updated" || res.json?.outcome === "unchanged")) {
    return { ok: true, outcome: res.json.outcome, snapshot };
  }
  const retry = Number(res.json?.retryAfterSeconds);
  const code = codeOf(res.json);
  const broken = brokenReasonOf(res.json);
  const limitMb = Number(res.json?.limitMb);
  return {
    ok: false,
    error: errorOf(res.json, res.status),
    code,
    ...(Number.isFinite(retry) && retry > 0 && { retryAfterSeconds: retry }),
    ...(broken && { broken }),
    ...(Number.isFinite(limitMb) && limitMb > 0 && { limitMb }),
  };
}

export function brokenReasonOf(answer: Record<string, unknown> | null | undefined): BrokenReason | undefined {
  const reason = reasonOf(answer);
  if (isBrokenReason(reason)) return reason;
  return answer?.code === "broken" ? "credential_broken" : undefined;
}

export type FreshnessResult = { ok: true; freshnessSeconds: number | null } | { ok: false; error: string; code?: string };

export async function setBindingFreshness(deps: Deps, reportId: string, dataSourceId: string, freshnessSeconds: number | null): Promise<FreshnessResult> {
  const res = await call(deps, "PATCH", path(reportId, dataSourceId), { freshnessSeconds });
  if (!res) return { ok: false, error: UNREACHABLE };
  if (res.status !== 200) return { ok: false, error: errorOf(res.json, res.status), code: codeOf(res.json) };
  return { ok: true, freshnessSeconds: typeof res.json?.freshnessSeconds === "number" ? res.json.freshnessSeconds : null };
}

export type BindingStatus = { hash: string | null; rowCount: number | null; status: "idle" | "refreshing"; asOf: string | null };

export type PendingBoundUpdate = { hash: string; rowCount: number | null; asOf: string | null };

export type BindingStatusDeps = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  shareToken?: () => string | null;
};

const SHA256 = /^[0-9a-f]{64}$/;

export async function fetchBindingStatus(
  deps: BindingStatusDeps,
  reportId: string,
  opts: { asView?: boolean } = {},
): Promise<Record<string, BindingStatus> | null> {
  const headers = new Headers();
  const share = deps.shareToken?.() ?? null;
  if (share) headers.set(SHARE_TOKEN_HEADER, share);
  const url = `/api/reports/${encodeURIComponent(reportId)}/bindings/status${opts.asView ? "?view=1" : ""}`;
  try {
    const res = await deps.fetch(url, { method: "GET", headers });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { bindings?: unknown } | null;
    if (!body || !body.bindings || typeof body.bindings !== "object") return null;
    const out: Record<string, BindingStatus> = {};
    for (const [id, raw] of Object.entries(body.bindings as Record<string, unknown>)) {
      const entry = raw as { hash?: unknown; rowCount?: unknown; status?: unknown; asOf?: unknown } | null;
      if (!entry || typeof entry !== "object") continue;
      if (entry.status !== "idle" && entry.status !== "refreshing") continue;
      const hash = entry.hash === null ? null : typeof entry.hash === "string" && SHA256.test(entry.hash) ? entry.hash : undefined;
      const asOf = entry.asOf === null ? null : typeof entry.asOf === "string" ? entry.asOf : undefined;
      if (hash === undefined || asOf === undefined) continue;
      out[id] = { hash, rowCount: typeof entry.rowCount === "number" ? entry.rowCount : null, status: entry.status, asOf };
    }
    return out;
  } catch {
    return null;
  }
}

export type BoundState = {
  freshnessSeconds: number | null;
  refreshing: boolean;
  canRebind: boolean;
  owner?: string;
  public?: true;
  pendingUpdate: PendingBoundUpdate | null;
  failure?: BoundSourceFailure;
};

function sameBoundState(a: BoundState, b: BoundState): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof BoundState)[]);
  return [...keys].every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

const stateOf = (b: BoundSource): BoundState => ({
  freshnessSeconds: b.freshnessSeconds,
  refreshing: b.refreshing,
  canRebind: b.canRebind !== false,
  ...(b.owner ? { owner: b.owner } : {}),
  ...(b.public ? { public: true as const } : {}),
  ...(b.failure ? { failure: b.failure } : {}),
  pendingUpdate: null,
});

export const useBoundSources = create<{
  bound: Record<string, BoundState>;
  generation: number;
  reset(bindings: BoundSources | undefined): void;
  mark(dataSourceId: string, bound: boolean, state?: Partial<BoundState>): void;
  /** One more, as the server describes it. */
  add(dataSourceId: string, binding: BoundSource): void;
  update(dataSourceId: string, state: Partial<BoundState>): void;
  clearOwned(): void;
  clearReconnected(): void;
  markAccountReplaced(at: string): void;
  bannerDismissed: boolean;
  dismissBanner(): void;
}>((set) => ({
  bound: {},
  generation: 0,
  bannerDismissed: false,
  reset: (bindings) =>
    set((current) => ({
      generation: current.generation + 1,
      bannerDismissed: false,
      bound: Object.fromEntries(Object.entries(bindings ?? {}).map(([id, binding]) => [id, stateOf(binding)])),
    })),
  add: (dataSourceId, binding) => set((current) => ({ bound: { ...current.bound, [dataSourceId]: stateOf(binding) } })),
  dismissBanner: () => set({ bannerDismissed: true }),
  mark: (dataSourceId, bound, state) =>
    set((current) => {
      const next = { ...current.bound };
      if (bound) {
        next[dataSourceId] = {
          freshnessSeconds: DEFAULT_FRESHNESS_SECONDS,
          refreshing: false,
          canRebind: true,
          pendingUpdate: null,
          ...current.bound[dataSourceId],
          ...state,
        };
      } else {
        delete next[dataSourceId];
      }
      return { bound: next };
    }),
  update: (dataSourceId, state) =>
    set((current) => {
      const prev = current.bound[dataSourceId];
      if (!prev) return current;
      const next = { ...prev, ...state };
      return sameBoundState(prev, next) ? current : { bound: { ...current.bound, [dataSourceId]: next } };
    }),
  clearOwned: () =>
    set((current) => ({
      bound: Object.fromEntries(Object.entries(current.bound).filter(([, entry]) => !entry.canRebind || entry.public)),
    })),
  clearReconnected: () =>
    set((current) => ({
      bound: Object.fromEntries(
        Object.entries(current.bound).map(([id, entry]) => {
          if (!entry.canRebind || entry.failure?.kind !== "broken" || !isCredentialReason(entry.failure.reason)) return [id, entry];
          const { failure: _cleared, ...rest } = entry;
          return [id, rest];
        }),
      ),
    })),
  markAccountReplaced: (at) =>
    set((current) => ({
      bound: Object.fromEntries(
        Object.entries(current.bound).map(([id, entry]) =>
          entry.canRebind && !entry.public ? [id, { ...entry, refreshing: false, failure: { kind: "broken", reason: "account_replaced", failedAt: at } }] : [id, entry],
        ),
      ),
      bannerDismissed: false,
    })),
}));

const ownCredentialFailure = (entry: BoundState | undefined) =>
  entry?.canRebind && entry.failure?.kind === "broken" && isCredentialReason(entry.failure.reason) ? entry.failure : undefined;
// Only a newly-added credential failure marks the connection broken, so polling an old failure never undoes a reconnect.
export const ownConnectionNewlyBroken = (bound: Record<string, BoundState>, previous: Record<string, BoundState>): boolean =>
  Object.entries(bound).some(([id, entry]) => {
    const failure = ownCredentialFailure(entry);
    const before = ownCredentialFailure(previous[id]);
    return Boolean(failure) && (!before || before.reason !== failure!.reason || before.failedAt !== failure!.failedAt);
  });
useBoundSources.subscribe((state, previous) => {
  if (state.bound !== previous.bound && ownConnectionNewlyBroken(state.bound, previous.bound)) noteConnectionBroken();
});

export const isBoundSource =(dataSourceId: string): boolean => Boolean(useBoundSources.getState().bound[dataSourceId]);
export const canRebindSource = (dataSourceId: string): boolean => useBoundSources.getState().bound[dataSourceId]?.canRebind ?? true;
