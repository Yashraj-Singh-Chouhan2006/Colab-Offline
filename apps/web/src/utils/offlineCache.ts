import { FileRecord, ProjectId } from '@offlinemesh/contracts';
import { CachedProjectEntry, WorkspaceUiState } from '../types/ide';

const PROJECTS_KEY = 'offlinemesh:cached-projects:v1';
const UI_STATE_PREFIX = 'offlinemesh:ui-state:v1:';
const FILES_META_PREFIX = 'offlinemesh:files-meta:v1:';

function getStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Lightweight UI & project-catalog metadata cache for offline reload UX.
 * Note: CRDT document binary state is NOT stored here — it is persisted in
 * IndexedDB via Developer 2's `@offlinemesh/offline-storage`.
 */
export function loadCachedProjects(): CachedProjectEntry[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(PROJECTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as CachedProjectEntry[]) : [];
  } catch {
    return [];
  }
}

export function saveCachedProjects(projects: CachedProjectEntry[]): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(PROJECTS_KEY, JSON.stringify(projects));
  } catch {
    // Ignore quota errors on non-critical UI metadata cache
  }
}

export function loadWorkspaceUiState(projectId: ProjectId): WorkspaceUiState | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(`${UI_STATE_PREFIX}${projectId}`);
    if (!raw) return null;
    return JSON.parse(raw) as WorkspaceUiState;
  } catch {
    return null;
  }
}

export function saveWorkspaceUiState(state: WorkspaceUiState): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(`${UI_STATE_PREFIX}${state.projectId}`, JSON.stringify(state));
  } catch {
    // Ignore quota errors on non-critical UI state
  }
}

export function loadCachedFileRecords(projectId: ProjectId): FileRecord[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(`${FILES_META_PREFIX}${projectId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as FileRecord[]) : [];
  } catch {
    return [];
  }
}

export function saveCachedFileRecords(projectId: ProjectId, files: FileRecord[]): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(`${FILES_META_PREFIX}${projectId}`, JSON.stringify(files));
  } catch {
    // Ignore quota errors
  }
}
