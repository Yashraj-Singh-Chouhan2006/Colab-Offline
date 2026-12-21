import * as Y from 'yjs';
import { FileId } from '@offlinemesh/contracts';

/**
 * Per-file Y.Doc helpers (TRD §4.1 & §4.3).
 * Uses immutable fileId as document identity, never mutable file path.
 */
export function createFileDoc(fileId: FileId, guid?: string): Y.Doc {
  return new Y.Doc({ guid: guid ?? `file:${fileId}` });
}

export function getFileText(doc: Y.Doc): Y.Text {
  return doc.getText('content');
}

export function encodeBinaryState(doc: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(doc);
}

export function applyBinaryUpdate(doc: Y.Doc, update: Uint8Array, origin?: unknown): void {
  Y.applyUpdate(doc, update, origin);
}
