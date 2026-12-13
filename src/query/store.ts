import { create } from "zustand";
import { query } from "../data/duckdb";
import type { QueryResult } from "./result";

export type QueryEntry =
  | { status: "loading"; sql: string; startedAt: number }
  | { status: "ready"; sql: string; result: QueryResult; ms: number }
  | { status: "error"; sql: string; error: string; ms: number };

type QueryOutcome = Exclude<QueryEntry, { status: "loading" }>;

const MAX_ENTRIES = 1_000;

export function hashSql(sql: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

type QueryState = {
  entries: Record<string, QueryEntry>;
  /** Incremented by invalidateAll; in-flight queries from an older epoch are discarded. */
  epoch: number;
  runQuery: (sql: string, opts?: { force?: boolean }) => Promise<QueryOutcome>;
  invalidateAll: () => void;
};

const inflight = new Map<string, Promise<QueryOutcome>>();
// Insertion order tracks recency independently of the observable entries.
const recentlyUsed = new Set<string>();

export const useQueryStore = create<QueryState>()((set, get) => ({
  entries: {},
  epoch: 0,

  runQuery: (sql, opts) => {
    const key = hashSql(sql);
    recentlyUsed.delete(key);
    recentlyUsed.add(key);
    const existing = get().entries[key];
    if (!opts?.force) {
      if (existing?.status === "ready") return Promise.resolve(existing);
      const pending = inflight.get(key);
      if (pending) return pending;
    }

    const epoch = get().epoch;
    const startedAt = performance.now();
    const loading: QueryEntry = { status: "loading", sql, startedAt };
    const promise = (async (): Promise<QueryOutcome> => {
      let entry: QueryOutcome;
      try {
        const result = await query(sql);
        entry = { status: "ready", sql, result, ms: performance.now() - startedAt };
      } catch (e) {
        entry = { status: "error", sql, error: e instanceof Error ? e.message : String(e), ms: performance.now() - startedAt };
      }
      if (get().epoch === epoch && get().entries[key] === loading) {
        set((s) => ({ entries: evict({ ...s.entries, [key]: entry }) }));
      }
      return entry;
    })().finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key);
    });
    inflight.set(key, promise);
    set((s) => ({ entries: { ...s.entries, [key]: loading } }));
    return promise;
  },

  invalidateAll: () => {
    inflight.clear();
    recentlyUsed.clear();
    set((s) => ({ entries: {}, epoch: s.epoch + 1 }));
  },
}));

/** In-flight queries are never evicted. */
function evict(entries: Record<string, QueryEntry>): Record<string, QueryEntry> {
  let excess = recentlyUsed.size - MAX_ENTRIES;
  for (const key of recentlyUsed) {
    if (excess <= 0) break;
    if (entries[key]?.status === "loading") continue;
    delete entries[key];
    recentlyUsed.delete(key);
    excess--;
  }
  return entries;
}
