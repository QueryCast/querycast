import type { KeyValueStore } from "./kvStore";
import type { FileRepository } from "./repositories";

/** Preserves File metadata that a Blob loses when cloned into IndexedDB. */
export type FileRecord = {
  blob: Blob;
  name: string;
  type: string;
  lastModified: number;
};

export function fileKey(reportId: string, fileId: string): string {
  return `${reportId}/${fileId}`;
}

export function createLocalFileRepository(store: KeyValueStore<FileRecord>): FileRepository {
  return {
    async put(reportId, fileId, file) {
      await store.put(fileKey(reportId, fileId), {
        blob: file,
        name: file.name,
        type: file.type,
        lastModified: file.lastModified,
      });
    },
    async get(reportId, fileId) {
      const record = await store.get(fileKey(reportId, fileId));
      if (!record || !(record.blob instanceof Blob)) return null;
      return new File([record.blob], record.name || `${fileId}.csv`, {
        type: record.type || record.blob.type || "text/csv",
        lastModified: typeof record.lastModified === "number" ? record.lastModified : Date.now(),
      });
    },
    async delete(reportId, fileId) {
      await store.delete(fileKey(reportId, fileId));
    },
    async list(reportId) {
      const prefix = fileKey(reportId, "");
      return (await store.keys(prefix)).map((key) => key.slice(prefix.length));
    },
  };
}
