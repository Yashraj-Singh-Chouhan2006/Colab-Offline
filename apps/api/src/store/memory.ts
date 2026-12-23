import crypto from 'node:crypto';
import {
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
  WORKSPACE_SCHEMA_VERSION,
  WorkspaceMemberRecord,
  WorkspaceRecord,
  WorkspaceRole,
} from '@offlinemesh/contracts';
import {
  BackendStore,
  StoredDocumentState,
  StoredRefreshToken,
  StoredUser,
} from './types.js';

export class InMemoryBackendStore implements BackendStore {
  private readonly usersById = new Map<UserId, StoredUser>();
  private readonly usersByEmail = new Map<string, StoredUser>();
  private readonly refreshTokens = new Map<string, StoredRefreshToken>();
  private readonly workspaces = new Map<UUID, WorkspaceRecord>();
  private readonly workspaceMembers = new Map<string, WorkspaceMemberRecord>();
  private readonly projects = new Map<ProjectId, ProjectSummary>();
  private readonly projectMembers = new Map<string, WorkspaceRole>();
  private readonly files = new Map<string, FileRecord>();
  private readonly operations = new Map<string, FileRecord>();
  private readonly docStates = new Map<string, StoredDocumentState>();
  private readonly checkpoints = new Map<CheckpointId, CheckpointRecord & { binaryState: Uint8Array }>();
  private readonly conflicts = new Map<ConflictId, ConflictRecord>();
  public readonly auditLog: Array<{ actorId: UserId | null; resourceId: string; action: string; timestamp: string }> = [];

  async createUser(params: { email: string; displayName: string; passwordHash: string }): Promise<StoredUser> {
    const normalizedEmail = params.email.toLowerCase().trim();
    if (this.usersByEmail.has(normalizedEmail)) {
      throw new Error('EMAIL_EXISTS');
    }
    const user: StoredUser = {
      userId: crypto.randomUUID(),
      email: normalizedEmail,
      displayName: params.displayName.trim(),
      passwordHash: params.passwordHash,
      tokenVersion: 1,
      status: 'active',
    };
    this.usersById.set(user.userId, user);
    this.usersByEmail.set(normalizedEmail, user);
    return user;
  }

  async findUserByEmail(email: string): Promise<StoredUser | null> {
    return this.usersByEmail.get(email.toLowerCase().trim()) ?? null;
  }

  async findUserById(userId: UserId): Promise<StoredUser | null> {
    return this.usersById.get(userId) ?? null;
  }

  async incrementTokenVersion(userId: UserId): Promise<number> {
    const user = this.usersById.get(userId);
    if (!user) return 0;
    user.tokenVersion += 1;
    return user.tokenVersion;
  }

  async saveRefreshToken(params: { userId: UserId; tokenHash: string; expiresAt: string }): Promise<void> {
    this.refreshTokens.set(params.tokenHash, {
      tokenId: crypto.randomUUID(),
      userId: params.userId,
      tokenHash: params.tokenHash,
      revoked: false,
      expiresAt: params.expiresAt,
    });
  }

  async findRefreshToken(tokenHash: string): Promise<StoredRefreshToken | null> {
    return this.refreshTokens.get(tokenHash) ?? null;
  }

  async revokeRefreshToken(tokenHash: string): Promise<void> {
    const rec = this.refreshTokens.get(tokenHash);
    if (rec) rec.revoked = true;
  }

  async createWorkspace(params: { ownerId: UserId; name: string }): Promise<WorkspaceRecord> {
    const ws: WorkspaceRecord = {
      workspaceId: crypto.randomUUID(),
      ownerId: params.ownerId,
      name: params.name.trim(),
      createdAt: new Date().toISOString(),
    };
    this.workspaces.set(ws.workspaceId, ws);
    this.workspaceMembers.set(`${ws.workspaceId}:${params.ownerId}`, {
      workspaceId: ws.workspaceId,
      userId: params.ownerId,
      role: 'owner',
      status: 'active',
    });
    return ws;
  }

  async listWorkspacesForUser(userId: UserId): Promise<WorkspaceRecord[]> {
    const result: WorkspaceRecord[] = [];
    for (const member of this.workspaceMembers.values()) {
      if (member.userId === userId && member.status === 'active') {
        const ws = this.workspaces.get(member.workspaceId);
        if (ws) result.push(ws);
      }
    }
    return result;
  }

  async getWorkspace(workspaceId: UUID): Promise<WorkspaceRecord | null> {
    return this.workspaces.get(workspaceId) ?? null;
  }

  async getWorkspaceRole(workspaceId: UUID, userId: UserId): Promise<WorkspaceRole | null> {
    const member = this.workspaceMembers.get(`${workspaceId}:${userId}`);
    if (!member || member.status !== 'active') return null;
    return member.role;
  }

  async upsertWorkspaceMember(params: {
    workspaceId: UUID;
    userId: UserId;
    role: WorkspaceRole;
  }): Promise<WorkspaceMemberRecord> {
    const rec: WorkspaceMemberRecord = {
      workspaceId: params.workspaceId,
      userId: params.userId,
      role: params.role,
      status: 'active',
    };
    this.workspaceMembers.set(`${params.workspaceId}:${params.userId}`, rec);
    return rec;
  }

  async revokeWorkspaceMember(workspaceId: UUID, userId: UserId): Promise<void> {
    const key = `${workspaceId}:${userId}`;
    const existing = this.workspaceMembers.get(key);
    if (existing) {
      existing.status = 'revoked';
    }
    for (const project of this.projects.values()) {
      if (project.workspaceId === workspaceId) {
        this.projectMembers.delete(`${project.projectId}:${userId}`);
      }
    }
    await this.incrementTokenVersion(userId);
  }

  async createProject(params: {
    workspaceId: UUID;
    name: string;
    creatorId: UserId;
  }): Promise<ProjectSummary> {
    const project: ProjectSummary = {
      projectId: crypto.randomUUID(),
      workspaceId: params.workspaceId,
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      name: params.name.trim(),
      pinnedOffline: false,
      updatedAt: new Date().toISOString(),
    };
    this.projects.set(project.projectId, project);
    this.projectMembers.set(`${project.projectId}:${params.creatorId}`, 'owner');
    return project;
  }

  async listProjectsForUser(userId: UserId): Promise<ProjectSummary[]> {
    const result: ProjectSummary[] = [];
    for (const project of this.projects.values()) {
      const role = await this.getProjectRole(project.projectId, userId);
      if (role) result.push(project);
    }
    return result;
  }

  async getProject(projectId: ProjectId): Promise<ProjectSummary | null> {
    return this.projects.get(projectId) ?? null;
  }

  async getProjectRole(projectId: ProjectId, userId: UserId): Promise<WorkspaceRole | null> {
    const project = this.projects.get(projectId);
    if (!project) return null;
    const explicit = this.projectMembers.get(`${projectId}:${userId}`);
    if (explicit) return explicit;
    return this.getWorkspaceRole(project.workspaceId, userId);
  }

  async upsertProjectMember(params: {
    projectId: ProjectId;
    userId: UserId;
    permission: WorkspaceRole;
  }): Promise<void> {
    this.projectMembers.set(`${params.projectId}:${params.userId}`, params.permission);
  }

  async revokeProjectMember(projectId: ProjectId, userId: UserId): Promise<void> {
    this.projectMembers.delete(`${projectId}:${userId}`);
    await this.incrementTokenVersion(userId);
  }

  async listFiles(projectId: ProjectId): Promise<FileRecord[]> {
    const result: FileRecord[] = [];
    for (const file of this.files.values()) {
      if (file.fileId && this.files.has(`${projectId}:${file.fileId}`)) {
        result.push(file);
      }
    }
    return result;
  }

  async getFile(projectId: ProjectId, fileId: FileId): Promise<FileRecord | null> {
    return this.files.get(`${projectId}:${fileId}`) ?? null;
  }

  async upsertFileIdempotent(params: {
    projectId: ProjectId;
    operationId: string;
    fileId: FileId;
    path: string;
    languageId: string;
    actorId: UserId;
  }): Promise<FileRecord> {
    const opKey = `${params.projectId}:${params.operationId}`;
    const prev = this.operations.get(opKey);
    if (prev) return prev;

    const now = new Date().toISOString();
    const record: FileRecord = {
      fileId: params.fileId,
      path: params.path,
      kind: 'file',
      languageId: params.languageId,
      status: 'active',
      createdAt: now,
      createdBy: params.actorId,
      updatedAt: now,
      updatedBy: params.actorId,
    };
    this.files.set(`${params.projectId}:${params.fileId}`, record);
    this.operations.set(opKey, record);
    return record;
  }

  async renameFileIdempotent(params: {
    projectId: ProjectId;
    operationId: string;
    fileId: FileId;
    path: string;
    languageId: string;
    actorId: UserId;
  }): Promise<FileRecord | null> {
    const opKey = `${params.projectId}:${params.operationId}`;
    const prev = this.operations.get(opKey);
    if (prev) return prev;

    const existing = this.files.get(`${params.projectId}:${params.fileId}`);
    if (!existing) return null;

    const updated: FileRecord = {
      ...existing,
      path: params.path,
      languageId: params.languageId,
      updatedAt: new Date().toISOString(),
      updatedBy: params.actorId,
    };
    this.files.set(`${params.projectId}:${params.fileId}`, updated);
    this.operations.set(opKey, updated);
    return updated;
  }

  async deleteFileIdempotent(params: {
    projectId: ProjectId;
    operationId: string;
    fileId: FileId;
    actorId: UserId;
  }): Promise<FileRecord | null> {
    const opKey = `${params.projectId}:${params.operationId}`;
    const prev = this.operations.get(opKey);
    if (prev) return prev;

    const existing = this.files.get(`${params.projectId}:${params.fileId}`);
    if (!existing) return null;

    const now = new Date().toISOString();
    const tombstoned: FileRecord = {
      ...existing,
      status: 'tombstoned',
      tombstonedAt: now,
      tombstonedBy: params.actorId,
      updatedAt: now,
      updatedBy: params.actorId,
    };
    this.files.set(`${params.projectId}:${params.fileId}`, tombstoned);
    this.operations.set(opKey, tombstoned);
    return tombstoned;
  }

  async getDocumentState(docName: string): Promise<StoredDocumentState | null> {
    return this.docStates.get(docName) ?? null;
  }

  async saveDocumentState(docName: string, binaryState: Uint8Array): Promise<StoredDocumentState> {
    const stateHash = crypto.createHash('sha256').update(binaryState).digest('hex');
    const state: StoredDocumentState = {
      docName,
      binaryState: new Uint8Array(binaryState),
      stateHash,
      updatedAt: new Date().toISOString(),
    };
    this.docStates.set(docName, state);
    return state;
  }

  async createCheckpoint(params: {
    projectId: ProjectId;
    docName: string;
    reason: string;
    actorId: UserId;
  }): Promise<CheckpointRecord> {
    const doc = this.docStates.get(params.docName);
    const checkpointId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const record: CheckpointRecord & { binaryState: Uint8Array } = {
      checkpointId,
      projectId: params.projectId,
      docName: params.docName,
      reason: params.reason,
      createdBy: params.actorId,
      createdAt,
      binaryState: doc ? new Uint8Array(doc.binaryState) : new Uint8Array(),
    };
    this.checkpoints.set(checkpointId, record);
    return {
      checkpointId,
      projectId: params.projectId,
      docName: params.docName,
      reason: params.reason,
      createdBy: params.actorId,
      createdAt,
    };
  }

  async listCheckpoints(projectId: ProjectId): Promise<CheckpointRecord[]> {
    return Array.from(this.checkpoints.values())
      .filter((c) => c.projectId === projectId)
      .map(({ binaryState: _b, ...rest }) => rest);
  }

  async restoreCheckpoint(
    projectId: ProjectId,
    checkpointId: CheckpointId,
  ): Promise<StoredDocumentState | null> {
    const ckpt = this.checkpoints.get(checkpointId);
    if (!ckpt || ckpt.projectId !== projectId) return null;
    return this.saveDocumentState(ckpt.docName, ckpt.binaryState);
  }

  async getConflict(conflictId: ConflictId): Promise<ConflictRecord | null> {
    return this.conflicts.get(conflictId) ?? null;
  }

  async resolveConflict(params: {
    conflictId: ConflictId;
    strategy: ResolutionStrategy;
    actorId: UserId;
  }): Promise<ConflictRecord | null> {
    const existing = this.conflicts.get(params.conflictId);
    if (!existing) return null;
    const updated: ConflictRecord = {
      ...existing,
      status: 'resolved',
      resolutionStrategy: params.strategy,
      resolvedBy: params.actorId,
      resolvedAt: new Date().toISOString(),
    };
    this.conflicts.set(params.conflictId, updated);
    return updated;
  }

  async recordAuditEvent(params: {
    actorId: UserId | null;
    resourceId: string;
    action: string;
  }): Promise<void> {
    this.auditLog.push({
      actorId: params.actorId,
      resourceId: params.resourceId,
      action: params.action,
      timestamp: new Date().toISOString(),
    });
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    // no-op
  }
}
