// Content-addressed snapshot LRU cache sharing FILE_CACHE_STORE under "sha256/" keys so legacy-draft
// migration (keys without "/") and report-scoped files stay isolated. Storage errors degrade to misses.
import type { KeyValueStore } from "./kvStore";
import type { FileRepository } from "./repositories";
import { sha256Hex } from "./sha256";

export const SNAPSHOT_CACHE_PREFIX = "sha256/";
/** Small manifest holding `{ size, accessedAt }` per cached hash so LRU touches and evictions never read or rewrite Blobs. */
export const SNAPSHOT_CACHE_INDEX_KEY = `${SNAPSHOT_CACHE_PREFIX}_index`;
export const DEFAULT_SNAPSHOT_CACHE_MAX_BYTES = 256 * 1024 * 1024;

export type SnapshotCacheBlobRecord = {
  blob: Blob;
  size: number;
};

export type SnapshotCacheIndexEntry = {
  size: number;
  accessedAt: number;
};

export type SnapshotCacheIndexRecord = {
  entries: Record<string, SnapshotCacheIndexEntry>;
};

export type SnapshotCacheValue = SnapshotCacheBlobRecord | SnapshotCacheIndexRecord;

export type SnapshotCache = {
  get(sha256: string, name: string, type: string): Promise<File | null>;
  put(sha256: string, data: Uint8Array | Blob): Promise<void>;
  delete(sha256: string): Promise<void>;
};

export type SnapshotCacheOptions = {
  store: KeyValueStore<SnapshotCacheValue>;
  maxBytes?: number;
  now?: () => number;
};

const blobKey = (sha256: string) => `${SNAPSHOT_CACHE_PREFIX}${sha256}`;

function readEntries(raw: SnapshotCacheValue | undefined): Record<string, SnapshotCacheIndexEntry> {
  const out: Record<string, SnapshotCacheIndexEntry> = {};
  if (!raw || !("entries" in raw) || !raw.entries || typeof raw.entries !== "object") return out;
  for (const [hash, entry] of Object.entries(raw.entries)) {
    if (
      entry &&
      typeof entry === "object" &&
      typeof entry.size === "number" &&
      Number.isFinite(entry.size) &&
      entry.size >= 0 &&
      typeof entry.accessedAt === "number" &&
      Number.isFinite(entry.accessedAt)
    ) {
      out[hash] = { size: entry.size, accessedAt: entry.accessedAt };
    }
  }
  return out;
}

/** Strictly monotonic timestamp so two operations in the same millisecond still have a deterministic LRU order. */
function nextTimestamp(entries: Record<string, SnapshotCacheIndexEntry>, nowMs: number): number {
  let max = -Infinity;
  for (const entry of Object.values(entries)) {
    if (entry.accessedAt > max) max = entry.accessedAt;
  }
  return max >= nowMs ? max + 1 : nowMs;
}

function evictToFit(entries: Record<string, SnapshotCacheIndexEntry>, maxBytes: number, keepHash: string): string[] {
  let total = 0;
  for (const entry of Object.values(entries)) total += entry.size;
  if (total <= maxBytes) return [];

  const candidates = Object.entries(entries)
    .filter(([hash]) => hash !== keepHash)
    .sort(([hashA, a], [hashB, b]) => a.accessedAt - b.accessedAt || hashA.localeCompare(hashB));

  const evicted: string[] = [];
  for (const [hash, entry] of candidates) {
    if (total <= maxBytes) break;
    delete entries[hash];
    total -= entry.size;
    evicted.push(hash);
  }
  return evicted;
}

function extractBlob(raw: SnapshotCacheValue | undefined): Blob | null {
  return raw && "blob" in raw && raw.blob instanceof Blob ? raw.blob : null;
}

export function createSnapshotCache(options: SnapshotCacheOptions): SnapshotCache {
  const { store } = options;
  const maxBytes = options.maxBytes ?? DEFAULT_SNAPSHOT_CACHE_MAX_BYTES;
  const now = options.now ?? (() => Date.now());
  let writeTail: Promise<void> = Promise.resolve();

  function enqueueWrite(op: () => Promise<void>): Promise<void> {
    const run = writeTail.then(op);
    writeTail = run.catch(() => undefined);
    return run;
  }

  async function removeFromIndex(sha256: string, onlyIfAccessedAt?: number): Promise<void> {
    await store.update<void>(SNAPSHOT_CACHE_INDEX_KEY, (current) => {
      const entries = readEntries(current);
      const existing = entries[sha256];
      if (!existing) return { result: undefined };
      if (onlyIfAccessedAt !== undefined && existing.accessedAt !== onlyIfAccessedAt) return { result: undefined };
      delete entries[sha256];
      return { write: { entries }, result: undefined };
    });
  }

  async function dropEntry(sha256: string): Promise<void> {
    await store.delete(blobKey(sha256)).catch(() => undefined);
    await removeFromIndex(sha256).catch(() => undefined);
  }

  async function touchIndex(sha256: string, size: number): Promise<void> {
    const evicted = await store.update<string[]>(SNAPSHOT_CACHE_INDEX_KEY, (current) => {
      const entries = readEntries(current);
      entries[sha256] = { size, accessedAt: nextTimestamp(entries, now()) };
      const drop = evictToFit(entries, maxBytes, sha256);
      return { write: { entries }, result: drop };
    });
    if (evicted.length > 0) {
      await Promise.all(evicted.map((hash) => store.delete(blobKey(hash)).catch(() => undefined)));
    }
  }

  return {
    async get(sha256, name, type) {
      let raw: SnapshotCacheValue | undefined;
      try {
        raw = await store.get(blobKey(sha256));
      } catch {
        return null;
      }
      if (raw === undefined) {
        await removeFromIndex(sha256).catch(() => undefined);
        return null;
      }
      const blob = extractBlob(raw);
      if (!blob) {
        await dropEntry(sha256);
        return null;
      }
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await blob.arrayBuffer());
        if ((await sha256Hex(bytes)) !== sha256) {
          await dropEntry(sha256);
          return null;
        }
      } catch {
        await dropEntry(sha256);
        return null;
      }
      if (bytes.byteLength <= maxBytes) {
        await touchIndex(sha256, bytes.byteLength).catch(() => undefined);
      }
      return new File([bytes as BlobPart], name, { type });
    },

    async put(sha256, data) {
      const blob = data instanceof Blob ? data : new Blob([data as BlobPart]);
      const size = blob.size;
      if (size > maxBytes) return;
      await enqueueWrite(async () => {
        let evicted: string[];
        let accessedAt: number;
        try {
          const planned = await store.update<{ evicted: string[]; accessedAt: number }>(SNAPSHOT_CACHE_INDEX_KEY, (current) => {
            const entries = readEntries(current);
            const ts = nextTimestamp(entries, now());
            entries[sha256] = { size, accessedAt: ts };
            const drop = evictToFit(entries, maxBytes, sha256);
            return { write: { entries }, result: { evicted: drop, accessedAt: ts } };
          });
          evicted = planned.evicted;
          accessedAt = planned.accessedAt;
        } catch {
          return;
        }
        if (evicted.length > 0) {
          await Promise.all(evicted.map((hash) => store.delete(blobKey(hash)).catch(() => undefined)));
        }
        try {
          await store.put(blobKey(sha256), { blob, size });
        } catch {
          await removeFromIndex(sha256, accessedAt).catch(() => undefined);
        }
      });
    },

    async delete(sha256) {
      await enqueueWrite(() => dropEntry(sha256));
    },
  };
}

export function withSnapshotCache(files: FileRepository, cache: SnapshotCache): FileRepository {
  const remoteGetByHash = files.getByHash;
  if (!remoteGetByHash) return files;
  const inFlight = new Map<string, Promise<Uint8Array | null>>();

  return {
    put: (reportId, fileId, file) => files.put(reportId, fileId, file),
    get: (reportId, fileId) => files.get(reportId, fileId),
    delete: (reportId, fileId) => files.delete(reportId, fileId),
    list: (reportId) => files.list(reportId),
    async getByHash(sha256, name, type, reportId) {
      const cached = await cache.get(sha256, name, type);
      if (cached) return cached;

      let pending = inFlight.get(sha256);
      if (!pending) {
        pending = (async () => {
          const file = await remoteGetByHash(sha256, name, type, reportId);
          if (!file) return null;
          const bytes = new Uint8Array(await file.arrayBuffer());
          if ((await sha256Hex(bytes)) === sha256) {
            await cache.put(sha256, bytes);
          }
          return bytes;
        })().finally(() => {
          if (inFlight.get(sha256) === pending) inFlight.delete(sha256);
        });
        inFlight.set(sha256, pending);
      }

      const bytes = await pending;
      return bytes ? new File([bytes as BlobPart], name, { type }) : null;
    },
  };
}
