import crypto from 'node:crypto';
import { Pool, PoolClient } from 'pg';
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

export class PostgresBackendStore implements BackendStore {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 20 });
  }

  private async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async createUser(params: { email: string; displayName: string; passwordHash: string }): Promise<StoredUser> {
    const email = params.email.toLowerCase().trim();
    const res = await this.pool.query<{
      user_id: string;
      email_ref: string;
      display_name: string;
      password_hash: string;
      token_version: number;
      status: string;
    }>(
      `INSERT INTO users (email_ref, display_name, password_hash)
       VALUES ($1, $2, $3)
       RETURNING user_id, email_ref, display_name, password_hash, token_version, status`,
      [email, params.displayName.trim(), params.passwordHash],
    );
    const row = res.rows[0];
    return {
      userId: row.user_id,
      email: row.email_ref,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      tokenVersion: row.token_version,
      status: row.status,
    };
  }

  async findUserByEmail(email: string): Promise<StoredUser | null> {
    const res = await this.pool.query<{
      user_id: string;
      email_ref: string;
      display_name: string;
      password_hash: string;
      token_version: number;
      status: string;
    }>(
      `SELECT user_id, email_ref, display_name, password_hash, token_version, status
       FROM users WHERE email_ref = $1`,
      [email.toLowerCase().trim()],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      userId: row.user_id,
      email: row.email_ref,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      tokenVersion: row.token_version,
      status: row.status,
    };
  }

  async findUserById(userId: UserId): Promise<StoredUser | null> {
    const res = await this.pool.query<{
      user_id: string;
      email_ref: string;
      display_name: string;
      password_hash: string;
      token_version: number;
      status: string;
    }>(
      `SELECT user_id, email_ref, display_name, password_hash, token_version, status
       FROM users WHERE user_id = $1`,
      [userId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      userId: row.user_id,
      email: row.email_ref,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      tokenVersion: row.token_version,
      status: row.status,
    };
  }

  async incrementTokenVersion(userId: UserId): Promise<number> {
    const res = await this.pool.query<{ token_version: number }>(
      `UPDATE users SET token_version = token_version + 1 WHERE user_id = $1 RETURNING token_version`,
      [userId],
    );
    return res.rows[0]?.token_version ?? 0;
  }

  async saveRefreshToken(params: { userId: UserId; tokenHash: string; expiresAt: string }): Promise<void> {
    await this.pool.query(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
      [params.userId, params.tokenHash, params.expiresAt],
    );
  }

  async findRefreshToken(tokenHash: string): Promise<StoredRefreshToken | null> {
    const res = await this.pool.query<{
      token_id: string;
      user_id: string;
      token_hash: string;
      revoked: boolean;
      expires_at: Date;
    }>(
      `SELECT token_id, user_id, token_hash, revoked, expires_at FROM refresh_tokens WHERE token_hash = $1`,
      [tokenHash],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      tokenId: row.token_id,
      userId: row.user_id,
      tokenHash: row.token_hash,
      revoked: row.revoked,
      expiresAt: row.expires_at.toISOString(),
    };
  }

  async revokeRefreshToken(tokenHash: string): Promise<void> {
    await this.pool.query(`UPDATE refresh_tokens SET revoked = TRUE WHERE token_hash = $1`, [tokenHash]);
  }

  async createWorkspace(params: { ownerId: UserId; name: string }): Promise<WorkspaceRecord> {
    return this.withTransaction(async (client) => {
      const res = await client.query<{ workspace_id: string; owner_id: string; name: string; created_at: Date }>(
        `INSERT INTO workspaces (owner_id, name) VALUES ($1, $2) RETURNING workspace_id, owner_id, name, created_at`,
        [params.ownerId, params.name.trim()],
      );
      const ws = res.rows[0];
      await client.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')`,
        [ws.workspace_id, params.ownerId],
      );
      return {
        workspaceId: ws.workspace_id,
        ownerId: ws.owner_id,
        name: ws.name,
        createdAt: ws.created_at.toISOString(),
      };
    });
  }

  async listWorkspacesForUser(userId: UserId): Promise<WorkspaceRecord[]> {
    const res = await this.pool.query<{ workspace_id: string; owner_id: string; name: string; created_at: Date }>(
      `SELECT w.workspace_id, w.owner_id, w.name, w.created_at
       FROM workspaces w
       JOIN workspace_members wm ON w.workspace_id = wm.workspace_id
       WHERE wm.user_id = $1 AND wm.status = 'active'`,
      [userId],
    );
    return res.rows.map((r) => ({
      workspaceId: r.workspace_id,
      ownerId: r.owner_id,
      name: r.name,
      createdAt: r.created_at.toISOString(),
    }));
  }

  async getWorkspace(workspaceId: UUID): Promise<WorkspaceRecord | null> {
    const res = await this.pool.query<{ workspace_id: string; owner_id: string; name: string; created_at: Date }>(
      `SELECT workspace_id, owner_id, name, created_at FROM workspaces WHERE workspace_id = $1`,
      [workspaceId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return { workspaceId: r.workspace_id, ownerId: r.owner_id, name: r.name, createdAt: r.created_at.toISOString() };
  }

  async getWorkspaceRole(workspaceId: UUID, userId: UserId): Promise<WorkspaceRole | null> {
    const res = await this.pool.query<{ role: WorkspaceRole }>(
      `SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'`,
      [workspaceId, userId],
    );
    return res.rows[0]?.role ?? null;
  }

  async upsertWorkspaceMember(params: {
    workspaceId: UUID;
    userId: UserId;
    role: WorkspaceRole;
  }): Promise<WorkspaceMemberRecord> {
    await this.pool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
      [params.workspaceId, params.userId, params.role],
    );
    return { workspaceId: params.workspaceId, userId: params.userId, role: params.role, status: 'active' };
  }

  async revokeWorkspaceMember(workspaceId: UUID, userId: UserId): Promise<void> {
    await this.withTransaction(async (client) => {
      await client.query(
        `UPDATE workspace_members SET status = 'revoked' WHERE workspace_id = $1 AND user_id = $2`,
        [workspaceId, userId],
      );
      await client.query(
        `DELETE FROM project_members pm USING projects p
         WHERE pm.project_id = p.project_id AND p.workspace_id = $1 AND pm.user_id = $2`,
        [workspaceId, userId],
      );
      await client.query(`UPDATE users SET token_version = token_version + 1 WHERE user_id = $1`, [userId]);
    });
  }

  async createProject(params: { workspaceId: UUID; name: string; creatorId: UserId }): Promise<ProjectSummary> {
    return this.withTransaction(async (client) => {
      const res = await client.query<{
        project_id: string;
        workspace_id: string;
        schema_version: number;
        name: string;
        updated_at: Date;
      }>(
        `INSERT INTO projects (workspace_id, schema_version, name)
         VALUES ($1, $2, $3)
         RETURNING project_id, workspace_id, schema_version, name, updated_at`,
        [params.workspaceId, WORKSPACE_SCHEMA_VERSION, params.name.trim()],
      );
      const p = res.rows[0];
      await client.query(
        `INSERT INTO project_members (project_id, user_id, permission) VALUES ($1, $2, 'owner')`,
        [p.project_id, params.creatorId],
      );
      return {
        projectId: p.project_id,
        workspaceId: p.workspace_id,
        schemaVersion: p.schema_version,
        name: p.name,
        pinnedOffline: false,
        updatedAt: p.updated_at.toISOString(),
      };
    });
  }

  async listProjectsForUser(userId: UserId): Promise<ProjectSummary[]> {
    const res = await this.pool.query<{
      project_id: string;
      workspace_id: string;
      schema_version: number;
      name: string;
      updated_at: Date;
    }>(
      `SELECT DISTINCT p.project_id, p.workspace_id, p.schema_version, p.name, p.updated_at
       FROM projects p
       LEFT JOIN project_members pm ON p.project_id = pm.project_id AND pm.user_id = $1
       LEFT JOIN workspace_members wm ON p.workspace_id = wm.workspace_id AND wm.user_id = $1 AND wm.status = 'active'
       WHERE pm.user_id IS NOT NULL OR wm.user_id IS NOT NULL`,
      [userId],
    );
    return res.rows.map((p) => ({
      projectId: p.project_id,
      workspaceId: p.workspace_id,
      schemaVersion: p.schema_version,
      name: p.name,
      pinnedOffline: false,
      updatedAt: p.updated_at.toISOString(),
    }));
  }

  async getProject(projectId: ProjectId): Promise<ProjectSummary | null> {
    const res = await this.pool.query<{
      project_id: string;
      workspace_id: string;
      schema_version: number;
      name: string;
      updated_at: Date;
    }>(
      `SELECT project_id, workspace_id, schema_version, name, updated_at FROM projects WHERE project_id = $1`,
      [projectId],
    );
    const p = res.rows[0];
    if (!p) return null;
    return {
      projectId: p.project_id,
      workspaceId: p.workspace_id,
      schemaVersion: p.schema_version,
      name: p.name,
      pinnedOffline: false,
      updatedAt: p.updated_at.toISOString(),
    };
  }

  async getProjectRole(projectId: ProjectId, userId: UserId): Promise<WorkspaceRole | null> {
    const res = await this.pool.query<{ role: WorkspaceRole }>(
      `SELECT COALESCE(pm.permission, wm.role) AS role
       FROM projects p
       LEFT JOIN project_members pm ON p.project_id = pm.project_id AND pm.user_id = $2
       LEFT JOIN workspace_members wm ON p.workspace_id = wm.workspace_id AND wm.user_id = $2 AND wm.status = 'active'
       WHERE p.project_id = $1 AND COALESCE(pm.permission, wm.role) IS NOT NULL`,
      [projectId, userId],
    );
    return res.rows[0]?.role ?? null;
  }

  async upsertProjectMember(params: { projectId: ProjectId; userId: UserId; permission: WorkspaceRole }): Promise<void> {
    await this.pool.query(
      `INSERT INTO project_members (project_id, user_id, permission)
       VALUES ($1, $2, $3)
       ON CONFLICT (project_id, user_id) DO UPDATE SET permission = EXCLUDED.permission`,
      [params.projectId, params.userId, params.permission],
    );
  }

  async revokeProjectMember(projectId: ProjectId, userId: UserId): Promise<void> {
    await this.withTransaction(async (client) => {
      await client.query(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, [projectId, userId]);
      await client.query(`UPDATE users SET token_version = token_version + 1 WHERE user_id = $1`, [userId]);
    });
  }

  async listFiles(projectId: ProjectId): Promise<FileRecord[]> {
    const res = await this.pool.query<{
      file_id: string;
      path: string;
      language_id: string;
      status: 'active' | 'tombstoned' | 'collision';
      created_at: Date;
      created_by: string | null;
      updated_at: Date;
      updated_by: string | null;
      tombstoned_at: Date | null;
      tombstoned_by: string | null;
    }>(
      `SELECT file_id, path, language_id, status, created_at, created_by, updated_at, updated_by, tombstoned_at, tombstoned_by
       FROM files WHERE project_id = $1`,
      [projectId],
    );
    return res.rows.map((r) => ({
      fileId: r.file_id,
      path: r.path,
      kind: 'file',
      languageId: r.language_id,
      status: r.status,
      createdAt: r.created_at.toISOString(),
      createdBy: r.created_by ?? '',
      updatedAt: r.updated_at.toISOString(),
      updatedBy: r.updated_by ?? '',
      tombstonedAt: r.tombstoned_at?.toISOString(),
      tombstonedBy: r.tombstoned_by ?? undefined,
    }));
  }

  async getFile(projectId: ProjectId, fileId: FileId): Promise<FileRecord | null> {
    const res = await this.pool.query<{
      file_id: string;
      path: string;
      language_id: string;
      status: 'active' | 'tombstoned' | 'collision';
      created_at: Date;
      created_by: string | null;
      updated_at: Date;
      updated_by: string | null;
      tombstoned_at: Date | null;
      tombstoned_by: string | null;
    }>(
      `SELECT file_id, path, language_id, status, created_at, created_by, updated_at, updated_by, tombstoned_at, tombstoned_by
       FROM files WHERE project_id = $1 AND file_id = $2`,
      [projectId, fileId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      fileId: r.file_id,
      path: r.path,
      kind: 'file',
      languageId: r.language_id,
      status: r.status,
      createdAt: r.created_at.toISOString(),
      createdBy: r.created_by ?? '',
      updatedAt: r.updated_at.toISOString(),
      updatedBy: r.updated_by ?? '',
      tombstonedAt: r.tombstoned_at?.toISOString(),
      tombstonedBy: r.tombstoned_by ?? undefined,
    };
  }

  async upsertFileIdempotent(params: {
    projectId: ProjectId;
    operationId: string;
    fileId: FileId;
    path: string;
    languageId: string;
    actorId: UserId;
  }): Promise<FileRecord> {
    return this.withTransaction(async (client) => {
      const existingOp = await client.query<{ response_payload: FileRecord }>(
        `SELECT response_payload FROM operation_records WHERE project_id = $1 AND operation_id = $2`,
        [params.projectId, params.operationId],
      );
      if (existingOp.rows[0]) return existingOp.rows[0].response_payload;

      const docName = `tenant/default/projects/${params.projectId}/files/${params.fileId}`;
      const res = await client.query<{ created_at: Date; updated_at: Date }>(
        `INSERT INTO files (file_id, project_id, path, language_id, status, content_doc_name, created_by, updated_by)
         VALUES ($1, $2, $3, $4, 'active', $5, $6, $6)
         RETURNING created_at, updated_at`,
        [params.fileId, params.projectId, params.path, params.languageId, docName, params.actorId],
      );
      const record: FileRecord = {
        fileId: params.fileId,
        path: params.path,
        kind: 'file',
        languageId: params.languageId,
        status: 'active',
        createdAt: res.rows[0].created_at.toISOString(),
        createdBy: params.actorId,
        updatedAt: res.rows[0].updated_at.toISOString(),
        updatedBy: params.actorId,
      };
      await client.query(
        `INSERT INTO operation_records (operation_id, project_id, actor_id, operation_type, file_id, response_payload)
         VALUES ($1, $2, $3, 'create_file', $4, $5)`,
        [params.operationId, params.projectId, params.actorId, params.fileId, JSON.stringify(record)],
      );
      return record;
    });
  }

  async renameFileIdempotent(params: {
    projectId: ProjectId;
    operationId: string;
    fileId: FileId;
    path: string;
    languageId: string;
    actorId: UserId;
  }): Promise<FileRecord | null> {
    return this.withTransaction(async (client) => {
      const existingOp = await client.query<{ response_payload: FileRecord }>(
        `SELECT response_payload FROM operation_records WHERE project_id = $1 AND operation_id = $2`,
        [params.projectId, params.operationId],
      );
      if (existingOp.rows[0]) return existingOp.rows[0].response_payload;

      const res = await client.query<{ created_at: Date; updated_at: Date; status: 'active' | 'tombstoned' | 'collision' }>(
        `UPDATE files SET path = $1, language_id = $2, updated_by = $3, updated_at = NOW()
         WHERE project_id = $4 AND file_id = $5
         RETURNING created_at, updated_at, status`,
        [params.path, params.languageId, params.actorId, params.projectId, params.fileId],
      );
      if (!res.rows[0]) return null;
      const record: FileRecord = {
        fileId: params.fileId,
        path: params.path,
        kind: 'file',
        languageId: params.languageId,
        status: res.rows[0].status,
        createdAt: res.rows[0].created_at.toISOString(),
        createdBy: params.actorId,
        updatedAt: res.rows[0].updated_at.toISOString(),
        updatedBy: params.actorId,
      };
      await client.query(
        `INSERT INTO operation_records (operation_id, project_id, actor_id, operation_type, file_id, response_payload)
         VALUES ($1, $2, $3, 'rename_file', $4, $5)`,
        [params.operationId, params.projectId, params.actorId, params.fileId, JSON.stringify(record)],
      );
      return record;
    });
  }

  async deleteFileIdempotent(params: {
    projectId: ProjectId;
    operationId: string;
    fileId: FileId;
    actorId: UserId;
  }): Promise<FileRecord | null> {
    return this.withTransaction(async (client) => {
      const existingOp = await client.query<{ response_payload: FileRecord }>(
        `SELECT response_payload FROM operation_records WHERE project_id = $1 AND operation_id = $2`,
        [params.projectId, params.operationId],
      );
      if (existingOp.rows[0]) return existingOp.rows[0].response_payload;

      const res = await client.query<{ path: string; language_id: string; created_at: Date; updated_at: Date }>(
        `UPDATE files SET status = 'tombstoned', tombstoned_at = NOW(), tombstoned_by = $1, updated_by = $1, updated_at = NOW()
         WHERE project_id = $2 AND file_id = $3
         RETURNING path, language_id, created_at, updated_at`,
        [params.actorId, params.projectId, params.fileId],
      );
      if (!res.rows[0]) return null;
      const now = res.rows[0].updated_at.toISOString();
      const record: FileRecord = {
        fileId: params.fileId,
        path: res.rows[0].path,
        kind: 'file',
        languageId: 'plaintext',
        status: 'tombstoned',
        createdAt: res.rows[0].created_at.toISOString(),
        createdBy: params.actorId,
        updatedAt: now,
        updatedBy: params.actorId,
        tombstonedAt: now,
        tombstonedBy: params.actorId,
      };
      await client.query(
        `INSERT INTO operation_records (operation_id, project_id, actor_id, operation_type, file_id, response_payload)
         VALUES ($1, $2, $3, 'delete_file', $4, $5)`,
        [params.operationId, params.projectId, params.actorId, params.fileId, JSON.stringify(record)],
      );
      return record;
    });
  }

  async getDocumentState(docName: string): Promise<StoredDocumentState | null> {
    const res = await this.pool.query<{ doc_name: string; binary_state: Buffer; state_hash: string; updated_at: Date }>(
      `SELECT doc_name, binary_state, state_hash, updated_at FROM yjs_document_state WHERE doc_name = $1`,
      [docName],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      docName: r.doc_name,
      binaryState: new Uint8Array(r.binary_state),
      stateHash: r.state_hash,
      updatedAt: r.updated_at.toISOString(),
    };
  }

  async saveDocumentState(docName: string, binaryState: Uint8Array): Promise<StoredDocumentState> {
    const stateHash = crypto.createHash('sha256').update(binaryState).digest('hex');
    const buf = Buffer.from(binaryState);
    const res = await this.pool.query<{ updated_at: Date }>(
      `INSERT INTO yjs_document_state (doc_name, binary_state, state_hash, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (doc_name) DO UPDATE SET binary_state = EXCLUDED.binary_state, state_hash = EXCLUDED.state_hash, updated_at = NOW()
       RETURNING updated_at`,
      [docName, buf, stateHash],
    );
    return {
      docName,
      binaryState: new Uint8Array(binaryState),
      stateHash,
      updatedAt: res.rows[0].updated_at.toISOString(),
    };
  }

  async createCheckpoint(params: {
    projectId: ProjectId;
    docName: string;
    reason: string;
    actorId: UserId;
  }): Promise<CheckpointRecord> {
    const doc = await this.getDocumentState(params.docName);
    const buf = doc ? Buffer.from(doc.binaryState) : Buffer.alloc(0);
    const res = await this.pool.query<{ snapshot_id: string; created_at: Date }>(
      `INSERT INTO snapshots (project_id, doc_name, content_ref, reason, binary_state, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING snapshot_id, created_at`,
      [params.projectId, params.docName, `pg:${params.docName}`, params.reason, buf, params.actorId],
    );
    return {
      checkpointId: res.rows[0].snapshot_id,
      projectId: params.projectId,
      docName: params.docName,
      reason: params.reason,
      createdBy: params.actorId,
      createdAt: res.rows[0].created_at.toISOString(),
    };
  }

  async listCheckpoints(projectId: ProjectId): Promise<CheckpointRecord[]> {
    const res = await this.pool.query<{
      snapshot_id: string;
      project_id: string;
      doc_name: string;
      reason: string;
      created_by: string;
      created_at: Date;
    }>(
      `SELECT snapshot_id, project_id, doc_name, reason, created_by, created_at
       FROM snapshots WHERE project_id = $1 ORDER BY created_at DESC`,
      [projectId],
    );
    return res.rows.map((r) => ({
      checkpointId: r.snapshot_id,
      projectId: r.project_id,
      docName: r.doc_name,
      reason: r.reason,
      createdBy: r.created_by ?? '',
      createdAt: r.created_at.toISOString(),
    }));
  }

  async restoreCheckpoint(projectId: ProjectId, checkpointId: CheckpointId): Promise<StoredDocumentState | null> {
    const res = await this.pool.query<{ doc_name: string; binary_state: Buffer }>(
      `SELECT doc_name, binary_state FROM snapshots WHERE project_id = $1 AND snapshot_id = $2`,
      [projectId, checkpointId],
    );
    const r = res.rows[0];
    if (!r || !r.binary_state) return null;
    return this.saveDocumentState(r.doc_name, new Uint8Array(r.binary_state));
  }

  async getConflict(conflictId: ConflictId): Promise<ConflictRecord | null> {
    const res = await this.pool.query<{
      conflict_id: string;
      project_id: string;
      file_id: string;
      base_ref: string;
      local_ref: string;
      remote_ref: string;
      merged_ref: string | null;
      conflict_kind: ConflictRecord['conflictKind'];
      detector_version: string;
      status: ConflictRecord['status'];
      resolution_strategy: ConflictRecord['resolutionStrategy'] | null;
      resolved_by: string | null;
      resolved_at: Date | null;
    }>(`SELECT * FROM conflict_records WHERE conflict_id = $1`, [conflictId]);
    const r = res.rows[0];
    if (!r) return null;
    return {
      conflictId: r.conflict_id,
      projectId: r.project_id,
      fileId: r.file_id,
      baseContentRef: r.base_ref,
      localContentRef: r.local_ref,
      remoteContentRef: r.remote_ref,
      mergedContentRef: r.merged_ref ?? undefined,
      conflictKind: r.conflict_kind,
      detectorVersion: r.detector_version,
      status: r.status,
      resolutionStrategy: r.resolution_strategy ?? undefined,
      resolvedBy: r.resolved_by ?? undefined,
      resolvedAt: r.resolved_at?.toISOString(),
    };
  }

  async resolveConflict(params: {
    conflictId: ConflictId;
    strategy: ResolutionStrategy;
    actorId: UserId;
  }): Promise<ConflictRecord | null> {
    const res = await this.pool.query(
      `UPDATE conflict_records
       SET status = 'resolved', resolution_strategy = $1, resolved_by = $2, resolved_at = NOW()
       WHERE conflict_id = $3`,
      [params.strategy, params.actorId, params.conflictId],
    );
    if ((res.rowCount ?? 0) === 0) return null;
    return this.getConflict(params.conflictId);
  }

  async recordAuditEvent(params: {
    actorId: UserId | null;
    resourceId: string;
    action: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit_events (actor_id, resource_id, action, metadata) VALUES ($1, $2, $3, $4)`,
      [params.actorId, params.resourceId, params.action, JSON.stringify(params.metadata ?? {})],
    );
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
