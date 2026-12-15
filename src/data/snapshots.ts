import { SNAPSHOT_TYPE } from "../persistence/httpRepositories";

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
