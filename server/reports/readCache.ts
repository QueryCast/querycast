import { createHash } from "node:crypto";
import type { ReportSummary } from "../../src/persistence/repositories";
import { forViewer } from "./forViewer";
import type { ReportStore } from "./store";

const MAX_ENTRIES = 16;
const MAX_BYTES = 16 * 1024 * 1024;

export type ReportRead = { summary: ReportSummary; reportJson: string };

export type ReportReadCache = ReturnType<typeof createReportReadCache>;

/**
 * Spares validating a large report again for each person who opens it. Keyed by the stored JSON itself, not `rev`:
 * unlinking a sheet writes its last data into the report without a new `rev`, sometimes from another process.
 */
export function createReportReadCache() {
  const entries = new Map<string, { json: string; bytes: number }>();
  let totalBytes = 0;

  function drop(key: string): void {
    totalBytes -= entries.get(key)?.bytes ?? 0;
    entries.delete(key);
  }

  return {
    async load(workspaceId: string, reportId: string, viewer: boolean, store: Pick<ReportStore, "stored">): Promise<ReportRead | null> {
      const stored = await store.stored(reportId);
      if (!stored) return null;
      const key = [workspaceId, reportId, viewer ? "view" : "edit", createHash("sha256").update(stored.json).digest("hex")].join("/");
      const hit = entries.get(key);
      if (hit) {
        entries.delete(key);
        entries.set(key, hit);
        return { summary: stored.summary, reportJson: hit.json };
      }
      const report = stored.read();
      const reportJson = JSON.stringify(viewer ? forViewer({ report }).report : report);
      const bytes = Buffer.byteLength(reportJson);
      if (bytes <= MAX_BYTES) {
        entries.set(key, { json: reportJson, bytes });
        totalBytes += bytes;
        while (entries.size > MAX_ENTRIES || totalBytes > MAX_BYTES) drop(entries.keys().next().value!);
      }
      return { summary: stored.summary, reportJson };
    },
  };
}
