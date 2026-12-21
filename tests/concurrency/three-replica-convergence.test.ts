import { describe, expect, it } from 'vitest';
import {
  createProjectReplica,
  exchangeReplicaState,
  getOrCreateFileDoc,
  normalizeReplicaSnapshot,
} from '../../packages/test-harness/src/index';

describe('Three-replica offline convergence (TRD §11.2 / Execution Plan §7)', () => {
  it('converges when A, B, C edit offline and reconnect in C -> A -> B order', () => {
    const projectId = 'proj-conv-1';
    const a = createProjectReplica('A', projectId);
    const b = createProjectReplica('B', projectId);
    const c = createProjectReplica('C', projectId);

    // Seed shared initial state
    a.manifest.createFile({ fileId: 'f-app', path: 'src/App.tsx', actorId: 'user-a' });
    a.manifest.createFile({ fileId: 'f-api', path: 'src/api.ts', actorId: 'user-a' });
    getOrCreateFileDoc(a, 'f-app').getText('content').insert(0, 'export const app = 1;\n');
    getOrCreateFileDoc(a, 'f-api').getText('content').insert(0, 'export const api = 1;\n');

    exchangeReplicaState(a, b);
    exchangeReplicaState(a, c);

    // Offline independent edits
    getOrCreateFileDoc(a, 'f-app').getText('content').insert(22, '// edited by A\n');
    getOrCreateFileDoc(b, 'f-api').getText('content').insert(22, '// edited by B\n');
    c.manifest.createFile({ fileId: 'f-fmt', path: 'src/utils/format.ts', actorId: 'user-c' });
    getOrCreateFileDoc(c, 'f-fmt').getText('content').insert(0, 'export const fmt = () => "";\n');

    // Reconnect in order C -> A -> B via full pairwise sync
    const order = [c, a, b];
    for (let i = 0; i < order.length; i += 1) {
      for (let j = 0; j < order.length; j += 1) {
        if (i !== j) exchangeReplicaState(order[i], order[j]);
      }
    }

    const snapA = normalizeReplicaSnapshot(a);
    const snapB = normalizeReplicaSnapshot(b);
    const snapC = normalizeReplicaSnapshot(c);

    expect(snapA).toEqual(snapB);
    expect(snapB).toEqual(snapC);
    expect(Object.keys(snapA)).toHaveLength(3);
  });

  it('preserves file identity and edits on rename-vs-edit race', () => {
    const projectId = 'proj-rename-edit';
    const a = createProjectReplica('A', projectId);
    const b = createProjectReplica('B', projectId);

    a.manifest.createFile({ fileId: 'f-1', path: 'src/old.ts', actorId: 'user-a' });
    getOrCreateFileDoc(a, 'f-1').getText('content').insert(0, 'const x = 1;');
    exchangeReplicaState(a, b);

    // A renames while B edits concurrently offline
    a.manifest.renameFile('f-1', 'src/new.ts', 'user-a');
    getOrCreateFileDoc(b, 'f-1').getText('content').insert(12, ' // B edit');

    exchangeReplicaState(a, b);
    exchangeReplicaState(b, a);

    expect(normalizeReplicaSnapshot(a)).toEqual(normalizeReplicaSnapshot(b));
    expect(a.manifest.listActiveFiles()[0]?.path).toBe('src/new.ts');
    expect(getOrCreateFileDoc(a, 'f-1').getText('content').toString()).toContain('// B edit');
  });
});
