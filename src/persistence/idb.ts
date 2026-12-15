export const QUERYCAST_DB = "querycast";
export const UNSAVED_STORE = "unsaved";
export const QUERYCAST_DB_VERSION = 5;

let cachedDb: IDBDatabase | null = null;
let dbPromise: Promise<IDBDatabase> | null = null;

function resetConnection() {
  cachedDb = null;
  dbPromise = null;
}

export function resetDatabaseForTests(): void {
  cachedDb?.close();
  resetConnection();
}

export function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("Browser storage (IndexedDB) is unavailable"));
  }
  if (cachedDb) return Promise.resolve(cachedDb);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(QUERYCAST_DB, QUERYCAST_DB_VERSION);
    } catch (err) {
      resetConnection();
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    req.onupgradeneeded = () => {
      const db = req.result;
      // Earlier versions also kept files and whole reports here.
      for (const name of db.objectStoreNames) if (name !== UNSAVED_STORE) db.deleteObjectStore(name);
      if (!db.objectStoreNames.contains(UNSAVED_STORE)) db.createObjectStore(UNSAVED_STORE);
    };

    req.onsuccess = () => {
      const db = req.result;
      cachedDb = db;
      db.onversionchange = () => {
        db.close();
        resetConnection();
      };
      db.onclose = () => {
        resetConnection();
      };
      resolve(db);
    };

    req.onerror = () => {
      const err = req.error ?? new Error("Failed to open IndexedDB");
      resetConnection();
      reject(err);
    };

    req.onblocked = () => {
      resetConnection();
      reject(new Error("IndexedDB open was blocked by another tab"));
    };
  });

  return dbPromise;
}

function executeTx<T>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let tx: IDBTransaction;
    let req: IDBRequest<T>;
    try {
      tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      req = op(store);
    } catch (err) {
      if (db === cachedDb) resetConnection();
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let settled = false;
    let resultValue: T;

    const fail = (fallback: string) => {
      if (settled) return;
      settled = true;
      reject(req.error ?? tx.error ?? new Error(fallback));
    };

    req.onsuccess = () => {
      resultValue = req.result;
    };
    req.onerror = () => fail("IndexedDB request failed");
    tx.oncomplete = () => {
      if (!settled) {
        settled = true;
        resolve(resultValue);
      }
    };
    tx.onerror = () => fail("IndexedDB transaction failed");
    tx.onabort = () => fail("IndexedDB transaction aborted");
  });
}

// Creates the transaction synchronously when cachedDb is already open so writes from pagehide survive unload.
export function runStoreTx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  if (cachedDb) {
    return executeTx(cachedDb, storeName, mode, op);
  }
  return openDatabase().then((db) => executeTx(db, storeName, mode, op));
}
