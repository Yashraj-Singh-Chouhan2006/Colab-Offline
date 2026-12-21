import * as Y from 'yjs';
import { IndexeddbPersistence, clearDocument, storeState } from 'y-indexeddb';
import {
  formatStorageError,
  isIndexedDBAvailable,
  isQuotaExceededError,
} from '../persistence/index.js';

export interface IndexedDBAdapterHandle {
  docName: string;
  /** Resolves when local IndexedDB state has been restored into the Y.Doc (or safely settled on error). */
  whenSynced: Promise<boolean>;
  /** Returns true once local IndexedDB state finished restoring without error. */
  isSynced: () => boolean;
  /** Returns the latest local persistence error, if any. */
  getLastError: () => unknown;
  /** True when the last error was caused by storage quota exhaustion. */
  hasQuotaError: () => boolean;
  /** Compacts and flushes the current Y.Doc state into IndexedDB. */
  flush: () => Promise<boolean>;
  /** Safely tears down listeners and closes IndexedDB without discarding unsynced data. */
  destroy: () => Promise<void>;
  /** Explicitly removes the IndexedDB database for this document. */
  clearData: () => Promise<void>;
}

export interface AttachIndexedDBOptions {
  docName: string;
  doc: Y.Doc;
  onSynced?: () => void;
  onError?: (error: unknown, isQuotaError: boolean) => void;
  /** Optional timeout (ms) for waiting on initial IndexedDB hydration. */
  loadTimeoutMs?: number;
}

/**
 * Internal shape of y-indexeddb@9.0.12's `_db` promise, used purely to attach a
 * rejection handler so openDB failures never trigger unhandled promise rejections.
 */
interface IndexeddbPersistenceInternal {
  _db?: Promise<IDBDatabase>;
}

/**
 * Attaches y-indexeddb persistence to a Y.Doc with explicit synced, quota, and error handling.
 *
 * Guarantees:
 * - Restores local state before resolving `whenSynced`.
 * - Never triggers unhandled promise rejections when IndexedDB fails to open.
 * - Never silently discards in-memory Y.Doc updates on persistence failure.
 */
export function attachIndexedDBPersistence(
  params: AttachIndexedDBOptions,
): IndexedDBAdapterHandle {
  let persistence: IndexeddbPersistence | null = null;
  let synced = false;
  let destroyed = false;
  let lastError: unknown = null;
  let quotaError = false;
  let resolveWhenSynced: (ok: boolean) => void = () => {};

  const whenSynced = new Promise<boolean>((resolve) => {
    resolveWhenSynced = resolve;
  });

  const settle = (ok: boolean): void => {
    resolveWhenSynced(ok);
  };

  const reportError = (error: unknown): void => {
    lastError = error;
    quotaError = isQuotaExceededError(error);
    params.onError?.(error, quotaError);
    settle(false);
  };

  const timeoutMs = params.loadTimeoutMs ?? 10_000;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const clearLoadTimer = (): void => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
  };

  const handleSynced = (): void => {
    if (destroyed) return;
    clearLoadTimer();
    synced = true;
    params.onSynced?.();
    settle(true);
  };

  if (!isIndexedDBAvailable()) {
    reportError(new Error(`IndexedDB unavailable for document "${params.docName}"`));
  } else {
    try {
      persistence = new IndexeddbPersistence(params.docName, params.doc);
      persistence.on('synced', handleSynced);

      // y-indexeddb@9.0.12 does not emit an 'error' event if idb.openDB rejects;
      // attach a catch handler to prevent unhandled rejections.
      const internalDbPromise = (persistence as unknown as IndexeddbPersistenceInternal)._db;
      if (internalDbPromise && typeof internalDbPromise.catch === 'function') {
        internalDbPromise.catch((err: unknown) => {
          if (destroyed) return;
          clearLoadTimer();
          reportError(err);
        });
      }

      if (timeoutMs > 0) {
        timeoutId = setTimeout(() => {
          if (!synced && !destroyed) {
            reportError(
              new Error(`Timed out after ${timeoutMs}ms restoring IndexedDB for "${params.docName}"`),
            );
          }
        }, timeoutMs);
      }
    } catch (err) {
      clearLoadTimer();
      reportError(err);
    }
  }

  return {
    docName: params.docName,
    whenSynced,
    isSynced: () => synced,
    getLastError: () => lastError,
    hasQuotaError: () => quotaError,
    flush: async () => {
      if (!persistence || destroyed) return false;
      try {
        await storeState(persistence, true);
        return true;
      } catch (err) {
        lastError = err;
        quotaError = isQuotaExceededError(err);
        params.onError?.(err, quotaError);
        return false;
      }
    },
    destroy: async () => {
      if (destroyed) return;
      destroyed = true;
      clearLoadTimer();
      if (persistence) {
        persistence.off('synced', handleSynced);
        try {
          await persistence.destroy();
        } catch (err) {
          // Swallow close failure only after surfacing if no prior error was recorded.
          if (lastError === null) {
            lastError = new Error(formatStorageError(err));
          }
        }
      }
      settle(synced);
    },
    clearData: async () => {
      destroyed = true;
      clearLoadTimer();
      if (persistence) {
        persistence.off('synced', handleSynced);
        try {
          await persistence.clearData();
        } catch (err) {
          lastError = err;
          quotaError = isQuotaExceededError(err);
          params.onError?.(err, quotaError);
        }
      } else if (isIndexedDBAvailable()) {
        try {
          await clearDocument(params.docName);
        } catch (err) {
          lastError = err;
          quotaError = isQuotaExceededError(err);
          params.onError?.(err, quotaError);
        }
      }
      synced = false;
      settle(false);
    },
  };
}

/**
 * Deletes a persisted document database by name using y-indexeddb's `clearDocument`.
 */
export async function deletePersistedDocument(docName: string): Promise<void> {
  if (!isIndexedDBAvailable()) return;
  await clearDocument(docName);
}
