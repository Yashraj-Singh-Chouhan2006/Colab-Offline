import {
  FileId,
  FileRecord,
  ProjectId,
  ProjectSummary,
  SyncState,
  UserId,
} from '@offlinemesh/contracts';

export type ActivityView = 'explorer' | 'search' | 'collaboration' | 'conflicts' | 'settings';

export type BottomPanelTab = 'output' | 'terminal' | 'problems' | 'sync-log';

export type ConnectionStatus = 'online' | 'offline' | 'reconnecting';

export interface CollaboratorPresence {
  clientId: number;
  userId: UserId;
  name: string;
  color: string;
  activeFileId: FileId | null;
  cursorLine?: number;
  cursorColumn?: number;
  selectionLength?: number;
  isLocal: boolean;
  status: 'active' | 'idle';
  lastSeenAt: string;
}

export interface EditorTab {
  fileId: FileId;
  isDirty: boolean;
  isPinned: boolean;
  openedAt: string;
}

export interface CursorPosition {
  line: number;
  column: number;
  selectionLength: number;
}

export interface FileTreeNode {
  id: string;
  name: string;
  path: string;
  kind: 'folder' | 'file';
  fileRecord?: FileRecord;
  children: FileTreeNode[];
}

export interface OutputLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'success';
  source: 'ide' | 'crdt' | 'sync' | 'api' | 'conflict';
  message: string;
}

export interface SearchOptions {
  query: string;
  replaceWith: string;
  caseSensitive: boolean;
  useRegex: boolean;
  wholeWord: boolean;
}

export interface SearchMatch {
  from: number;
  to: number;
  line: number;
  text: string;
}

export interface CachedProjectEntry extends ProjectSummary {
  lastOpenedAt: string;
  isAvailableOffline: boolean;
}

export interface WorkspaceUiState {
  projectId: ProjectId;
  openTabIds: FileId[];
  activeFileId: FileId | null;
  expandedFolders: string[];
  sidebarWidth: number;
  bottomPanelOpen: boolean;
  bottomPanelTab: BottomPanelTab;
  activeActivity: ActivityView;
}

export interface SyncMetricsSnapshot {
  syncState: SyncState;
  connectionStatus: ConnectionStatus;
  localPersisted: boolean;
  serverPersisted: boolean;
  pendingUpdates: number;
  lastLocalSaveAt: string | null;
  lastServerSyncAt: string | null;
  hasLocalError: boolean;
  lastErrorMessage: string | null;
}
