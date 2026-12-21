import { describe, expect, it } from 'vitest';
import {
  ConflictJournal,
  RECOVERY_OPTIONS,
  classifyFileEditConflict,
} from '../../packages/conflict-engine/src/index';
import { createFileDoc, getFileText } from '../../packages/crdt-engine/src/index';
import {
  createLocalCheckpoint,
  restoreLocalCheckpoint,
} from '../../packages/offline-storage/src/index';

describe('conflict-engine & offline-storage recovery', () => {
  it('exposes non-destructive recovery options', () => {
    expect(RECOVERY_OPTIONS.map((o) => o.strategy)).toEqual([
      'keep_local',
      'keep_remote',
      'manual_merge',
      'keep_both',
    ]);
    expect(RECOVERY_OPTIONS.every((o) => o.preservesCandidates)).toBe(true);
  });

  it('distinguishes non-overlapping same-file edits from overlapping edits', () => {
    const base = 'line1\nline2\nline3\nline4\nline5';
    const local = 'line1-edited\nline2\nline3\nline4\nline5';
    const remote = 'line1\nline2\nline3\nline4\nline5-edited';

    const result = classifyFileEditConflict(base, local, remote);
    expect(result.conflictKind).toBe('non_overlap_same_file');
    expect(result.overlap).toBe(false);
  });

  it('creates and restores binary local checkpoints via offline-storage', () => {
    const doc = createFileDoc('file-ckpt-1');
    getFileText(doc).insert(0, 'export const v = 42;');

    const checkpoint = createLocalCheckpoint('tenant/t1/projects/p1/files/file-ckpt-1', doc);
    const restoredDoc = createFileDoc('file-ckpt-1');
    restoreLocalCheckpoint(restoredDoc, checkpoint);

    expect(getFileText(restoredDoc).toString()).toBe('export const v = 42;');
  });
});
