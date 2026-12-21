import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';

export interface IndexedDBAdapterHandle {
  docName: string;
  destroy: () => Promise<void>;
}

/**
 * Attaches y-indexeddb persistence to a Y.Doc with explicit synced & error callbacks (TRD §5.1 & §9).
 * Extracted from apps/web so local persistence is owned by @offlinemesh/offline-storage.
 */
export function attachIndexedDBPersistence(params: {
  docName: string;
  doc: Y.Doc;
  onSynced?: () => void;
  onError?: (error: unknown) => void;
}): IndexedDBAdapterHandle {
  let persistence: IndexeddbPersistence | null = null;
  try {
    persistence = new IndexeddbPersistence(params.docName, params.doc);
    persistence.on('synced', () => {
      params.onSynced?.();
    });
  } catch (err) {
    params.onError?.(err);
  }

  return {
    docName: params.docName,
    destroy: async () => {
      if (persistence) {
        await persistence.destroy();
      }
    },
  };
}
