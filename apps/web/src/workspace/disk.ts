/**
 * Client for the desktop backend's real-disk workspace endpoints.
 *
 * The desktop app exposes these on the in-process loopback server at
 * http://localhost:4000, rooted at %USERPROFILE%\OfflineMesh. The CRDT /
 * IndexedDB workspace stays the live collaboration layer, while every file
 * create, edit, rename and delete is mirrored to real files on disk so the
 * integrated terminal and external tools see the same project.
 */

import { apiFetch, getApiBase } from '../lib/api-client';

export interface DiskFile {
  path: string;
  content: string;
  size: number;
}

export interface DiskWorkspace {
  root: string;
  files: DiskFile[];
  directories: string[];
}

export class BackendHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'BackendHttpError';
    this.status = status;
  }
}

async function postJson<T>(endpoint: string, body: unknown): Promise<T> {
  const response = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? String((payload as { error?: unknown }).error)
        : `Backend returned ${response.status}`;
    throw new BackendHttpError(message, response.status);
  }
  return payload as T;
}

export async function fetchBackendHealth(): Promise<{
  mode?: string;
  workspace?: string;
  instanceId?: string;
  status?: string;
} | null> {
  try {
    const response = await fetch(`${getApiBase()}/health`, { cache: 'no-cache' });
    if (!response.ok) return null;
    return (await response.json()) as {
      mode?: string;
      workspace?: string;
      instanceId?: string;
      status?: string;
    };
  } catch {
    return null;
  }
}

export async function listDiskWorkspace(): Promise<DiskWorkspace | null> {
  try {
    const response = await apiFetch('/api/v1/workspace/files');
    if (!response.ok) return null;
    return (await response.json()) as DiskWorkspace;
  } catch {
    return null;
  }
}

export async function createDiskFile(
  path: string,
  content = '',
  overwrite = false,
): Promise<{ path: string; existed: boolean; content?: string }> {
  return postJson('/api/v1/workspace/file/create', { path, content, overwrite });
}

export async function writeDiskFile(path: string, content: string): Promise<void> {
  await postJson('/api/v1/workspace/file/write', { path, content });
}

export async function createDiskFolder(path: string): Promise<{ path: string; absolutePath?: string }> {
  return postJson('/api/v1/workspace/folder/create', { path });
}

export async function renameDiskPath(
  oldPath: string,
  newPath: string,
): Promise<{ oldPath: string; path: string }> {
  return postJson('/api/v1/workspace/file/rename', { oldPath, newPath });
}

export async function deleteDiskPath(path: string): Promise<{ path: string; deleted: boolean }> {
  return postJson('/api/v1/workspace/file/delete', { path });
}

export async function openDiskFolder(path: string): Promise<DiskWorkspace> {
  return postJson('/api/v1/workspace/open', { path });
}

export async function createDiskProject(params: {
  name: string;
  template?: 'empty' | 'python' | 'node' | 'web';
  parentDir?: string;
}): Promise<DiskWorkspace> {
  return postJson('/api/v1/workspace/project/create', params);
}

export async function pickDiskFolder(): Promise<(DiskWorkspace & { cancelled?: false }) | { cancelled: true } | null> {
  try {
    return await postJson('/api/v1/workspace/pick-folder', {});
  } catch (error) {
    // Older/dev API servers don't implement the native picker endpoint; let
    // the caller fall back to the in-app path dialog in that case.
    if (error instanceof BackendHttpError && (error.status === 404 || error.status === 405)) {
      return null;
    }
    throw error;
  }
}

export interface PickedDiskPath {
  cancelled?: boolean;
  path?: string;
  absolutePath?: string;
  exists?: boolean;
}

/** Opens the native Windows "Save As" file-explorer dialog rooted in the workspace. */
export async function pickDiskNewFile(name = 'untitled.txt'): Promise<PickedDiskPath> {
  return postJson('/api/v1/workspace/pick-new-file', { name });
}

/** Opens the native Windows folder explorer dialog (with New Folder) rooted in the workspace. */
export async function pickDiskNewFolder(): Promise<PickedDiskPath> {
  return postJson('/api/v1/workspace/pick-new-folder', {});
}
