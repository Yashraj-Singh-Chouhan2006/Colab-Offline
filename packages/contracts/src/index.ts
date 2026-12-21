/**
 * Canonical types, contracts, and constants for OfflineMesh (OM-PRD-001 / OM-TRD-001).
 */

export const WORKSPACE_SCHEMA_VERSION = 1;

export type UUID = string;
export type TenantId = UUID;
export type ProjectId = UUID;
export type FileId = UUID;
export type FolderId = UUID;
export type UserId = UUID;
export type ConflictId = UUID;
export type CheckpointId = UUID;

/**
 * User-facing sync state vocabulary (PRD §7).
 * Distinguishes local IndexedDB persistence from durable server persistence.
 */
export type SyncState =
  | 'local_saved'
  | 'offline_pending'
  | 'syncing'
  | 'server_persisted'
  | 'fully_synced'
  | 'conflict_review'
  | 'storage_warning'
  | 'offline_unavailable';

export type SyncStatus = SyncState;

export type FileRecordStatus = 'active' | 'tombstoned' | 'collision';
export type FileKind = 'file' | 'folder-reference';

export interface FileRecord {
  fileId: FileId;
  path: string;
  kind: FileKind;
  languageId: string;
  status: FileRecordStatus;
  createdAt: string;
  createdBy: UserId;
  updatedAt: string;
  updatedBy: UserId;
  lastKnownRevision?: string;
  tombstonedAt?: string;
  tombstonedBy?: UserId;
  proposedPaths?: string[];
}

export interface FolderRecord {
  folderId: FolderId;
  path: string;
  status: 'active' | 'tombstoned';
  createdAt: string;
  createdBy: UserId;
}

export type ManifestOperationType =
  | 'create_file'
  | 'rename_file'
  | 'move_file'
  | 'delete_file'
  | 'restore_file'
  | 'resolve_collision';

export interface ManifestOperation {
  opId: UUID;
  idempotencyKey: string;
  type: ManifestOperationType;
  fileId: FileId;
  actorId: UserId;
  timestamp: string;
  payload: Record<string, unknown>;
}

export type ConflictClass =
  | 'text_overlap'
  | 'non_overlap_same_file'
  | 'semantic_cross_file'
  | 'manifest_path'
  | 'delete_vs_edit'
  | 'refactor_transaction';

export type ConflictStatus = 'detected' | 'under_review' | 'resolved' | 'dismissed';

export type ResolutionStrategy =
  | 'keep_local'
  | 'keep_remote'
  | 'manual_merge'
  | 'keep_both';

export interface ConflictRecord {
  conflictId: ConflictId;
  projectId: ProjectId;
  fileId: FileId;
  baseCheckpointId?: CheckpointId;
  baseStateVector?: string;
  baseContentRef: string;
  localContentRef: string;
  remoteContentRef: string;
  mergedContentRef?: string;
  affectedRangeStart?: number;
  affectedRangeEnd?: number;
  conflictKind: ConflictClass;
  detectorVersion: string;
  confidence?: number;
  evidence?: string[];
  status: ConflictStatus;
  resolutionStrategy?: ResolutionStrategy;
  resolvedBy?: UserId;
  resolvedAt?: string;
}

export type WorkspaceRole = 'owner' | 'editor' | 'viewer';

export interface ProjectSummary {
  projectId: ProjectId;
  workspaceId: UUID;
  schemaVersion: number;
  name: string;
  pinnedOffline: boolean;
  updatedAt: string;
}

/**
 * Deterministic room naming (TRD §4.3 & §8).
 * Never use mutable file paths as CRDT document identities.
 */
export function getManifestRoomName(tenantId: TenantId, projectId: ProjectId): string {
  return `tenant/${tenantId}/projects/${projectId}/manifest`;
}

export function getFileRoomName(
  tenantId: TenantId,
  projectId: ProjectId,
  fileId: FileId,
): string {
  return `tenant/${tenantId}/projects/${projectId}/files/${fileId}`;
}

export function canEdit(role: WorkspaceRole): boolean {
  return role === 'owner' || role === 'editor';
}

export function canManageMembers(role: WorkspaceRole): boolean {
  return role === 'owner';
}
