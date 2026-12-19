import type { ReportSummary } from "../../src/persistence/repositories";
import { forViewer } from "./forViewer";
import type { ReportStore } from "./store";

const MAX_ENTRIES = 16;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;

export type CachedReportRead = {
  summary: ReportSummary;
  reportJson: string;
};

export type ReportReadCache = ReturnType<typeof createReportReadCache>;

/**
 * Bounded LRU cache of validated, serialized report JSON keyed by `(workspaceId, reportId, rev, viewer)`.
 * Every save, rename or restore increments `rev`, so entries never go stale; concurrent misses share one load.
 */
export function createReportReadCache() {
  const entries = new Map<string, { json: string; bytes: number }>();
  const inFlight = new Map<string, Promise<CachedReportRead | null>>();
  let totalBytes = 0;

  function getCached(key: string): string | null {
    const hit = entries.get(key);
    if (!hit) return null;
    entries.delete(key);
    entries.set(key, hit);
    return hit.json;
  }

  function putCached(key: string, json: string): void {
    const bytes = Buffer.byteLength(json);
    if (bytes > MAX_ENTRY_BYTES) return;
    const prev = entries.get(key);
    if (prev) {
      totalBytes -= prev.bytes;
      entries.delete(key);
    }
    while (entries.size >= MAX_ENTRIES || (entries.size > 0 && totalBytes + bytes > MAX_BYTES)) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      const evicted = entries.get(oldest)!;
      entries.delete(oldest);
      totalBytes -= evicted.bytes;
    }
    entries.set(key, { json, bytes });
    totalBytes += bytes;
  }

  return {
    async load(
      workspaceId: string,
      reportId: string,
      viewer: boolean,
      store: Pick<ReportStore, "summary" | "get">,
    ): Promise<CachedReportRead | null> {
      const summary = await store.summary(reportId);
      if (!summary) return null;
      const key = `${workspaceId}:${reportId}:${summary.rev}:${viewer ? "v" : "e"}`;
      const hit = getCached(key);
      if (hit !== null) return { summary, reportJson: hit };

      let pending = inFlight.get(key);
      if (!pending) {
        pending = (async (): Promise<CachedReportRead | null> => {
          const found = await store.get(reportId);
          if (!found) return null;
          const { report, ...loadedSummary } = viewer ? forViewer(found) : found;
          const reportJson = JSON.stringify(report);
          putCached(`${workspaceId}:${reportId}:${loadedSummary.rev}:${viewer ? "v" : "e"}`, reportJson);
          return { summary: loadedSummary, reportJson };
        })().finally(() => {
          if (inFlight.get(key) === pending) inFlight.delete(key);
        });
        inFlight.set(key, pending);
      }
      return pending;
    },
  };
}
