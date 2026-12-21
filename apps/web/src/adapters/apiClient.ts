import {
  CheckpointId,
  ConflictId,
  ConflictRecord,
  FileId,
  FileRecord,
  ProjectId,
  ProjectSummary,
  ResolutionStrategy,
  UUID,
  UserId,
  WorkspaceRole,
} from '@offlinemesh/contracts';

/**
 * Typed REST API client matching Developer 3's Fastify endpoints in `apps/api/src/index.ts`.
 * No fake backend implementation is bundled here; offline or unreachable API calls
 * return a structured `{ ok: false, offline: true }` result so the IDE degrades gracefully.
 */

export interface ApiClientConfig {
  baseUrl: string;
  getAuthToken?: () => string | null | undefined;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ApiErrorInfo {
  status: number;
  message: string;
  code?: string;
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; offline: boolean; error: ApiErrorInfo };

export interface WorkspaceSummary {
  workspaceId: UUID;
  name: string;
  createdAt: string;
}

export interface WorkspaceMember {
  userId: UserId;
  name?: string;
  email?: string;
  role: WorkspaceRole;
}

export interface CheckpointSummary {
  checkpointId: CheckpointId;
  projectId: ProjectId;
  createdAt?: string;
  label?: string;
}

export interface CreateFilePayload {
  path: string;
  kind?: FileRecord['kind'];
  languageId?: string;
}

export interface RenameFilePayload {
  path: string;
}

export interface MoveFilePayload {
  targetPath: string;
}

export interface OfflineMeshApiClient {
  health(): Promise<ApiResult<{ status: string; service: string; schemaVersion: number }>>;
  listWorkspaces(): Promise<ApiResult<{ workspaces: WorkspaceSummary[] }>>;
  createWorkspace(name: string): Promise<ApiResult<WorkspaceSummary>>;
  listMembers(workspaceId: UUID): Promise<ApiResult<{ workspaceId: UUID; members: WorkspaceMember[] }>>;
  listProjects(): Promise<ApiResult<{ projects: ProjectSummary[] }>>;
  createProject(params: { workspaceId?: UUID; name: string }): Promise<ApiResult<ProjectSummary>>;
  getProject(projectId: ProjectId): Promise<ApiResult<ProjectSummary>>;
  listProjectFiles(projectId: ProjectId): Promise<ApiResult<{ projectId: ProjectId; files: FileRecord[] }>>;
  createFile(projectId: ProjectId, payload: CreateFilePayload): Promise<ApiResult<{ fileId: FileId }>>;
  renameFile(projectId: ProjectId, fileId: FileId, payload: RenameFilePayload): Promise<ApiResult<FileRecord>>;
  moveFile(projectId: ProjectId, fileId: FileId, payload: MoveFilePayload): Promise<ApiResult<FileRecord>>;
  deleteFile(projectId: ProjectId, fileId: FileId): Promise<ApiResult<{ fileId: FileId; status: 'tombstoned' }>>;
  getConflict(conflictId: ConflictId): Promise<ApiResult<ConflictRecord>>;
  resolveConflict(
    conflictId: ConflictId,
    strategy: ResolutionStrategy,
  ): Promise<ApiResult<{ conflictId: ConflictId; status: 'resolved' }>>;
  listCheckpoints(projectId: ProjectId): Promise<ApiResult<{ projectId: ProjectId; checkpoints: CheckpointSummary[] }>>;
  createCheckpoint(projectId: ProjectId, label?: string): Promise<ApiResult<CheckpointSummary>>;
  exportProject(projectId: ProjectId): Promise<ApiResult<{ projectId: ProjectId; format: string; status: string }>>;
}

function isLikelyOfflineError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  if (error instanceof TypeError) {
    return true;
  }
  return false;
}

export function createApiClient(config: ApiClientConfig): OfflineMeshApiClient {
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? 8000;
  const fetchImpl = config.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : undefined);

  async function request<T>(path: string, init: RequestInit = {}): Promise<ApiResult<T>> {
    if (!fetchImpl) {
      return {
        ok: false,
        offline: true,
        error: { status: 0, message: 'Fetch API is not available in this environment.', code: 'NO_FETCH' },
      };
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return {
        ok: false,
        offline: true,
        error: { status: 0, message: 'Device is offline.', code: 'OFFLINE' },
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const token = config.getAuthToken?.();
      const headers = new Headers(init.headers);
      if (init.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }

      const response = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        let message = response.statusText || `HTTP ${response.status}`;
        try {
          const payload = (await response.json()) as { error?: string; message?: string };
          if (payload.error || payload.message) {
            message = payload.error ?? payload.message ?? message;
          }
        } catch {
          // Ignore non-JSON error body
        }
        return {
          ok: false,
          offline: false,
          error: { status: response.status, message },
        };
      }

      const data = (await response.json()) as T;
      return { ok: true, data };
    } catch (error) {
      const offline = isLikelyOfflineError(error);
      const message =
        error instanceof Error
          ? error.name === 'AbortError'
            ? `Request timed out after ${timeoutMs}ms`
            : error.message
          : 'Network error';
      return {
        ok: false,
        offline,
        error: { status: 0, message, code: offline ? 'OFFLINE' : 'NETWORK_ERROR' },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    health: () => request('/health'),
    listWorkspaces: () => request('/api/v1/workspaces'),
    createWorkspace: (name) =>
      request('/api/v1/workspaces', { method: 'POST', body: JSON.stringify({ name }) }),
    listMembers: (workspaceId) => request(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/members`),
    listProjects: () => request('/api/v1/projects'),
    createProject: (params) =>
      request('/api/v1/projects', { method: 'POST', body: JSON.stringify(params) }),
    getProject: (projectId) => request(`/api/v1/projects/${encodeURIComponent(projectId)}`),
    listProjectFiles: (projectId) =>
      request(`/api/v1/projects/${encodeURIComponent(projectId)}/files`),
    createFile: (projectId, payload) =>
      request(`/api/v1/projects/${encodeURIComponent(projectId)}/files`, {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    renameFile: (projectId, fileId, payload) =>
      request(`/api/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }),
    moveFile: (projectId, fileId, payload) =>
      request(`/api/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/move`, {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    deleteFile: (projectId, fileId) =>
      request(`/api/v1/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`, {
        method: 'DELETE',
      }),
    getConflict: (conflictId) => request(`/api/v1/conflicts/${encodeURIComponent(conflictId)}`),
    resolveConflict: (conflictId, strategy) =>
      request(`/api/v1/conflicts/${encodeURIComponent(conflictId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ resolutionStrategy: strategy }),
      }),
    listCheckpoints: (projectId) =>
      request(`/api/v1/projects/${encodeURIComponent(projectId)}/checkpoints`),
    createCheckpoint: (projectId, label) =>
      request(`/api/v1/projects/${encodeURIComponent(projectId)}/checkpoints`, {
        method: 'POST',
        body: JSON.stringify({ label }),
      }),
    exportProject: (projectId) =>
      request(`/api/v1/projects/${encodeURIComponent(projectId)}/export`, { method: 'POST' }),
  };
}
