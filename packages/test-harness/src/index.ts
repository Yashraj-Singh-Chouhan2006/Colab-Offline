import * as Y from 'yjs';
import { WorkspaceManifest, createFileDoc, getFileText } from '@offlinemesh/crdt-engine';
import { FileId, ProjectId } from '@offlinemesh/contracts';

export interface ProjectReplica {
  replicaId: string;
  manifest: WorkspaceManifest;
  files: Map<FileId, Y.Doc>;
}

export function createProjectReplica(replicaId: string, projectId: ProjectId): ProjectReplica {
  return {
    replicaId,
    manifest: new WorkspaceManifest(projectId),
    files: new Map<FileId, Y.Doc>(),
  };
}

export function getOrCreateFileDoc(replica: ProjectReplica, fileId: FileId): Y.Doc {
  let doc = replica.files.get(fileId);
  if (!doc) {
    doc = createFileDoc(fileId);
    replica.files.set(fileId, doc);
  }
  return doc;
}

/**
 * Simulates full Yjs state exchange between two replicas (manifest + all file docs).
 */
export function exchangeReplicaState(source: ProjectReplica, target: ProjectReplica): void {
  const manifestUpdate = Y.encodeStateAsUpdate(source.manifest.doc);
  Y.applyUpdate(target.manifest.doc, manifestUpdate);

  for (const [fileId, sourceDoc] of source.files.entries()) {
    const targetDoc = getOrCreateFileDoc(target, fileId);
    Y.applyUpdate(targetDoc, Y.encodeStateAsUpdate(sourceDoc));
  }
}

/**
 * Produces a deterministic normalized snapshot of a replica for convergence assertions (PRD PR-008).
 */
export function normalizeReplicaSnapshot(replica: ProjectReplica): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const record of replica.manifest.listActiveFiles()) {
    const doc = replica.files.get(record.fileId);
    const content = doc ? getFileText(doc).toString() : '';
    snapshot[`${record.fileId}:${record.path}`] = content;
  }
  return snapshot;
}
