import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FILE_CACHE_STORE, resetDatabaseForTests } from "./idb";
import { createIdbStore, createMemoryStore, type KeyValueStore } from "./kvStore";
import { createLocalFileRepository, type FileRecord } from "./localFiles";
import { createLegacyFileCache } from "./migrateDraft";
import type { FileRepository } from "./repositories";
import { sha256Hex } from "./sha256";
import {
  createSnapshotCache,
  SNAPSHOT_CACHE_PREFIX,
  withSnapshotCache,
  type SnapshotCacheValue,
} from "./snapshotCache";

const SNAPSHOT_TYPE = "application/vnd.apache.parquet";

const bytesOf = (text: string) => new TextEncoder().encode(text);
const hashOf = (text: string) => sha256Hex(bytesOf(text));

function describeSnapshotCache(label: string, makeStore: () => KeyValueStore<SnapshotCacheValue>) {
  describe(`createSnapshotCache (${label})`, () => {
    it("returns null on a miss", async () => {
      const cache = createSnapshotCache({ store: makeStore() });
      expect(await cache.get(await hashOf("missing"), "ds_1.parquet", SNAPSHOT_TYPE)).toBeNull();
    });

    it("stores bytes by hash and returns a File with the caller's requested name and type", async () => {
      const cache = createSnapshotCache({ store: makeStore() });
      const data = "PAR1-sales-data";
      const hash = await hashOf(data);

      await cache.put(hash, bytesOf(data));

      const first = await cache.get(hash, "ds_a.parquet", SNAPSHOT_TYPE);
      expect(first).not.toBeNull();
      expect(first!.name).toBe("ds_a.parquet");
      expect(first!.type).toBe(SNAPSHOT_TYPE);
      expect(await first!.text()).toBe(data);

      const second = await cache.get(hash, "ds_b.typed.parquet", SNAPSHOT_TYPE);
      expect(second!.name).toBe("ds_b.typed.parquet");
      expect(await second!.text()).toBe(data);
    });

    it("checks cached bytes against the hash and drops corrupted entries", async () => {
      const store = makeStore();
      const cache = createSnapshotCache({ store });
      const hash = await hashOf("valid-bytes");

      await cache.put(hash, bytesOf("valid-bytes"));
      await store.put(`${SNAPSHOT_CACHE_PREFIX}${hash}`, { blob: new Blob(["tampered"]), size: 8 });

      expect(await cache.get(hash, "ds_1.parquet", SNAPSHOT_TYPE)).toBeNull();
      expect(await store.get(`${SNAPSHOT_CACHE_PREFIX}${hash}`)).toBeUndefined();
    });

    it("treats unreadable non-Blob records as a miss and deletes them", async () => {
      const store = makeStore();
      const cache = createSnapshotCache({ store });
      const hash = await hashOf("good");

      await store.put(`${SNAPSHOT_CACHE_PREFIX}${hash}`, { blob: "not-a-blob" as unknown as Blob, size: 10 });

      expect(await cache.get(hash, "ds_1.parquet", SNAPSHOT_TYPE)).toBeNull();
      expect(await store.get(`${SNAPSHOT_CACHE_PREFIX}${hash}`)).toBeUndefined();
    });

    it("enforces maxBytes with least-recently-used eviction", async () => {
      const store = makeStore();
      const cache = createSnapshotCache({ store, maxBytes: 25 });
      const a = "aaaaaaaaaa";
      const b = "bbbbbbbbbb";
      const c = "cccccccccc";
      const [hA, hB, hC] = await Promise.all([hashOf(a), hashOf(b), hashOf(c)]);

      await cache.put(hA, bytesOf(a));
      await cache.put(hB, bytesOf(b));
      expect(await (await cache.get(hA, "a.parquet", SNAPSHOT_TYPE))?.text()).toBe(a);

      await cache.put(hC, bytesOf(c));

      expect(await cache.get(hB, "b.parquet", SNAPSHOT_TYPE)).toBeNull();
      expect(await store.get(`${SNAPSHOT_CACHE_PREFIX}${hB}`)).toBeUndefined();
      expect(await (await cache.get(hA, "a.parquet", SNAPSHOT_TYPE))?.text()).toBe(a);
      expect(await (await cache.get(hC, "c.parquet", SNAPSHOT_TYPE))?.text()).toBe(c);
    });

    it("evicts multiple least-recently-used entries when needed to fit a larger entry", async () => {
      const store = makeStore();
      const cache = createSnapshotCache({ store, maxBytes: 25 });
      const a = "aaaaaaaaaa"; // 10
      const b = "bbbbbbbbbb"; // 10
      const big = "12345678901234567890"; // 20
      const [hA, hB, hBig] = await Promise.all([hashOf(a), hashOf(b), hashOf(big)]);

      await cache.put(hA, bytesOf(a));
      await cache.put(hB, bytesOf(b));
      await cache.put(hBig, bytesOf(big));

      expect(await cache.get(hA, "a.parquet", SNAPSHOT_TYPE)).toBeNull();
      expect(await cache.get(hB, "b.parquet", SNAPSHOT_TYPE)).toBeNull();
      expect(await (await cache.get(hBig, "big.parquet", SNAPSHOT_TYPE))?.text()).toBe(big);
    });

    it("skips entries larger than maxBytes without evicting existing entries", async () => {
      const cache = createSnapshotCache({ store: makeStore(), maxBytes: 15 });
      const small = "small-data"; // 10
      const huge = "0123456789abcdef"; // 16 > 15
      const [hSmall, hHuge] = await Promise.all([hashOf(small), hashOf(huge)]);

      await cache.put(hSmall, bytesOf(small));
      await cache.put(hHuge, bytesOf(huge));

      expect(await cache.get(hHuge, "huge.parquet", SNAPSHOT_TYPE)).toBeNull();
      expect(await (await cache.get(hSmall, "small.parquet", SNAPSHOT_TYPE))?.text()).toBe(small);
    });

    it("does not double-count size when re-putting an already cached hash", async () => {
      const cache = createSnapshotCache({ store: makeStore(), maxBytes: 25 });
      const a = "aaaaaaaaaa"; // 10
      const b = "bbbbbbbbbb"; // 10
      const [hA, hB] = await Promise.all([hashOf(a), hashOf(b)]);

      await cache.put(hA, bytesOf(a));
      await cache.put(hB, bytesOf(b));
      await cache.put(hA, bytesOf(a));

      expect(await (await cache.get(hA, "a.parquet", SNAPSHOT_TYPE))?.text()).toBe(a);
      expect(await (await cache.get(hB, "b.parquet", SNAPSHOT_TYPE))?.text()).toBe(b);
    });

    it("coexists cleanly with local report files and legacy cache migration in the same store", async () => {
      const sharedStore = makeStore();
      const localFiles = createLocalFileRepository(sharedStore as unknown as KeyValueStore<FileRecord>);
      const legacy = createLegacyFileCache(sharedStore as unknown as KeyValueStore<FileRecord>);
      const cache = createSnapshotCache({ store: sharedStore, maxBytes: 15 });

      await localFiles.put("rpt_1", "ds_1", new File(["a,b\n1,2\n"], "sales.csv", { type: "text/csv" }));
      const s1 = "1111111111"; // 10
      const s2 = "2222222222"; // 10
      const [h1, h2] = await Promise.all([hashOf(s1), hashOf(s2)]);
      await cache.put(h1, bytesOf(s1));
      await cache.put(h2, bytesOf(s2)); // evicts h1

      expect(await localFiles.list("rpt_1")).toEqual(["ds_1"]);
      expect(await (await localFiles.get("rpt_1", "ds_1"))?.text()).toBe("a,b\n1,2\n");
      expect(await legacy.list()).toEqual([]);
    });

    it("degrades safely when storage reads or writes fail", async () => {
      const backing = makeStore();
      const failingWrite: KeyValueStore<SnapshotCacheValue> = {
        ...backing,
        put: async (key, value) => {
          if (key.startsWith(SNAPSHOT_CACHE_PREFIX) && !key.endsWith("_index")) {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          }
          return backing.put(key, value);
        },
      };
      const cache = createSnapshotCache({ store: failingWrite, maxBytes: 15 });
      const a = "aaaaaaaaaa"; // 10
      const b = "bbbbbbbbbb"; // 10
      const [hA, hB] = await Promise.all([hashOf(a), hashOf(b)]);

      await expect(cache.put(hA, bytesOf(a))).resolves.toBeUndefined();
      expect(await cache.get(hA, "a.parquet", SNAPSHOT_TYPE)).toBeNull();

      const working = createSnapshotCache({ store: backing, maxBytes: 15 });
      await working.put(hB, bytesOf(b));
      expect(await (await working.get(hB, "b.parquet", SNAPSHOT_TYPE))?.text()).toBe(b);

      const failingRead: KeyValueStore<SnapshotCacheValue> = {
        ...backing,
        get: async () => {
          throw new Error("IDB unavailable");
        },
      };
      const broken = createSnapshotCache({ store: failingRead });
      expect(await broken.get(hB, "b.parquet", SNAPSHOT_TYPE)).toBeNull();
    });
  });
}

describeSnapshotCache("in-memory store", () => createMemoryStore<SnapshotCacheValue>());
describeSnapshotCache("IndexedDB FILE_CACHE_STORE", () => createIdbStore<SnapshotCacheValue>(FILE_CACHE_STORE));

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetDatabaseForTests();
});

describe("withSnapshotCache", () => {
  function fakeRemote(blobs: Map<string, string>) {
    const fetched: string[] = [];
    const repo: FileRepository = {
      put: vi.fn(async () => {}),
      get: vi.fn(async () => null),
      delete: vi.fn(async () => {}),
      list: vi.fn(async () => []),
      getByHash: vi.fn(async (sha256, name, type) => {
        fetched.push(sha256);
        const content = blobs.get(sha256);
        return content !== undefined ? new File([content], name, { type }) : null;
      }),
    };
    return { repo, fetched };
  }

  it("downloads once and serves subsequent reads (including for another report) from cache", async () => {
    const data = "PAR1-cached-rows";
    const hash = await hashOf(data);
    const { repo, fetched } = fakeRemote(new Map([[hash, data]]));
    const cache = createSnapshotCache({ store: createMemoryStore<SnapshotCacheValue>() });
    const files = withSnapshotCache(repo, cache);

    const first = await files.getByHash!(hash, "ds_1.typed.parquet", SNAPSHOT_TYPE);
    expect(await first?.text()).toBe(data);
    expect(fetched).toEqual([hash]);

    const second = await files.getByHash!(hash, "ds_other.typed.parquet", SNAPSHOT_TYPE);
    expect(second?.name).toBe("ds_other.typed.parquet");
    expect(await second?.text()).toBe(data);
    expect(fetched).toEqual([hash]);
  });

  it("downloads only the new snapshot when a source changes", async () => {
    const unchanged = "PAR1-source-one";
    const oldTwo = "PAR1-source-two-v1";
    const newTwo = "PAR1-source-two-v2";
    const [h1, h2Old, h2New] = await Promise.all([hashOf(unchanged), hashOf(oldTwo), hashOf(newTwo)]);
    const { repo, fetched } = fakeRemote(
      new Map([
        [h1, unchanged],
        [h2Old, oldTwo],
        [h2New, newTwo],
      ]),
    );
    const cache = createSnapshotCache({ store: createMemoryStore<SnapshotCacheValue>() });
    const files = withSnapshotCache(repo, cache);

    await files.getByHash!(h1, "ds_1.parquet", SNAPSHOT_TYPE);
    await files.getByHash!(h2Old, "ds_2.parquet", SNAPSHOT_TYPE);
    fetched.length = 0;

    expect(await (await files.getByHash!(h1, "ds_1.parquet", SNAPSHOT_TYPE))?.text()).toBe(unchanged);
    expect(await (await files.getByHash!(h2New, "ds_2.parquet", SNAPSHOT_TYPE))?.text()).toBe(newTwo);
    expect(fetched).toEqual([h2New]);
  });

  it("falls back to downloading when cached bytes fail hash verification, and repairs the cache", async () => {
    const data = "PAR1-authentic";
    const hash = await hashOf(data);
    const store = createMemoryStore<SnapshotCacheValue>();
    const cache = createSnapshotCache({ store });
    const { repo, fetched } = fakeRemote(new Map([[hash, data]]));
    const files = withSnapshotCache(repo, cache);

    await files.getByHash!(hash, "ds_1.parquet", SNAPSHOT_TYPE);
    expect(fetched).toEqual([hash]);
    await store.put(`${SNAPSHOT_CACHE_PREFIX}${hash}`, { blob: new Blob(["corrupted!"]), size: 10 });

    const repaired = await files.getByHash!(hash, "ds_1.parquet", SNAPSHOT_TYPE);
    expect(await repaired?.text()).toBe(data);
    expect(fetched).toEqual([hash, hash]);

    const fromCache = await files.getByHash!(hash, "ds_1.parquet", SNAPSHOT_TYPE);
    expect(await fromCache?.text()).toBe(data);
    expect(fetched).toEqual([hash, hash]);
  });

  it("deduplicates concurrent downloads for the same hash", async () => {
    const data = "PAR1-shared";
    const hash = await hashOf(data);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getByHash = vi.fn(async (_sha: string, name: string, type: string) => {
      await gate;
      return new File([data], name, { type });
    });
    const repo: FileRepository = {
      put: vi.fn(async () => {}),
      get: vi.fn(async () => null),
      delete: vi.fn(async () => {}),
      list: vi.fn(async () => []),
      getByHash,
    };
    const files = withSnapshotCache(repo, createSnapshotCache({ store: createMemoryStore<SnapshotCacheValue>() }));

    const p1 = files.getByHash!(hash, "ds_1.parquet", SNAPSHOT_TYPE);
    const p2 = files.getByHash!(hash, "ds_2.parquet", SNAPSHOT_TYPE);
    release();
    const [f1, f2] = await Promise.all([p1, p2]);

    expect(getByHash).toHaveBeenCalledTimes(1);
    expect(f1?.name).toBe("ds_1.parquet");
    expect(f2?.name).toBe("ds_2.parquet");
    expect(await f1?.text()).toBe(data);
    expect(await f2?.text()).toBe(data);
  });

  it("serves cached bytes even when the remote repository is unreachable", async () => {
    const data = "PAR1-offline-ready";
    const hash = await hashOf(data);
    let offline = false;
    const repo: FileRepository = {
      put: vi.fn(async () => {}),
      get: vi.fn(async () => null),
      delete: vi.fn(async () => {}),
      list: vi.fn(async () => []),
      getByHash: vi.fn(async (_sha, name, type) => {
        if (offline) throw new Error("network down");
        return new File([data], name, { type });
      }),
    };
    const files = withSnapshotCache(repo, createSnapshotCache({ store: createMemoryStore<SnapshotCacheValue>() }));

    await files.getByHash!(hash, "ds_1.parquet", SNAPSHOT_TYPE);
    offline = true;

    const cached = await files.getByHash!(hash, "ds_1.parquet", SNAPSHOT_TYPE);
    expect(await cached?.text()).toBe(data);
    await expect(files.getByHash!(await hashOf("other"), "ds_2.parquet", SNAPSHOT_TYPE)).rejects.toThrow("network down");
  });

  it("does not cache remote bytes that do not match the requested hash", async () => {
    const expectedHash = await hashOf("expected-bytes");
    const repo: FileRepository = {
      put: vi.fn(async () => {}),
      get: vi.fn(async () => null),
      delete: vi.fn(async () => {}),
      list: vi.fn(async () => []),
      getByHash: vi.fn(async (_sha, name, type) => new File(["wrong-bytes"], name, { type })),
    };
    const cache = createSnapshotCache({ store: createMemoryStore<SnapshotCacheValue>() });
    const files = withSnapshotCache(repo, cache);

    await files.getByHash!(expectedHash, "ds_1.parquet", SNAPSHOT_TYPE);
    expect(await cache.get(expectedHash, "ds_1.parquet", SNAPSHOT_TYPE)).toBeNull();
  });

  it("leaves getByHash undefined when the wrapped repository has none", () => {
    const localRepo: FileRepository = {
      put: vi.fn(async () => {}),
      get: vi.fn(async () => null),
      delete: vi.fn(async () => {}),
      list: vi.fn(async () => []),
    };
    const wrapped = withSnapshotCache(localRepo, createSnapshotCache({ store: createMemoryStore<SnapshotCacheValue>() }));
    expect(wrapped.getByHash).toBeUndefined();
  });
});
