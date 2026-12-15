import { runStoreTx } from "./idb";

export interface KeyValueStore<V> {
  get(key: string): Promise<V | undefined>;
  put(key: string, value: V): Promise<void>;
  delete(key: string): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
}

export function createMemoryStore<V>(): KeyValueStore<V> {
  const map = new Map<string, V>();
  return {
    async get(key) {
      return map.get(key);
    },
    async put(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
    async keys(prefix = "") {
      return [...map.keys()].filter((key) => key.startsWith(prefix));
    },
  };
}

export function createIdbStore<V>(storeName: string): KeyValueStore<V> {
  return {
    async get(key) {
      return (await runStoreTx<V | undefined>(storeName, "readonly", (store) => store.get(key))) ?? undefined;
    },
    async put(key, value) {
      await runStoreTx(storeName, "readwrite", (store) => store.put(value, key));
    },
    async delete(key) {
      await runStoreTx(storeName, "readwrite", (store) => store.delete(key));
    },
    async keys(prefix = "") {
      const all = await runStoreTx<IDBValidKey[]>(storeName, "readonly", (store) => store.getAllKeys());
      return all.filter((key): key is string => typeof key === "string" && key.startsWith(prefix));
    },
  };
}
