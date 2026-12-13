/**
 * Snapshots are read by the hashes the report records, so what opens and what "Export with data" packages are always the
 * bytes this revision names, even after another tab registered newer bytes under the same file id.
 */
import { readCachedFile, readFileWithHash } from "../app/library";
import type { DataSource, Report } from "../document/types";
import { readDataSnapshotWith, type StoredSourceDeps } from "./typedSnapshot";

export function storedSourceDeps(report: Pick<Report, "id">): StoredSourceDeps {
  return {
    read: (fileId) => readCachedFile(report, fileId),
    readHash: (fileId, expected) => readFileWithHash(report, fileId, expected),
  };
}

export function readDataSnapshot(report: Pick<Report, "id">, source: Pick<DataSource, "id" | "snapshot">): Promise<File | null> {
  return readDataSnapshotWith(source, storedSourceDeps(report));
}

export function readReportFile(report: Pick<Report, "id" | "dataSources">, fileId: string): Promise<File | null> {
  const source = report.dataSources.find((ds) => ds.id === fileId);
  return source?.snapshot ? readDataSnapshot(report, source) : readCachedFile(report, fileId);
}
