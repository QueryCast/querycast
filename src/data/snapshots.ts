import type { DataSnapshot, DataSource } from "../document/types";
import { SNAPSHOT_TYPE } from "../persistence/httpRepositories";
import { sha256Hex } from "../persistence/sha256";

const MB = 1024 * 1024;

const formatSize = (bytes: number) => (bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : `${Math.max(1, Math.ceil(bytes / 1024))} KB`);

export class SnapshotTooLargeError extends Error {
  constructor(
    readonly sizeBytes: number,
    readonly limitMb: number,
    sourceName: string,
  ) {
    super(
      `${sourceName} is ${formatSize(sizeBytes)} as a data snapshot, over the ${limitMb} MB limit this server accepts, ` +
        "so its data was not stored. Anyone opening this report will have to attach the file themselves.",
    );
    this.name = "SnapshotTooLargeError";
  }
}

export const snapshotFileName = (dataSourceId: string) => `${dataSourceId}.parquet`;

/** By type only: a Parquet file the user adds is a source file, not a stored snapshot. */
export const isSnapshotFile = (file: File): boolean => file.type === SNAPSHOT_TYPE;

/** Some systems report a Parquet file the user picked with the snapshot type, so drop it to keep the two apart. */
export const asUserFile = (file: File): File => (isSnapshotFile(file) ? new File([file], file.name, { lastModified: file.lastModified }) : file);

export type SnapshotDeps = {
  exportParquet(dataSourceId: string): Promise<Uint8Array>;
  store(file: File): Promise<void>;
  /** `null` when the server did not say. */
  limitMb: number | null;
  now(): Date;
};

/** Nothing is uploaded when over the limit, and no reference comes back unless the upload finished. */
export async function uploadSnapshot(source: { id: string; name: string; rowCount: number }, deps: SnapshotDeps): Promise<DataSnapshot> {
  const bytes = await deps.exportParquet(source.id);
  if (deps.limitMb !== null && bytes.byteLength > deps.limitMb * MB) {
    throw new SnapshotTooLargeError(bytes.byteLength, deps.limitMb, source.name);
  }
  const hash = await sha256Hex(bytes);
  await deps.store(new File([bytes as BlobPart], snapshotFileName(source.id), { type: SNAPSHOT_TYPE }));
  return { hash, rowCount: source.rowCount, createdAt: deps.now().toISOString() };
}

export type SnapshotMissingDeps = {
  snapshotsEnabled: boolean;
  isEligible(source: DataSource): boolean;
  isLoaded(source: DataSource): boolean;
  pending(source: DataSource): Promise<void> | undefined;
  /** Records its reference, or why it failed, itself. */
  snapshot(source: DataSource): Promise<void>;
};

/**
 * On every save, so the report opens elsewhere with its data even if the snapshot made at attach time never finished or
 * the source only became eligible later. A snapshot in progress is waited for, not started twice. Never rejects.
 */
export async function snapshotMissing(sources: readonly DataSource[], deps: SnapshotMissingDeps): Promise<void> {
  if (!deps.snapshotsEnabled) return;
  await Promise.all(
    sources
      .filter((source) => !source.snapshot && deps.isEligible(source) && deps.isLoaded(source))
      .map((source) => (deps.pending(source) ?? deps.snapshot(source)).catch(() => undefined)),
  );
}
