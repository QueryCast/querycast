import { runStoreTx } from "./idb";

export interface KeyValueStore<V> {
  get(key: string): Promise<V | undefined>;
  put(key: string, value: V): Promise<void>;
  /** With `matches`, only if what is stored now does. */
  delete(key: string, matches?: (value: V) => boolean): Promise<void>;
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
    async delete(key, matches) {
      if (!matches || (map.has(key) && matches(map.get(key)!))) map.delete(key);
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
    async delete(key, matches) {
      if (!matches) {
        await runStoreTx(storeName, "readwrite", (store) => store.delete(key));
        return;
      }
      await runStoreTx<V | undefined>(storeName, "readwrite", (store) => {
        // In one transaction, so another tab's write can't land between the two.
        const found: IDBRequest<V | undefined> = store.get(key);
        found.addEventListener("success", () => {
          if (found.result !== undefined && matches(found.result)) store.delete(key);
        });
        return found;
      });
    },
    async keys(prefix = "") {
      const all = await runStoreTx<IDBValidKey[]>(storeName, "readonly", (store) => store.getAllKeys());
      return all.filter((key): key is string => typeof key === "string" && key.startsWith(prefix));
    },
  };
}
