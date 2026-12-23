import { FileId, ProjectId } from '@offlinemesh/contracts';
import { deletePersistedDocument } from '../indexeddb/index.js';

export interface LocalFileMetadata {
  fileId: FileId;
  projectId: ProjectId;
  path: string;
  docName: string;
  lastOpenedAt: string;
  lastPersistedAt?: string;
}

export interface LocalProjectMetadata {
  projectId: ProjectId;
  name?: string;
  pinnedOffline: boolean;
  updatedAt: string;
  files: Record<FileId, LocalFileMetadata>;
}

export interface KeyValueStorageBackend {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const DEFAULT_STORAGE_KEY = 'offlinemesh:local-workspaces:v1';

function createDefaultBackend(): KeyValueStorageBackend | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Tracks locally cached / pinned offline projects and file metadata on the current device.
 *
 * File entries are always keyed by immutable `fileId`, so renames update `path` without
 * creating a new file identity or detaching the underlying CRDT document name.
 */
export class OfflineWorkspaceStore {
  private readonly projects = new Map<ProjectId, LocalProjectMetadata>();
  private readonly backend: KeyValueStorageBackend | null;
  private readonly storageKey: string;

  constructor(options?: { backend?: KeyValueStorageBackend | null; storageKey?: string }) {
    this.backend = options?.backend === undefined ? createDefaultBackend() : options.backend;
    this.storageKey = options?.storageKey ?? DEFAULT_STORAGE_KEY;
    this.hydrate();
  }

  private hydrate(): void {
    if (!this.backend) return;
    try {
      const raw = this.backend.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, LocalProjectMetadata>;
      for (const [projectId, meta] of Object.entries(parsed)) {
        if (meta && typeof meta === 'object') {
          this.projects.set(projectId, {
            projectId,
            name: meta.name,
            pinnedOffline: Boolean(meta.pinnedOffline),
            updatedAt: meta.updatedAt ?? new Date().toISOString(),
            files: meta.files ?? {},
          });
        }
      }
    } catch {
      // Ignore corrupt metadata blob rather than crashing workspace startup.
    }
  }

  private persist(): void {
    if (!this.backend) return;
    try {
      const serialized: Record<string, LocalProjectMetadata> = {};
      for (const [projectId, meta] of this.projects.entries()) {
        serialized[projectId] = meta;
      }
      this.backend.setItem(this.storageKey, JSON.stringify(serialized));
    } catch {
      // Quota or privacy-mode write failure; keep in-memory metadata intact.
    }
  }

  private ensureProject(projectId: ProjectId): LocalProjectMetadata {
    let existing = this.projects.get(projectId);
    if (!existing) {
      existing = {
        projectId,
        pinnedOffline: false,
        updatedAt: new Date().toISOString(),
        files: {},
      };
      this.projects.set(projectId, existing);
    }
    return existing;
  }

  markCached(projectId: ProjectId, name?: string): void {
    const project = this.ensureProject(projectId);
    project.pinnedOffline = true;
    if (name !== undefined) {
      project.name = name;
    }
    project.updatedAt = new Date().toISOString();
    this.persist();
  }

  isCached(projectId: ProjectId): boolean {
    return this.projects.get(projectId)?.pinnedOffline ?? false;
  }

  listCached(): ProjectId[] {
    return Array.from(this.projects.values())
      .filter((p) => p.pinnedOffline)
      .map((p) => p.projectId);
  }

  getProject(projectId: ProjectId): LocalProjectMetadata | undefined {
    return this.projects.get(projectId);
  }

  upsertFileMetadata(params: {
    projectId: ProjectId;
    fileId: FileId;
    path: string;
    docName?: string;
    lastPersistedAt?: string;
  }): LocalFileMetadata {
    const project = this.ensureProject(params.projectId);
    const now = new Date().toISOString();
    const existing = project.files[params.fileId];
    const record: LocalFileMetadata = {
      fileId: params.fileId,
      projectId: params.projectId,
      path: params.path,
      docName: params.docName ?? existing?.docName ?? `offlinemesh:project:${params.projectId}:file:${params.fileId}`,
      lastOpenedAt: now,
      lastPersistedAt: params.lastPersistedAt ?? existing?.lastPersistedAt,
    };
    project.files[params.fileId] = record;
    project.updatedAt = now;
    this.persist();
    return record;
  }

  /**
   * Renames a file's display path while preserving its immutable `fileId` and `docName`.
   */
  renameFileMetadata(projectId: ProjectId, fileId: FileId, newPath: string): LocalFileMetadata {
    const project = this.ensureProject(projectId);
    const existing = project.files[fileId];
    if (!existing) {
      throw new Error(`No local metadata found for fileId "${fileId}" in project "${projectId}"`);
    }
    const updated: LocalFileMetadata = {
      ...existing,
      path: newPath,
      lastOpenedAt: new Date().toISOString(),
    };
    project.files[fileId] = updated;
    project.updatedAt = updated.lastOpenedAt;
    this.persist();
    return updated;
  }

  getFileMetadata(projectId: ProjectId, fileId: FileId): LocalFileMetadata | undefined {
    return this.projects.get(projectId)?.files[fileId];
  }

  listProjectFiles(projectId: ProjectId): LocalFileMetadata[] {
    const project = this.projects.get(projectId);
    if (!project) return [];
    return Object.values(project.files);
  }

  removeProject(projectId: ProjectId): void {
    this.projects.delete(projectId);
    this.persist();
  }

  /**
   * Alias for `removeProject` for callers that want to be explicit that only
   * local metadata (not CRDT documents) is being cleaned up.
   */
  removeProjectMetadata(projectId: ProjectId): boolean {
    if (!this.projects.has(projectId)) return false;
    this.removeProject(projectId);
    return true;
  }

  /**
   * Lists projects cached locally that are not pinned for offline use and are
   * therefore eligible for explicit eviction.
   */
  listUnpinnedProjects(): ProjectId[] {
    return Array.from(this.projects.values())
      .filter((project) => !project.pinnedOffline)
      .map((project) => project.projectId);
  }

  /**
   * Explicitly evicts local metadata for an unpinned project.
   *
   * Safety guarantees:
   * - Never evicts projects marked `pinnedOffline` (returns `false`).
   * - Only runs when called explicitly by the caller; no background eviction.
   * - Removes workspace metadata only. IndexedDB document contents remain until
   *   the caller explicitly deletes them (e.g. via `deletePersistedDocument`),
   *   so unsynced edits are never silently discarded.
   */
  evictUnpinnedProject(projectId: ProjectId): boolean {
    const project = this.projects.get(projectId);
    if (!project) return false;
    if (project.pinnedOffline) return false;
    this.projects.delete(projectId);
    this.persist();
    return true;
  }

  /**
   * Removes metadata for a single file within a project without touching the
   * underlying CRDT document. Returns true when an entry was removed.
   */
  removeFileMetadata(projectId: ProjectId, fileId: FileId): boolean {
    const project = this.projects.get(projectId);
    if (!project) return false;
    if (!Object.prototype.hasOwnProperty.call(project.files, fileId)) return false;
    delete project.files[fileId];
    project.updatedAt = new Date().toISOString();
    this.persist();
    return true;
  }
}

/**
 * Explicitly deletes IndexedDB persistence for every file in an unpinned project
 * and then removes its workspace metadata.
 *
 * Never touches pinned projects (`isCached(projectId) === true`).
 */
export async function evictUnpinnedProjectStorage(
  store: OfflineWorkspaceStore,
  projectId: ProjectId,
  deleteDoc: (docName: string) => Promise<void> = deletePersistedDocument,
): Promise<{ evicted: boolean; deletedDocs: number }> {
  const project = store.getProject(projectId);
  if (!project || project.pinnedOffline) {
    return { evicted: false, deletedDocs: 0 };
  }

  const files = store.listProjectFiles(projectId);
  let deletedDocs = 0;
  for (const file of files) {
    await deleteDoc(file.docName);
    deletedDocs += 1;
  }
  await deleteDoc(`offlinemesh:project:${projectId}:manifest`);
  const evicted = store.evictUnpinnedProject(projectId);
  return { evicted, deletedDocs };
}
