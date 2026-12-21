import { FileId, ProjectId } from '@offlinemesh/contracts';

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
}
