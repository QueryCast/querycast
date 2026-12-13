/**
 * A file handle never copies the file, so a multi-hundred-MB CSV dropped from disk loads without being held in memory. But
 * every read is a `File.slice` round trip and Parquet makes many small ones: a snapshot read through a handle is ~0.65 s
 * slower on 1M rows. Snapshots are already in memory, so they are buffered up to well over the server's default limit.
 */
const MB = 1024 * 1024;

export const CSV_BUFFER_MAX_BYTES = 128 * MB;
export const SNAPSHOT_BUFFER_MAX_BYTES = 512 * MB;

export function shouldRegisterAsBuffer(file: Pick<File, "size" | "name" | "type">): boolean {
  // Same test as `isSnapshotFile` (snapshots.ts), repeated so the engine module does not import the persistence layer.
  const parquet = file.type === "application/vnd.apache.parquet" || /\.parquet$/i.test(file.name);
  const limit = parquet ? SNAPSHOT_BUFFER_MAX_BYTES : CSV_BUFFER_MAX_BYTES;
  return file.size <= limit;
}
