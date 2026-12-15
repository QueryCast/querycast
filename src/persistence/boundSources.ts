// Server view responses carry the authoritative snapshot for bound sheets; applyBoundSources overlays them
// on the opened report and keeps a typed snapshot only when its raw hash matches.
import { DEFAULT_FRESHNESS_SECONDS, isBrokenReason, isFreshnessChoice, isRefreshReason, type BrokenReason, type RefreshReason } from "../data/refreshRules";
import type { Report } from "../document/types";

export type BoundSource = {
  snapshot: { hash: string; rowCount: number; asOf: string } | null;
  refreshing: boolean;
  freshnessSeconds: number | null;
  /** False when bound to another user's Google credential; co-editors cannot rebind. */
  canRebind?: boolean;
  owner?: string;
  /** Read without anyone's Google account, so no connection of anyone's matters to it. */
  public?: true;
  /** Editors only; omitted for viewers and share links. */
  failure?: BoundSourceFailure;
};

export type BoundSourceFailure =
  | { kind: "temporary"; failedAt: string; retryAfter: string | null; reason?: RefreshReason; limitMb?: number }
  | { kind: "broken"; reason: BrokenReason; failedAt: string | null; limitMb?: number };

const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

export function readFailure(value: unknown): BoundSourceFailure | undefined {
  const f = value as { kind?: unknown; failedAt?: unknown; retryAfter?: unknown; reason?: unknown; limitMb?: unknown } | null;
  if (!f || typeof f !== "object") return undefined;
  const limitMb = typeof f.limitMb === "number" && f.limitMb > 0 ? f.limitMb : undefined;
  if (f.kind === "temporary" && isTime(f.failedAt)) {
    return {
      kind: "temporary",
      failedAt: f.failedAt,
      retryAfter: isTime(f.retryAfter) ? f.retryAfter : null,
      ...(isRefreshReason(f.reason) && { reason: f.reason }),
      ...(limitMb && { limitMb }),
    };
  }
  if (f.kind === "broken" && isBrokenReason(f.reason)) {
    return { kind: "broken", reason: f.reason, failedAt: isTime(f.failedAt) ? f.failedAt : null, ...(limitMb && { limitMb }) };
  }
  return undefined;
}

export type BoundSources = Record<string, BoundSource>;

const SHA256 = /^[0-9a-f]{64}$/;

function readFreshness(value: unknown): number | null {
  if (value === null) return null;
  return isFreshnessChoice(value) ? value : DEFAULT_FRESHNESS_SECONDS;
}

export function readBoundSources(value: unknown): BoundSources {
  const out: BoundSources = {};
  if (!value || typeof value !== "object") return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const entry = raw as {
      snapshot?: { hash?: unknown; rowCount?: unknown; asOf?: unknown } | null;
      refreshing?: unknown;
      freshnessSeconds?: unknown;
      canRebind?: unknown;
      owner?: unknown;
      public?: unknown;
      failure?: unknown;
    } | null;
    if (!entry || typeof entry !== "object") continue;
    const s = entry.snapshot;
    const snapshot =
      s && typeof s.hash === "string" && SHA256.test(s.hash) && typeof s.rowCount === "number" && typeof s.asOf === "string"
        ? { hash: s.hash, rowCount: s.rowCount, asOf: s.asOf }
        : null;
    const canRebind = entry.canRebind === false ? false : undefined;
    const owner = typeof entry.owner === "string" && entry.owner.trim() ? entry.owner.trim() : undefined;
    const failure = readFailure(entry.failure);
    out[id] = {
      snapshot,
      refreshing: entry.refreshing === true,
      freshnessSeconds: readFreshness(entry.freshnessSeconds),
      ...(canRebind === false && { canRebind }),
      ...(owner && { owner }),
      ...(entry.public === true && { public: true }),
      ...(failure && { failure }),
    };
  }
  return out;
}

export function applyBoundSources(report: Report, bound: BoundSources): Report {
  if (!report.dataSources.some((ds) => bound[ds.id]?.snapshot)) return report;
  return {
    ...report,
    dataSources: report.dataSources.map((ds) => {
      const snapshot = bound[ds.id]?.snapshot;
      if (!snapshot) return ds;
      const typed = ds.snapshot?.hash === snapshot.hash ? ds.snapshot.typed : undefined;
      return {
        ...ds,
        rowCount: snapshot.rowCount,
        snapshot: { hash: snapshot.hash, rowCount: snapshot.rowCount, createdAt: snapshot.asOf, ...(typed && { typed }) },
      };
    }),
  };
}
