import * as Y from 'yjs';
import { applyBinaryUpdate, encodeBinaryState } from '@offlinemesh/crdt-engine';

export interface LocalCheckpoint {
  checkpointId: string;
  docName: string;
  binaryState: Uint8Array;
  createdAt: string;
}

/**
 * Creates an immutable binary local checkpoint from a Y.Doc (TRD §7.2).
 */
export function createLocalCheckpoint(docName: string, doc: Y.Doc): LocalCheckpoint {
  return {
    checkpointId: crypto.randomUUID(),
    docName,
    binaryState: encodeBinaryState(doc),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Restores a Y.Doc from a binary local checkpoint without discarding CRDT history.
 */
export function restoreLocalCheckpoint(doc: Y.Doc, checkpoint: LocalCheckpoint): void {
  applyBinaryUpdate(doc, checkpoint.binaryState, 'local-checkpoint-restore');
}
