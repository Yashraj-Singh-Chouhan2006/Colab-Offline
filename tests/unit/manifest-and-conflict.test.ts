import { describe, expect, it } from 'vitest';
import {
  WorkspaceManifest,
  normalizeProjectPath,
} from '../../packages/project-manifest/src/index';
import {
  ConflictJournal,
  classifyFileEditConflict,
} from '../../packages/conflict-core/src/index';
import { deriveSyncState } from '../../packages/sync-client/src/index';
import { getFileRoomName, getManifestRoomName } from '../../packages/shared-types/src/index';

describe('shared-types & room naming', () => {
  it('builds deterministic room names from tenantId, projectId, and fileId', () => {
    expect(getManifestRoomName('t1', 'p1')).toBe('tenant/t1/projects/p1/manifest');
    expect(getFileRoomName('t1', 'p1', 'f1')).toBe('tenant/t1/projects/p1/files/f1');
  });
});

describe('project-manifest', () => {
  it('rejects path traversal and normalizes slashes', () => {
    expect(normalizeProjectPath('/src\\utils//format.ts')).toBe('src/utils/format.ts');
    expect(() => normalizeProjectPath('../secrets.txt')).toThrow();
  });

  it('preserves stable fileId across rename and tombstone/restore', () => {
    const manifest = new WorkspaceManifest('proj-1');
    manifest.createFile({ fileId: 'file-1', path: 'src/index.ts', actorId: 'u1' });
    manifest.renameFile('file-1', 'src/main.ts', 'u1');

    expect(manifest.listActiveFiles().map((f) => [f.fileId, f.path])).toEqual([
      ['file-1', 'src/main.ts'],
    ]);

    manifest.deleteFile('file-1', 'u1');
    expect(manifest.listActiveFiles()).toHaveLength(0);

    manifest.restoreFile('file-1', 'u1');
    expect(manifest.listActiveFiles()).toHaveLength(1);
  });
});

describe('conflict-core', () => {
  it('classifies overlapping edits and preserves candidate snapshots after resolution', () => {
    const base = 'function calc() {\n  return 1;\n}';
    const local = 'function calc() {\n  return 2;\n}';
    const remote = 'function calc() {\n  return 3;\n}';

    const classification = classifyFileEditConflict(base, local, remote);
    expect(classification.conflictKind).toBe('text_overlap');
    expect(classification.overlap).toBe(true);

    const journal = new ConflictJournal();
    const record = journal.recordConflict({
      projectId: 'proj-1',
      fileId: 'file-1',
      conflictKind: classification.conflictKind,
      bundle: {
        baseContent: base,
        localContent: local,
        remoteContent: remote,
        mergedContent: local,
      },
    });

    const resolved = journal.resolveConflict(record.conflictId, 'manual_merge', 'u1');
    expect(resolved.status).toBe('resolved');
    expect(journal.getSnapshot(record.baseContentRef)).toBe(base);
    expect(journal.getSnapshot(record.localContentRef)).toBe(local);
    expect(journal.getSnapshot(record.remoteContentRef)).toBe(remote);
  });
});

describe('sync-client state derivation', () => {
  it('never reports fully_synced while offline or with pending updates', () => {
    expect(
      deriveSyncState({
        isOnline: false,
        hasLocalError: false,
        hasUnresolvedConflicts: false,
        localPersisted: true,
        pendingUpdates: 2,
        isSyncing: false,
      }),
    ).toBe('offline_pending');

    expect(
      deriveSyncState({
        isOnline: true,
        hasLocalError: true,
        hasUnresolvedConflicts: false,
        localPersisted: false,
        pendingUpdates: 0,
        isSyncing: false,
      }),
    ).toBe('storage_warning');
  });
});
