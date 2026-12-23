import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  OfflineWorkspaceStore,
  attachIndexedDBPersistence,
  checkStorageAvailability,
  createLocalCheckpoint,
  isQuotaExceededError,
  restoreLocalCheckpoint,
} from '../index.js';

function createMemoryKV() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('@offlinemesh/offline-storage', () => {
  it('detects quota exceeded errors accurately', () => {
    expect(isQuotaExceededError({ name: 'QuotaExceededError' })).toBe(true);
    expect(isQuotaExceededError({ code: 22 })).toBe(true);
    expect(isQuotaExceededError(new Error('Storage quota exceeded'))).toBe(true);
    expect(isQuotaExceededError(new Error('Network timeout'))).toBe(false);
    expect(isQuotaExceededError(null)).toBe(false);
  });

  it('reports storage diagnostics cleanly in non-browser runtimes', async () => {
    const diag = await checkStorageAvailability();
    expect(diag.indexedDBSupported).toBe(false);
    expect(diag.available).toBe(false);
    expect(diag.reason).toBeTruthy();
  });

  it('handles missing IndexedDB without unhandled promise rejections or data loss', async () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'unsynced local work');

    let capturedError: unknown = null;
    const handle = attachIndexedDBPersistence({
      docName: 'offlinemesh:project:p1:file:f1',
      doc,
      onError: (err) => {
        capturedError = err;
      },
    });

    const synced = await handle.whenSynced;
    expect(synced).toBe(false);
    expect(handle.isSynced()).toBe(false);
    expect(capturedError).toBeTruthy();
    // Crucial: unsynchronized in-memory state must NOT be discarded.
    expect(doc.getText('content').toString()).toBe('unsynced local work');

    await handle.destroy();
    doc.destroy();
  });

  it('persists project and file metadata across store reloads and preserves fileId on rename', () => {
    const kv = createMemoryKV();
    const store1 = new OfflineWorkspaceStore({ backend: kv });

    store1.markCached('proj-1', 'OfflineMesh Demo');
    const created = store1.upsertFileMetadata({
      projectId: 'proj-1',
      fileId: 'file-1',
      path: 'src/index.ts',
    });
    expect(created.docName).toBe('offlinemesh:project:proj-1:file:file-1');

    const renamed = store1.renameFileMetadata('proj-1', 'file-1', 'src/main.ts');
    expect(renamed.fileId).toBe('file-1');
    expect(renamed.docName).toBe(created.docName);
    expect(renamed.path).toBe('src/main.ts');

    // Simulate reload with a fresh store instance reading the same backend
    const store2 = new OfflineWorkspaceStore({ backend: kv });
    expect(store2.isCached('proj-1')).toBe(true);
    expect(store2.listCached()).toEqual(['proj-1']);
    const reloaded = store2.getFileMetadata('proj-1', 'file-1');
    expect(reloaded?.path).toBe('src/main.ts');
    expect(reloaded?.docName).toBe('offlinemesh:project:proj-1:file:file-1');
  });

  it('creates and restores immutable binary local checkpoints', () => {
    const source = new Y.Doc();
    source.getText('content').insert(0, 'checkpoint state v1');
    const cp = createLocalCheckpoint('offlinemesh:project:p:file:f', source);

    const restored = new Y.Doc();
    restoreLocalCheckpoint(restored, cp);
    expect(restored.getText('content').toString()).toBe('checkpoint state v1');

    source.destroy();
    restored.destroy();
  });
});
