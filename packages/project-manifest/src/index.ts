import * as Y from 'yjs';
import {
  FileId,
  FileRecord,
  FolderId,
  FolderRecord,
  ManifestOperation,
  ProjectId,
  UserId,
  WORKSPACE_SCHEMA_VERSION,
} from '@offlinemesh/shared-types';

/**
 * Normalizes a relative project path and prevents path traversal.
 */
export function normalizeProjectPath(rawPath: string): string {
  const cleaned = rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .trim();

  if (!cleaned || cleaned.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`Invalid project path: "${rawPath}"`);
  }

  return cleaned;
}

export function inferLanguageId(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'ts':
    case 'tsx':
      return 'typescript';
    case 'js':
    case 'jsx':
      return 'javascript';
    case 'json':
      return 'json';
    case 'md':
      return 'markdown';
    case 'css':
      return 'css';
    case 'html':
      return 'html';
    default:
      return 'plaintext';
  }
}

/**
 * Y.Doc-backed WorkspaceManifest (TRD §4.1).
 * Stores files keyed by immutable fileId so renames/moves never detach concurrent edits.
 */
export class WorkspaceManifest {
  public readonly doc: Y.Doc;
  public readonly meta: Y.Map<unknown>;
  public readonly files: Y.Map<FileRecord>;
  public readonly folders: Y.Map<FolderRecord>;
  public readonly operations: Y.Array<ManifestOperation>;

  constructor(projectId: ProjectId, doc?: Y.Doc) {
    this.doc = doc ?? new Y.Doc({ guid: `manifest:${projectId}` });
    this.meta = this.doc.getMap('meta');
    this.files = this.doc.getMap<FileRecord>('files');
    this.folders = this.doc.getMap<FolderRecord>('folders');
    this.operations = this.doc.getArray<ManifestOperation>('operations');

    if (!this.meta.has('projectId')) {
      this.doc.transact(() => {
        this.meta.set('projectId', projectId);
        this.meta.set('schemaVersion', WORKSPACE_SCHEMA_VERSION);
      });
    }
  }

  createFile(params: {
    fileId: FileId;
    path: string;
    actorId: UserId;
    idempotencyKey?: string;
  }): FileRecord {
    const normalized = normalizeProjectPath(params.path);
    const now = new Date().toISOString();
    const record: FileRecord = {
      fileId: params.fileId,
      path: normalized,
      kind: 'file',
      languageId: inferLanguageId(normalized),
      status: 'active',
      createdAt: now,
      createdBy: params.actorId,
      updatedAt: now,
      updatedBy: params.actorId,
    };

    this.doc.transact(() => {
      this.files.set(params.fileId, record);
      this.operations.push([
        {
          opId: crypto.randomUUID(),
          idempotencyKey: params.idempotencyKey ?? `create:${params.fileId}`,
          type: 'create_file',
          fileId: params.fileId,
          actorId: params.actorId,
          timestamp: now,
          payload: { path: normalized },
        },
      ]);
    });

    return record;
  }

  renameFile(fileId: FileId, newPath: string, actorId: UserId): FileRecord {
    const existing = this.files.get(fileId);
    if (!existing) {
      throw new Error(`File not found in manifest: ${fileId}`);
    }
    const normalized = normalizeProjectPath(newPath);
    const now = new Date().toISOString();
    const updated: FileRecord = {
      ...existing,
      path: normalized,
      languageId: inferLanguageId(normalized),
      updatedAt: now,
      updatedBy: actorId,
    };

    this.doc.transact(() => {
      this.files.set(fileId, updated);
      this.operations.push([
        {
          opId: crypto.randomUUID(),
          idempotencyKey: `rename:${fileId}:${now}`,
          type: 'rename_file',
          fileId,
          actorId,
          timestamp: now,
          payload: { from: existing.path, to: normalized },
        },
      ]);
    });

    return updated;
  }

  /**
   * Soft-delete via tombstone (TRD §4.2). Preserves content for delete-vs-edit recovery.
   */
  deleteFile(fileId: FileId, actorId: UserId): FileRecord {
    const existing = this.files.get(fileId);
    if (!existing) {
      throw new Error(`File not found in manifest: ${fileId}`);
    }
    const now = new Date().toISOString();
    const tombstoned: FileRecord = {
      ...existing,
      status: 'tombstoned',
      tombstonedAt: now,
      tombstonedBy: actorId,
      updatedAt: now,
      updatedBy: actorId,
    };

    this.doc.transact(() => {
      this.files.set(fileId, tombstoned);
      this.operations.push([
        {
          opId: crypto.randomUUID(),
          idempotencyKey: `delete:${fileId}:${now}`,
          type: 'delete_file',
          fileId,
          actorId,
          timestamp: now,
          payload: { path: existing.path },
        },
      ]);
    });

    return tombstoned;
  }

  restoreFile(fileId: FileId, actorId: UserId): FileRecord {
    const existing = this.files.get(fileId);
    if (!existing) {
      throw new Error(`File not found in manifest: ${fileId}`);
    }
    const now = new Date().toISOString();
    const restored: FileRecord = {
      ...existing,
      status: 'active',
      updatedAt: now,
      updatedBy: actorId,
    };

    this.doc.transact(() => {
      this.files.set(fileId, restored);
      this.operations.push([
        {
          opId: crypto.randomUUID(),
          idempotencyKey: `restore:${fileId}:${now}`,
          type: 'restore_file',
          fileId,
          actorId,
          timestamp: now,
          payload: { path: existing.path },
        },
      ]);
    });

    return restored;
  }

  listActiveFiles(): FileRecord[] {
    const result: FileRecord[] = [];
    this.files.forEach((record) => {
      if (record.status !== 'tombstoned') {
        result.push(record);
      }
    });
    return result.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Detects path collisions when two different fileIds claim the same active path.
   */
  detectPathCollisions(): Map<string, FileRecord[]> {
    const byPath = new Map<string, FileRecord[]>();
    for (const record of this.listActiveFiles()) {
      const list = byPath.get(record.path) ?? [];
      list.push(record);
      byPath.set(record.path, list);
    }
    const collisions = new Map<string, FileRecord[]>();
    for (const [path, records] of byPath.entries()) {
      if (records.length > 1) {
        collisions.set(path, records);
      }
    }
    return collisions;
  }

  getFolder(folderId: FolderId): FolderRecord | undefined {
    return this.folders.get(folderId);
  }
}
