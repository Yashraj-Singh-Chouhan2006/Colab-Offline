import * as Y from 'yjs';
import { FileId, ProjectId } from '@offlinemesh/contracts';

/** Canonical Y.Text key inside every per-file Y.Doc. */
export const COLLABORATIVE_TEXT_NAME = 'content';

/**
 * Agreed collaborative document name (Project CRDT spec):
 * `offlinemesh:project:{projectId}:file:{fileId}`
 *
 * Never uses mutable file paths as document identity.
 */
export function getCollaborativeFileDocName(projectId: ProjectId, fileId: FileId): string {
  const cleanProjectId = projectId.trim();
  const cleanFileId = fileId.trim();
  if (!cleanProjectId) {
    throw new Error('projectId is required to construct a collaborative document name');
  }
  if (!cleanFileId) {
    throw new Error('fileId is required to construct a collaborative document name');
  }
  return `offlinemesh:project:${cleanProjectId}:file:${cleanFileId}`;
}

/**
 * Per-file Y.Doc helpers (TRD §4.1 & §4.3).
 * Uses immutable fileId as document identity, never mutable file path.
 */
export function createFileDoc(fileId: FileId, guid?: string): Y.Doc {
  return new Y.Doc({ guid: guid ?? `file:${fileId}` });
}

export function getFileText(doc: Y.Doc): Y.Text {
  return doc.getText(COLLABORATIVE_TEXT_NAME);
}

export function encodeBinaryState(doc: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(doc);
}

export function encodeStateVector(doc: Y.Doc): Uint8Array {
  return Y.encodeStateVector(doc);
}

/**
 * Encodes only the missing CRDT delta relative to a peer's state vector.
 * Avoids transmitting full documents/projects on reconnect.
 */
export function encodeDiffUpdate(doc: Y.Doc, targetStateVector: Uint8Array): Uint8Array {
  return Y.encodeStateAsUpdate(doc, targetStateVector);
}

export function applyBinaryUpdate(doc: Y.Doc, update: Uint8Array, origin?: unknown): void {
  Y.applyUpdate(doc, update, origin);
}

/**
 * Revision snapshot hook payload for Developer 4 (Conflict Engine & Recovery).
 */
export interface RevisionSnapshot {
  documentName: string;
  projectId: ProjectId;
  fileId: FileId;
  stateVector: Uint8Array;
  binaryState: Uint8Array;
  textLength: number;
  createdAt: string;
}

export function captureRevisionSnapshot(params: {
  documentName: string;
  projectId: ProjectId;
  fileId: FileId;
  doc: Y.Doc;
}): RevisionSnapshot {
  const text = getFileText(params.doc);
  return {
    documentName: params.documentName,
    projectId: params.projectId,
    fileId: params.fileId,
    stateVector: encodeStateVector(params.doc),
    binaryState: encodeBinaryState(params.doc),
    textLength: text.length,
    createdAt: new Date().toISOString(),
  };
}
