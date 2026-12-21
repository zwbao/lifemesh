/**
 * Browser persistence for the portal: one IndexedDB database with a few object
 * stores (organisation wallet, drafts, submission history, settings). Falls
 * back to an in-memory map where IndexedDB does not exist (tests, Node).
 *
 * The browser profile *is* the organisation's key store. Nothing here ever
 * leaves the device unencrypted; `wallet.ts` offers an explicit export for
 * backup that the operator must treat like a password.
 */

export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
  /** Replaces every entry. */
  replace<T>(entries: Record<string, T>): Promise<void>;
}

const memory = new Map<string, Map<string, unknown>>();

/** Opens (or creates) a store by name. Safe to call repeatedly; the same name maps to the same storage. */
export async function openStore(name: string): Promise<KeyValueStore> {
  if (typeof indexedDB === 'undefined') return memoryStore(name);
  try {
    return indexedDbStore(name);
  } catch (error) {
    // Private-browsing modes and storage quotas can refuse IndexedDB; losing settings is better than failing to open.
    console.warn(`IndexedDB unavailable for "${name}", falling back to memory`, error);
    return memoryStore(name);
  }
}

function memoryStore(name: string): KeyValueStore {
  let map = memory.get(name);
  if (!map) {
    map = new Map();
    memory.set(name, map);
  }
  const store = map;
  return {
    async get<T>(key: string) {
      return structuredClone(store.get(key)) as T | undefined;
    },
    async set(key: string, value: unknown) {
      store.set(key, structuredClone(value));
    },
    async delete(key: string) {
      store.delete(key);
    },
    async keys() {
      return [...store.keys()];
    },
    async replace(entries: Record<string, unknown>) {
      store.clear();
      for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
    },
  };
}

function indexedDbStore(name: string): KeyValueStore {
  const database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('lifemesh-portal', 1);
    request.onupgradeneeded = () => {
      for (const storeName of ['wallet', 'drafts', 'submissions', 'settings']) {
        if (!request.result.objectStoreNames.contains(storeName)) request.result.createObjectStore(storeName);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    request.onblocked = () => reject(new Error('IndexedDB open blocked by another tab'));
  });
  const run = async <T>(mode: IDBTransactionMode, body: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await database;
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(name, mode);
      const request = body(transaction.objectStore(name));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
  };
  return {
    async get<T>(key: string) {
      const value = await run<unknown>('readonly', (store) => store.get(key));
      return value === undefined ? undefined : (structuredClone(value) as T);
    },
    async set(key: string, value: unknown) {
      await run('readwrite', (store) => store.put(structuredClone(value), key));
    },
    async delete(key: string) {
      await run('readwrite', (store) => store.delete(key));
    },
    async keys() {
      return (await run<IDBValidKey[]>('readonly', (store) => store.getAllKeys())).map(String);
    },
    async replace(entries: Record<string, unknown>) {
      const db = await database;
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(name, 'readwrite');
        transaction.objectStore(name).clear();
        for (const [key, value] of Object.entries(entries)) transaction.objectStore(name).put(structuredClone(value), key);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB replace failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB replace aborted'));
      });
    },
  };
}
