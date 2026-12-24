/**
 * IndexedDB cache for downloaded VSIX blobs.
 *
 * Enables offline reinstall of already-downloaded extensions and persists
 * the original archive so re-install doesn't require re-download. Bound by
 * a configurable size quota with LRU eviction.
 */

const DB_NAME = 'OfflineMesh';
const STORE_NAME = 'vsix-cache';
const DB_VERSION = 1;
const MAX_TOTAL_BYTES = 600 * 1024 * 1024; // 600 MB shared cache budget
const MAX_SINGLE_BYTES = 200 * 1024 * 1024; // per-extension cap

interface CachedVsix {
  extensionId: string;
  version: string;
  sizeBytes: number;
  downloadedAt: number;
  blob: Blob;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
    req.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'extensionId' });
        store.createIndex('downloadedAt', 'downloadedAt', { unique: false });
      }
    };
  });
  return dbPromise;
}

async function getStore(mode: IDBTransactionMode): Promise<IDBObjectStore> {
  const db = await openDb();
  const tx = db.transaction(STORE_NAME, mode);
  // Resolve synchronously while the transaction is still active; calling
  // objectStore() later (e.g. on tx.oncomplete) throws InvalidStateError.
  return tx.objectStore(STORE_NAME);
}

async function totalCachedBytes(): Promise<number> {
  try {
    const store = await getStore('readonly');
    return new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => {
        const items = req.result as CachedVsix[];
        resolve(items.reduce((sum, item) => sum + item.sizeBytes, 0));
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return 0;
  }
}

async function evictIfNeeded(neededBytes: number): Promise<void> {
  const current = await totalCachedBytes();
  if (current + neededBytes <= MAX_TOTAL_BYTES) return;
  const store = await getStore('readonly');
  const all = await new Promise<CachedVsix[]>((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result as CachedVsix[]);
    req.onerror = () => reject(req.error);
  });
  all.sort((a, b) => a.downloadedAt - b.downloadedAt); // LRU: oldest first
  let toFree = current + neededBytes - MAX_TOTAL_BYTES;
  const delStore = await getStore('readwrite');
  for (const item of all) {
    if (toFree <= 0) break;
    delStore.delete(item.extensionId);
    toFree -= item.sizeBytes;
  }
}

/**
 * Stores a downloaded VSIX blob in IndexedDB. Returns false if the extension
 * is too large or the cache is full.
 */
export async function cacheVsix(
  extensionId: string,
  version: string,
  buffer: ArrayBuffer,
): Promise<boolean> {
  const sizeBytes = buffer.byteLength;
  if (sizeBytes > MAX_SINGLE_BYTES) return false;
  await evictIfNeeded(sizeBytes);
  const blob = new Blob([buffer], { type: 'application/octet-stream' });
  try {
    const store = await getStore('readwrite');
    await new Promise((resolve, reject) => {
      const req = store.put({
        extensionId,
        version,
        sizeBytes,
        downloadedAt: Date.now(),
        blob,
      } as CachedVsix);
      req.onsuccess = () => resolve(undefined);
      req.onerror = () => reject(req.error);
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Retrieves a cached VSIX blob by extension id. Returns null if not cached.
 */
export async function getCachedVsix(
  extensionId: string,
): Promise<{ buffer: ArrayBuffer; version: string; sizeBytes: number } | null> {
  try {
    const store = await getStore('readonly');
    return new Promise((resolve, reject) => {
      const req = store.get(extensionId);
      req.onsuccess = () => {
        const item = req.result as CachedVsix | undefined;
        if (!item) return resolve(null);
        item.blob.arrayBuffer().then((buffer) =>
          resolve({ buffer, version: item.version, sizeBytes: item.sizeBytes }),
        );
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function removeCachedVsix(extensionId: string): Promise<void> {
  try {
    const store = await getStore('readwrite');
    await new Promise((resolve, reject) => {
      const req = store.delete(extensionId);
      req.onsuccess = () => resolve(undefined);
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Ignore.
  }
}

export async function getCacheStats(): Promise<{
  count: number;
  totalBytes: number;
  maxBytes: number;
}> {
  try {
    const store = await getStore('readonly');
    const items = await new Promise<CachedVsix[]>((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result as CachedVsix[]);
      req.onerror = () => reject(req.error);
    });
    return {
      count: items.length,
      totalBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
      maxBytes: MAX_TOTAL_BYTES,
    };
  } catch {
    return { count: 0, totalBytes: 0, maxBytes: MAX_TOTAL_BYTES };
  }
}

export function isIndexedDBAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}
