import { createHash } from "node:crypto";
import type { Report } from "../../src/document/types";

/** Tells a viewer when the data changed without the hash that names the stored bytes. */
export const viewerHash = (reportId: string, hash: string): string => createHash("sha256").update(`${reportId}\0${hash}`).digest("hex");

/**
 * Anyone with a public sheet's id can read all of it, so someone who can't edit is never told which sheet a report uses,
 * nor the real hash of its data.
 */
export function forViewer<T extends { report: Report }>(stored: T): T {
  const dataSources = stored.report.dataSources.map(({ sheet: _hidden, ...ds }) =>
    ds.snapshot ? { ...ds, snapshot: { ...ds.snapshot, hash: viewerHash(stored.report.id, ds.snapshot.hash) } } : ds,
  );
  return { ...stored, report: { ...stored.report, dataSources } };
}
