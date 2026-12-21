import {
  AuthenticatedUser,
  CheckpointId,
  CheckpointRecord,
  ConflictId,
  ConflictRecord,
  FileId,
  FileRecord,
  ProjectId,
  ProjectSummary,
  ResolutionStrategy,
  UUID,
  UserId,
  WorkspaceMemberRecord,
  WorkspaceRecord,
  WorkspaceRole,
} from '@offlinemesh/contracts';

export interface StoredUser extends AuthenticatedUser {
  passwordHash: string;
  tokenVersion: number;
  status: string;
}

export interface StoredRefreshToken {
  tokenId: UUID;
  userId: UserId;
  tokenHash: string;
  revoked: boolean;
  expiresAt: string;
}

export interface StoredDocumentState {
  docName: string;
  binaryState: Uint8Array;
  stateHash: string;
  updatedAt: string;
}

export interface BackendStore {
  // Users & Auth
  createUser(params: { email: string; displayName: string; passwordHash: string }): Promise<StoredUser>;
  findUserByEmail(email: string): Promise<StoredUser | null>;
  findUserById(userId: UserId): Promise<StoredUser | null>;
  incrementTokenVersion(userId: UserId): Promise<number>;
  saveRefreshToken(params: { userId: UserId; tokenHash: string; expiresAt: string }): Promise<void>;
  findRefreshToken(tokenHash: string): Promise<StoredRefreshToken | null>;
  revokeRefreshToken(tokenHash: string): Promise<void>;

  // Workspaces & Members
  createWorkspace(params: { ownerId: UserId; name: string }): Promise<WorkspaceRecord>;
  listWorkspacesForUser(userId: UserId): Promise<WorkspaceRecord[]>;
  getWorkspace(workspaceId: UUID): Promise<WorkspaceRecord | null>;
  getWorkspaceRole(workspaceId: UUID, userId: UserId): Promise<WorkspaceRole | null>;
  upsertWorkspaceMember(params: {
    workspaceId: UUID;
    userId: UserId;
    role: WorkspaceRole;
  }): Promise<WorkspaceMemberRecord>;
  revokeWorkspaceMember(workspaceId: UUID, userId: UserId): Promise<void>;

  // Projects & Permissions
  createProject(params: {
    workspaceId: UUID;
    name: string;
    creatorId: UserId;
  }): Promise<ProjectSummary>;
  listProjectsForUser(userId: UserId): Promise<ProjectSummary[]>;
  getProject(projectId: ProjectId): Promise<ProjectSummary | null>;
  getProjectRole(projectId: ProjectId, userId: UserId): Promise<WorkspaceRole | null>;
  upsertProjectMember(params: {
    projectId: ProjectId;
    userId: UserId;
    permission: WorkspaceRole;
  }): Promise<void>;
  revokeProjectMember(projectId: ProjectId, userId: UserId): Promise<void>;

  // Files & Idempotent Operations
  listFiles(projectId: ProjectId): Promise<FileRecord[]>;
  getFile(projectId: ProjectId, fileId: FileId): Promise<FileRecord | null>;
  upsertFileIdempotent(params: {
    projectId: ProjectId;
    operationId: string;
    fileId: FileId;
    path: string;
    languageId: string;
    actorId: UserId;
  }): Promise<FileRecord>;
  renameFileIdempotent(params: {
    projectId: ProjectId;
    operationId: string;
    fileId: FileId;
    path: string;
    languageId: string;
    actorId: UserId;
  }): Promise<FileRecord | null>;
  deleteFileIdempotent(params: {
    projectId: ProjectId;
    operationId: string;
    fileId: FileId;
    actorId: UserId;
  }): Promise<FileRecord | null>;

  // Durable Binary Yjs State & Snapshots
  getDocumentState(docName: string): Promise<StoredDocumentState | null>;
  saveDocumentState(docName: string, binaryState: Uint8Array): Promise<StoredDocumentState>;
  createCheckpoint(params: {
    projectId: ProjectId;
    docName: string;
    reason: string;
    actorId: UserId;
  }): Promise<CheckpointRecord>;
  listCheckpoints(projectId: ProjectId): Promise<CheckpointRecord[]>;
  restoreCheckpoint(projectId: ProjectId, checkpointId: CheckpointId): Promise<StoredDocumentState | null>;

  // Conflicts & Audit
  getConflict(conflictId: ConflictId): Promise<ConflictRecord | null>;
  resolveConflict(params: {
    conflictId: ConflictId;
    strategy: ResolutionStrategy;
    actorId: UserId;
  }): Promise<ConflictRecord | null>;
  recordAuditEvent(params: {
    actorId: UserId | null;
    resourceId: string;
    action: string;
    metadata?: Record<string, unknown>;
  }): Promise<void>;

  healthCheck(): Promise<boolean>;
  close(): Promise<void>;
}
