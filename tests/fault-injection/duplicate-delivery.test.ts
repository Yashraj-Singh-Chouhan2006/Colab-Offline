import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  createProjectReplica,
  exchangeReplicaState,
  getOrCreateFileDoc,
  normalizeReplicaSnapshot,
} from '../../packages/test-harness/src/index';

describe('Fault injection: duplicate delivery & idempotency (TRD §11.2)', () => {
  it('does not duplicate logical content when the same Yjs update is delivered multiple times', () => {
    const projectId = 'proj-dup-1';
    const a = createProjectReplica('A', projectId);
    const b = createProjectReplica('B', projectId);

    a.manifest.createFile({ fileId: 'f-1', path: 'src/calc.ts', actorId: 'user-a' });
    const docA = getOrCreateFileDoc(a, 'f-1');
    docA.getText('content').insert(0, 'export const sum = (x: number, y: number) => x + y;');

    const update = Y.encodeStateAsUpdate(docA);

    // Deliver same update 3 times to simulate dropped ack + retry
    exchangeReplicaState(a, b);
    const docB = getOrCreateFileDoc(b, 'f-1');
    Y.applyUpdate(docB, update);
    Y.applyUpdate(docB, update);

    expect(normalizeReplicaSnapshot(a)).toEqual(normalizeReplicaSnapshot(b));
    expect(docB.getText('content').toString()).toBe(
      'export const sum = (x: number, y: number) => x + y;',
    );
  });
});
