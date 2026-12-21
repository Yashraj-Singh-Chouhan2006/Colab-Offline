import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ConflictId,
  FileId,
  FileRecord,
  ProjectId,
  ResolutionStrategy,
  SyncState,
  TenantId,
  UserId,
  WORKSPACE_SCHEMA_VERSION,
} from '@offlinemesh/contracts';
import {
  DocumentRegistry,
  WorkspaceManifest,
  deriveSyncState,
} from '@offlinemesh/crdt-engine';
import { ConflictJournal } from '@offlinemesh/conflict-engine';
import {
  ConflictReport,
  OfflineMeshApiClient,
  createApiClient,
  createCollaborativeFileAdapter,
  detectLanguageId,
  isNativeOpenCollaborativeFileAvailable,
  toConflictReport,
} from '../adapters';
import {
  ActivityView,
  BottomPanelTab,
  CachedProjectEntry,
  CursorPosition,
  EditorTab,
  OutputLogEntry,
} from '../types/ide';
import {
  clearAllDirtyTabs,
  closeTab,
  loadCachedFileRecords,
  loadCachedProjects,
  loadWorkspaceUiState,
  openTab,
  saveCachedFileRecords,
  saveCachedProjects,
  saveWorkspaceUiState,
  setTabDirty,
  toggleTabPin,
  validateRelativePath,
} from '../utils';
import { useNetworkStatus } from './useNetworkStatus';

export interface WorkspaceConfig {
  tenantId?: TenantId;
  projectId?: ProjectId;
  projectName?: string;
  userId?: UserId;
  userName?: string;
  apiBaseUrl?: string;
}

const DEFAULT_TENANT_ID: TenantId = 'local-tenant';
const DEFAULT_PROJECT_ID: ProjectId = 'local-project';
const DEFAULT_PROJECT_NAME = 'OfflineMesh Workspace';
const DEFAULT_USER_ID: UserId = 'local-developer';
const DEFAULT_USER_NAME = 'You';

function createLogEntry(
  source: OutputLogEntry['source'],
  level: OutputLogEntry['level'],
  message: string,
): OutputLogEntry {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    source,
    level,
    message,
  };
}

export function useWorkspace(config: WorkspaceConfig = {}) {
  const tenantId = config.tenantId ?? DEFAULT_TENANT_ID;
  const userId = config.userId ?? DEFAULT_USER_ID;
  const userName = config.userName ?? DEFAULT_USER_NAME;

  const initialProjects = useMemo<CachedProjectEntry[]>(() => {
    const cached = loadCachedProjects();
    if (cached.length > 0) return cached;
    return [
      {
        projectId: config.projectId ?? DEFAULT_PROJECT_ID,
        workspaceId: 'local-workspace',
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        name: config.projectName ?? DEFAULT_PROJECT_NAME,
        pinnedOffline: true,
        updatedAt: new Date().toISOString(),
        lastOpenedAt: new Date().toISOString(),
        isAvailableOffline: true,
      },
    ];
  }, [config.projectId, config.projectName]);

  const [projects, setProjects] = useState<CachedProjectEntry[]>(initialProjects);
  const [activeProjectId, setActiveProjectId] = useState<ProjectId>(
    initialProjects[0]?.projectId ?? DEFAULT_PROJECT_ID,
  );

  const apiClient: OfflineMeshApiClient = useMemo(
    () =>
      createApiClient({
        baseUrl:
          config.apiBaseUrl ??
          (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL
            ? String(import.meta.env.VITE_API_URL)
            : 'http://localhost:4000'),
      }),
    [config.apiBaseUrl],
  );

  const registry = useMemo(() => new DocumentRegistry(), []);
  const journal = useMemo(() => new ConflictJournal(), []);
  const openCollaborativeFile = useMemo(
    () => createCollaborativeFileAdapter(registry),
    [registry],
  );

  const manifest = useMemo(() => {
    const m = new WorkspaceManifest(activeProjectId);
    const cachedFiles = loadCachedFileRecords(activeProjectId);
    if (cachedFiles.length > 0) {
      for (const file of cachedFiles) {
        if (!m.files.has(file.fileId)) {
          m.files.set(file.fileId, file);
        }
      }
    }
    return m;
  }, [activeProjectId]);

  const [files, setFiles] = useState<FileRecord[]>(() => manifest.listActiveFiles());
  const [tabs, setTabs] = useState<EditorTab[]>(() => {
    const saved = loadWorkspaceUiState(activeProjectId);
    const activeFiles = manifest.listActiveFiles();
    const validIds = new Set(activeFiles.map((f) => f.fileId));
    const restored = (saved?.openTabIds ?? [])
      .filter((id) => validIds.has(id))
      .map((fileId) => ({
        fileId,
        isDirty: false,
        isPinned: false,
        openedAt: new Date().toISOString(),
      }));
    if (restored.length > 0) return restored;
    return activeFiles[0]
      ? [{ fileId: activeFiles[0].fileId, isDirty: false, isPinned: false, openedAt: new Date().toISOString() }]
      : [];
  });

  const [activeFileId, setActiveFileId] = useState<FileId | null>(() => {
    const saved = loadWorkspaceUiState(activeProjectId);
    const activeFiles = manifest.listActiveFiles();
    if (saved?.activeFileId && activeFiles.some((f) => f.fileId === saved.activeFileId)) {
      return saved.activeFileId;
    }
    return activeFiles[0]?.fileId ?? null;
  });

  const [activeActivity, setActiveActivity] = useState<ActivityView>('explorer');
  const [bottomPanelOpen, setBottomPanelOpen] = useState<boolean>(true);
  const [bottomPanelTab, setBottomPanelTab] = useState<BottomPanelTab>('output');
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [conflictPanelOpen, setConflictPanelOpen] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflictVersion, setConflictVersion] = useState<number>(0);

  const [localPersisted, setLocalPersisted] = useState<boolean>(false);
  const [serverPersisted, setServerPersisted] = useState<boolean>(false);
  const [hasLocalError, setHasLocalError] = useState<boolean>(false);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [lastLocalSaveAt, setLastLocalSaveAt] = useState<string | null>(null);
  const [lastServerSyncAt, setLastServerSyncAt] = useState<string | null>(null);
  const [pendingUpdates, setPendingUpdates] = useState<number>(0);
  const [cursorPosition, setCursorPosition] = useState<CursorPosition>({
    line: 1,
    column: 1,
    selectionLength: 0,
  });

  const [logs, setLogs] = useState<OutputLogEntry[]>(() => [
    createLogEntry(
      'ide',
      'info',
      `OfflineMesh IDE initialized (CRDT bridge: ${
        isNativeOpenCollaborativeFileAvailable()
          ? '@offlinemesh/crdt-engine openCollaborativeFile()'
          : 'DocumentRegistry + IndexedDB adapter boundary'
      }).`,
    ),
  ]);

  const { isOnline, connectionStatus, retryConnection } = useNetworkStatus();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const appendLog = useCallback(
    (source: OutputLogEntry['source'], level: OutputLogEntry['level'], message: string) => {
      setLogs((prev) => [...prev.slice(-199), createLogEntry(source, level, message)]);
    },
    [],
  );

  const clearLogs = useCallback(() => {
    setLogs([]);
  }, []);

  // Persist project catalog & file metadata for offline reload
  useEffect(() => {
    saveCachedProjects(projects);
  }, [projects]);

  useEffect(() => {
    saveCachedFileRecords(activeProjectId, files);
  }, [activeProjectId, files]);

  useEffect(() => {
    saveWorkspaceUiState({
      projectId: activeProjectId,
      openTabIds: tabs.map((t) => t.fileId),
      activeFileId,
      expandedFolders: [],
      sidebarWidth: 260,
      bottomPanelOpen,
      bottomPanelTab,
      activeActivity,
    });
  }, [activeProjectId, tabs, activeFileId, bottomPanelOpen, bottomPanelTab, activeActivity]);

  // Refresh remote projects softly when online without blocking offline workspace
  useEffect(() => {
    if (!isOnline) {
      appendLog('sync', 'warn', 'Device offline. Editing continues from local IndexedDB cache.');
      return;
    }

    let cancelled = false;
    setIsLoading(false);
    void apiClient.health().then((res) => {
      if (cancelled || !mountedRef.current) return;
      if (res.ok) {
        appendLog('api', 'success', `Connected to OfflineMesh API (schema v${res.data.schemaVersion}).`);
        setServerPersisted(false);
      } else if (!res.offline) {
        appendLog('api', 'warn', `API responded with ${res.error.status}: ${res.error.message}`);
      } else {
        appendLog('api', 'info', 'Backend API unreachable; operating in local-first offline mode.');
      }
    });

    return () => {
      cancelled = true;
    };
  }, [isOnline, apiClient, appendLog]);

  const conflictReports: ConflictReport[] = useMemo(() => {
    void conflictVersion;
    const records = journal.listByProject(activeProjectId);
    const pathMap = new Map(files.map((f) => [f.fileId, f.path]));
    return records.map((record) =>
      toConflictReport(record, (ref) => journal.getSnapshot(ref), pathMap.get(record.fileId)),
    );
  }, [journal, activeProjectId, files, conflictVersion]);

  const openConflicts = useMemo(
    () => conflictReports.filter((c) => c.status !== 'resolved' && c.status !== 'dismissed'),
    [conflictReports],
  );

  const syncState: SyncState = useMemo(() => {
    const activeProject = projects.find((p) => p.projectId === activeProjectId);
    if (!isOnline && activeProject && !activeProject.isAvailableOffline) {
      return 'offline_unavailable';
    }
    return deriveSyncState({
      isOnline,
      hasLocalError,
      hasUnresolvedConflicts: openConflicts.length > 0,
      localPersisted,
      pendingUpdates,
      isSyncing,
    });
  }, [
    isOnline,
    hasLocalError,
    openConflicts.length,
    localPersisted,
    pendingUpdates,
    isSyncing,
    projects,
    activeProjectId,
  ]);

  const selectFile = useCallback((fileId: FileId) => {
    setTabs((prev) => openTab(prev, fileId));
    setActiveFileId(fileId);
    setErrorMessage(null);
  }, []);

  const handleCloseTab = useCallback(
    (fileId: FileId) => {
      setTabs((prev) => {
        const result = closeTab(prev, activeFileId, fileId);
        setActiveFileId(result.activeFileId);
        return result.tabs;
      });
    },
    [activeFileId],
  );

  const handleTogglePinTab = useCallback((fileId: FileId) => {
    setTabs((prev) => toggleTabPin(prev, fileId));
  }, []);

  const handleDocumentEdited = useCallback((fileId: FileId) => {
    setTabs((prev) => setTabDirty(prev, fileId, true));
    setPendingUpdates((count) => count + 1);
  }, []);

  const handleLocalPersisted = useCallback(() => {
    setLocalPersisted(true);
    setHasLocalError(false);
    setLastLocalSaveAt(new Date().toISOString());
    setTabs((prev) => clearAllDirtyTabs(prev));
    if (isOnline) {
      setIsSyncing(false);
      setPendingUpdates(0);
      setLastServerSyncAt((prev) => prev ?? null);
    }
  }, [isOnline]);

  const handleLocalError = useCallback(
    (err: unknown) => {
      setHasLocalError(true);
      const msg = err instanceof Error ? err.message : String(err);
      appendLog('crdt', 'error', `Local persistence warning: ${msg}`);
    },
    [appendLog],
  );

  const createFile = useCallback(
    async (rawPath: string): Promise<{ ok: boolean; error?: string; fileId?: FileId }> => {
      const validation = validateRelativePath(rawPath);
      if (!validation.valid) {
        return { ok: false, error: validation.error };
      }

      const duplicate = files.some((f) => f.path === validation.path && f.status !== 'tombstoned');
      if (duplicate) {
        return { ok: false, error: `A file already exists at "${validation.path}".` };
      }

      const fileId = crypto.randomUUID();
      const created = manifest.createFile({
        fileId,
        path: validation.path,
        actorId: userId,
      });

      const nextFiles = manifest.listActiveFiles();
      setFiles(nextFiles);
      setTabs((prev) => openTab(prev, created.fileId));
      setActiveFileId(created.fileId);
      setPendingUpdates((c) => c + 1);
      appendLog('ide', 'info', `Created file "${created.path}" (id: ${created.fileId.slice(0, 8)}).`);

      if (isOnline) {
        const res = await apiClient.createFile(activeProjectId, {
          path: created.path,
          kind: created.kind,
          languageId: detectLanguageId(created.path),
        });
        if (res.ok) {
          setServerPersisted(true);
          setLastServerSyncAt(new Date().toISOString());
          appendLog('api', 'success', `Synced file creation "${created.path}" to API.`);
        } else if (!res.offline) {
          appendLog('api', 'warn', `API createFile failed: ${res.error.message}`);
        }
      }

      return { ok: true, fileId: created.fileId };
    },
    [files, manifest, userId, isOnline, apiClient, activeProjectId, appendLog],
  );

  const renameFile = useCallback(
    async (fileId: FileId, newRawPath: string): Promise<{ ok: boolean; error?: string }> => {
      const validation = validateRelativePath(newRawPath);
      if (!validation.valid) {
        return { ok: false, error: validation.error };
      }

      const duplicate = files.some(
        (f) => f.fileId !== fileId && f.path === validation.path && f.status !== 'tombstoned',
      );
      if (duplicate) {
        return { ok: false, error: `Another file already exists at "${validation.path}".` };
      }

      try {
        const existing = files.find((f) => f.fileId === fileId);
        const updated = manifest.renameFile(fileId, validation.path, userId);
        setFiles(manifest.listActiveFiles());
        setPendingUpdates((c) => c + 1);
        appendLog(
          'ide',
          'info',
          `Renamed "${existing?.path ?? fileId}" → "${updated.path}" (stable fileId preserved).`,
        );

        if (isOnline) {
          const res = await apiClient.renameFile(activeProjectId, fileId, { path: updated.path });
          if (!res.ok && !res.offline) {
            appendLog('api', 'warn', `API renameFile failed: ${res.error.message}`);
          }
        }
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Rename failed.';
        return { ok: false, error: message };
      }
    },
    [files, manifest, userId, isOnline, apiClient, activeProjectId, appendLog],
  );

  const moveFile = useCallback(
    async (fileId: FileId, targetPath: string): Promise<{ ok: boolean; error?: string }> => {
      const result = await renameFile(fileId, targetPath);
      if (result.ok && isOnline) {
        const res = await apiClient.moveFile(activeProjectId, fileId, { targetPath });
        if (!res.ok && !res.offline) {
          appendLog('api', 'warn', `API moveFile failed: ${res.error.message}`);
        }
      }
      return result;
    },
    [renameFile, isOnline, apiClient, activeProjectId, appendLog],
  );

  const deleteFile = useCallback(
    async (fileId: FileId): Promise<{ ok: boolean; error?: string }> => {
      try {
        const target = files.find((f) => f.fileId === fileId);
        manifest.deleteFile(fileId, userId);
        setFiles(manifest.listActiveFiles());
        handleCloseTab(fileId);
        setPendingUpdates((c) => c + 1);
        appendLog(
          'ide',
          'warn',
          `Deleted "${target?.path ?? fileId}" (soft-delete tombstone retained for recovery).`,
        );

        if (isOnline) {
          const res = await apiClient.deleteFile(activeProjectId, fileId);
          if (!res.ok && !res.offline) {
            appendLog('api', 'warn', `API deleteFile failed: ${res.error.message}`);
          }
        }
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Delete failed.';
        return { ok: false, error: message };
      }
    },
    [files, manifest, userId, handleCloseTab, isOnline, apiClient, activeProjectId, appendLog],
  );

  const resolveConflict = useCallback(
    async (conflictId: ConflictId, strategy: ResolutionStrategy) => {
      try {
        journal.resolveConflict(conflictId, strategy, userId);
        setConflictVersion((v) => v + 1);
        appendLog('conflict', 'success', `Resolved conflict ${conflictId.slice(0, 8)} using "${strategy}".`);

        if (isOnline) {
          const res = await apiClient.resolveConflict(conflictId, strategy);
          if (!res.ok && !res.offline) {
            appendLog('api', 'warn', `API resolveConflict failed: ${res.error.message}`);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to resolve conflict.';
        setErrorMessage(message);
        appendLog('conflict', 'error', message);
      }
    },
    [journal, userId, isOnline, apiClient, appendLog],
  );

  const selectProject = useCallback(
    (projectId: ProjectId) => {
      setActiveProjectId(projectId);
      setProjects((prev) =>
        prev.map((p) =>
          p.projectId === projectId ? { ...p, lastOpenedAt: new Date().toISOString() } : p,
        ),
      );
      appendLog('ide', 'info', `Switched project to ${projectId}.`);
    },
    [appendLog],
  );

  const activeFile = useMemo(
    () => files.find((f) => f.fileId === activeFileId) ?? null,
    [files, activeFileId],
  );

  const activeProject = useMemo(
    () => projects.find((p) => p.projectId === activeProjectId) ?? projects[0] ?? null,
    [projects, activeProjectId],
  );

  return {
    tenantId,
    userId,
    userName,
    projects,
    activeProject,
    activeProjectId,
    selectProject,
    files,
    tabs,
    activeFile,
    activeFileId,
    selectFile,
    closeTab: handleCloseTab,
    togglePinTab: handleTogglePinTab,
    createFile,
    renameFile,
    moveFile,
    deleteFile,
    openCollaborativeFile,
    conflictReports,
    openConflicts,
    resolveConflict,
    syncState,
    isOnline,
    connectionStatus,
    retryConnection,
    localPersisted,
    serverPersisted,
    lastLocalSaveAt,
    lastServerSyncAt,
    pendingUpdates,
    cursorPosition,
    setCursorPosition,
    handleDocumentEdited,
    handleLocalPersisted,
    handleLocalError,
    activeActivity,
    setActiveActivity,
    sidebarOpen,
    setSidebarOpen,
    bottomPanelOpen,
    setBottomPanelOpen,
    bottomPanelTab,
    setBottomPanelTab,
    conflictPanelOpen,
    setConflictPanelOpen,
    isLoading,
    errorMessage,
    setErrorMessage,
    logs,
    appendLog,
    clearLogs,
    apiClient,
    usingNativeCrdtApi: isNativeOpenCollaborativeFileAvailable(),
  };
}
