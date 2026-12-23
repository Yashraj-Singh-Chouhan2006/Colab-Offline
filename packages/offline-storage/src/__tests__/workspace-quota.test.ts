import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STORAGE_WARNING_THRESHOLD,
  OfflineWorkspaceStore,
  evictUnpinnedProjectStorage,
  isStorageNearQuota,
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

describe('@offlinemesh/offline-storage quota & eviction', () => {
  it('detects storage near quota with configurable thresholds', () => {
    const base = { available: true, indexedDBSupported: true, persisted: false };

    expect(DEFAULT_STORAGE_WARNING_THRESHOLD).toBe(0.85);
    expect(isStorageNearQuota({ ...base, usageRatio: 0.84 })).toBe(false);
    expect(isStorageNearQuota({ ...base, usageRatio: 0.85 })).toBe(true);
    expect(isStorageNearQuota({ ...base, usageRatio: 0.9 })).toBe(true);

    // Falls back to computing ratio from raw bytes when usageRatio is unavailable.
    expect(isStorageNearQuota({ ...base, usageBytes: 90, quotaBytes: 100 })).toBe(true);
    expect(isStorageNearQuota({ ...base, usageBytes: 50, quotaBytes: 100 })).toBe(false);

    // Configurable threshold.
    expect(isStorageNearQuota({ ...base, usageRatio: 0.6 }, 0.5)).toBe(true);
    expect(isStorageNearQuota({ ...base, usageRatio: 0.6 }, 0.7)).toBe(false);

    // Unknown/unavailable diagnostics never warn.
    expect(
      isStorageNearQuota({ available: false, indexedDBSupported: false, persisted: false }),
    ).toBe(false);
    expect(isStorageNearQuota(undefined)).toBe(false);
  });

  it('lists unpinned projects and safely evicts them only on explicit invocation', () => {
    const kv = createMemoryKV();
    const store = new OfflineWorkspaceStore({ backend: kv });

    store.markCached('pinned', 'Pinned Project');
    store.upsertFileMetadata({ projectId: 'pinned', fileId: 'f-p', path: 'pinned.ts' });
    store.upsertFileMetadata({ projectId: 'unpinned-1', fileId: 'f-1', path: 'one.ts' });
    store.upsertFileMetadata({ projectId: 'unpinned-2', fileId: 'f-2', path: 'two.ts' });

    expect(store.listCached()).toEqual(['pinned']);
    expect(store.listUnpinnedProjects()).toEqual(['unpinned-1', 'unpinned-2']);

    // Pinned projects cannot be evicted through the unpinned helper.
    expect(store.evictUnpinnedProject('pinned')).toBe(false);
    expect(store.isCached('pinned')).toBe(true);
    expect(store.getProject('pinned')).toBeDefined();
    expect(store.evictUnpinnedProject('does-not-exist')).toBe(false);

    // Explicit eviction of an unpinned project removes metadata and persists.
    expect(store.evictUnpinnedProject('unpinned-1')).toBe(true);
    expect(store.getProject('unpinned-1')).toBeUndefined();
    expect(store.listUnpinnedProjects()).toEqual(['unpinned-2']);

    const reloaded = new OfflineWorkspaceStore({ backend: kv });
    expect(reloaded.getProject('unpinned-1')).toBeUndefined();
    expect(reloaded.listUnpinnedProjects()).toEqual(['unpinned-2']);
    expect(reloaded.isCached('pinned')).toBe(true);

    // Metadata cleanup helpers are explicit and targeted.
    expect(store.removeFileMetadata('pinned', 'f-p')).toBe(true);
    expect(store.removeFileMetadata('pinned', 'f-p')).toBe(false);
    expect(store.getProject('pinned')?.files['f-p']).toBeUndefined();
    expect(store.removeProjectMetadata('unpinned-2')).toBe(true);
    expect(store.removeProjectMetadata('unpinned-2')).toBe(false);
  });

  it('evicts IndexedDB document databases + metadata for unpinned projects only', async () => {
    const kv = createMemoryKV();
    const store = new OfflineWorkspaceStore({ backend: kv });

    store.markCached('pinned-proj', 'Pinned');
    store.upsertFileMetadata({ projectId: 'pinned-proj', fileId: 'f-1', path: 'a.ts' });
    store.upsertFileMetadata({ projectId: 'temp-proj', fileId: 'f-2', path: 'b.ts' });
    store.upsertFileMetadata({ projectId: 'temp-proj', fileId: 'f-3', path: 'c.ts' });

    const deletedDocs: string[] = [];
    const deleteDoc = async (docName: string) => {
      deletedDocs.push(docName);
    };

    const pinnedResult = await evictUnpinnedProjectStorage(store, 'pinned-proj', deleteDoc);
    expect(pinnedResult).toEqual({ evicted: false, deletedDocs: 0 });
    expect(deletedDocs).toHaveLength(0);

    const tempResult = await evictUnpinnedProjectStorage(store, 'temp-proj', deleteDoc);
    expect(tempResult).toEqual({ evicted: true, deletedDocs: 2 });
    expect(deletedDocs).toEqual([
      'offlinemesh:project:temp-proj:file:f-2',
      'offlinemesh:project:temp-proj:file:f-3',
      'offlinemesh:project:temp-proj:manifest',
    ]);
    expect(store.getProject('temp-proj')).toBeUndefined();
  });
});
