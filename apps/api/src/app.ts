import crypto from 'node:crypto';
import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import JSZip from 'jszip';
import * as Y from 'yjs';
import {
  AuthLoginRequest,
  AuthRefreshRequest,
  AuthRegisterRequest,
  AuthTokensResponse,
  CreateCheckpointRequest,
  CreateFileRequest,
  CreateProjectRequest,
  CreateWorkspaceRequest,
  DeleteFileRequest,
  FileSessionResponse,
  ResolutionStrategy,
  UpdateFileRequest,
  WORKSPACE_SCHEMA_VERSION,
  WorkspaceRole,
  canEdit,
  canManageMembers,
  getFileRoomName,
  getManifestRoomName,
} from '@offlinemesh/contracts';
import {
  AccessTokenClaims,
  generateRefreshToken,
  hashPassword,
  hashToken,
  inferLanguageId,
  normalizeAndValidatePath,
  signAccessToken,
  signRoomToken,
  verifyAccessToken,
  verifyPassword,
} from './security/auth.js';
import { BackendStore } from './store/types.js';

export interface ApiAppOptions {
  store: BackendStore;
  jwtSecret: string;
  wsUrl: string;
  tenantId?: string;
  corsOrigin?: string | string[];
  rateLimitMax?: number;
  logger?: boolean;
}

interface AuthedRequest extends FastifyRequest {
  authUser?: AccessTokenClaims;
}

export async function buildApiApp(options: ApiAppOptions): Promise<FastifyInstance> {
  const {
    store,
    jwtSecret,
    wsUrl,
    tenantId = 'default',
    corsOrigin = ['http://localhost:5173', 'http://127.0.0.1:5173'],
    rateLimitMax = 200,
    logger = false,
  } = options;

  const metrics = {
    authFailures: 0,
    persistenceFailures: 0,
    requestsTotal: 0,
  };

  const app = Fastify({
    logger,
    bodyLimit: 1_048_576, // 1 MB payload limit (TRD §10.1)
  });

  await app.register(cors, {
    origin: corsOrigin,
    credentials: true,
  });

  await app.register(rateLimit, {
    max: rateLimitMax,
    timeWindow: '1 minute',
  });

  app.addHook('onRequest', async () => {
    metrics.requestsTotal += 1;
  });

  const requireAuth = async (request: AuthedRequest, reply: FastifyReply) => {
    const authHeader = request.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      metrics.authFailures += 1;
      return reply.code(401).send({ error: 'Missing bearer token' });
    }
    const token = authHeader.slice('Bearer '.length).trim();
    try {
      const claims = await verifyAccessToken(token, jwtSecret);
      const user = await store.findUserById(claims.userId);
      if (!user || user.status !== 'active' || user.tokenVersion !== claims.tokenVersion) {
        metrics.authFailures += 1;
        return reply.code(401).send({ error: 'Session revoked or invalid' });
      }
      request.authUser = claims;
    } catch {
      metrics.authFailures += 1;
      return reply.code(401).send({ error: 'Invalid or expired token' });
    }
  };

  // --- Health & Observability ---
  app.get('/health', async (_request, reply) => {
    const dbOk = await store.healthCheck();
    if (!dbOk) {
      return reply.code(503).send({
        status: 'degraded',
        service: 'api',
        database: 'down',
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
      });
    }
    return {
      status: 'ok',
      service: 'api',
      database: 'up',
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
    };
  });

  app.get('/metrics', async () => {
    return {
      service: 'api',
      requests_total: metrics.requestsTotal,
      auth_failures_total: metrics.authFailures,
      persistence_failures_total: metrics.persistenceFailures,
    };
  });

  // --- Phase 2: Authentication ---
  app.post('/api/v1/auth/register', async (request, reply) => {
    const body = request.body as Partial<AuthRegisterRequest>;
    if (!body?.email || !body?.password || body.password.length < 8 || !body?.displayName) {
      return reply.code(400).send({ error: 'Valid email, displayName, and password (min 8 chars) required' });
    }
    try {
      const passwordHash = await hashPassword(body.password);
      const user = await store.createUser({
        email: body.email,
        displayName: body.displayName,
        passwordHash,
      });
      const expiresInSeconds = 900;
      const accessToken = await signAccessToken(
        {
          userId: user.userId,
          email: user.email,
          displayName: user.displayName,
          tokenVersion: user.tokenVersion,
        },
        jwtSecret,
        expiresInSeconds,
      );
      const refreshToken = generateRefreshToken();
      await store.saveRefreshToken({
        userId: user.userId,
        tokenHash: hashToken(refreshToken),
        expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      });
      await store.recordAuditEvent({ actorId: user.userId, resourceId: user.userId, action: 'user.register' });

      const response: AuthTokensResponse = {
        user: { userId: user.userId, email: user.email, displayName: user.displayName },
        accessToken,
        refreshToken,
        expiresInSeconds,
      };
      return reply.code(201).send(response);
    } catch (err) {
      if ((err as Error).message === 'EMAIL_EXISTS' || (err as { code?: string }).code === '23505') {
        return reply.code(409).send({ error: 'Email already registered' });
      }
      throw err;
    }
  });

  app.post('/api/v1/auth/login', async (request, reply) => {
    const body = request.body as Partial<AuthLoginRequest>;
    if (!body?.email || !body?.password) {
      return reply.code(400).send({ error: 'Email and password required' });
    }
    const user = await store.findUserByEmail(body.email);
    if (!user || !(await verifyPassword(body.password, user.passwordHash))) {
      metrics.authFailures += 1;
      return reply.code(401).send({ error: 'Invalid credentials' });
    }
    const expiresInSeconds = 900;
    const accessToken = await signAccessToken(
      {
        userId: user.userId,
        email: user.email,
        displayName: user.displayName,
        tokenVersion: user.tokenVersion,
      },
      jwtSecret,
      expiresInSeconds,
    );
    const refreshToken = generateRefreshToken();
    await store.saveRefreshToken({
      userId: user.userId,
      tokenHash: hashToken(refreshToken),
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    const response: AuthTokensResponse = {
      user: { userId: user.userId, email: user.email, displayName: user.displayName },
      accessToken,
      refreshToken,
      expiresInSeconds,
    };
    return response;
  });

  app.post('/api/v1/auth/refresh', async (request, reply) => {
    const body = request.body as Partial<AuthRefreshRequest>;
    if (!body?.refreshToken) {
      return reply.code(400).send({ error: 'refreshToken required' });
    }
    const tokenHash = hashToken(body.refreshToken);
    const stored = await store.findRefreshToken(tokenHash);
    if (!stored || stored.revoked || new Date(stored.expiresAt).getTime() < Date.now()) {
      metrics.authFailures += 1;
      return reply.code(401).send({ error: 'Invalid or expired refresh token' });
    }
    const user = await store.findUserById(stored.userId);
    if (!user || user.status !== 'active') {
      return reply.code(401).send({ error: 'User inactive' });
    }
    await store.revokeRefreshToken(tokenHash);

    const expiresInSeconds = 900;
    const accessToken = await signAccessToken(
      {
        userId: user.userId,
        email: user.email,
        displayName: user.displayName,
        tokenVersion: user.tokenVersion,
      },
      jwtSecret,
      expiresInSeconds,
    );
    const nextRefresh = generateRefreshToken();
    await store.saveRefreshToken({
      userId: user.userId,
      tokenHash: hashToken(nextRefresh),
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });

    const response: AuthTokensResponse = {
      user: { userId: user.userId, email: user.email, displayName: user.displayName },
      accessToken,
      refreshToken: nextRefresh,
      expiresInSeconds,
    };
    return response;
  });

  // --- Phase 3: Workspaces ---
  app.get('/api/v1/workspaces', { preHandler: requireAuth }, async (request: AuthedRequest) => {
    const workspaces = await store.listWorkspacesForUser(request.authUser!.userId);
    return { workspaces };
  });

  app.post('/api/v1/workspaces', { preHandler: requireAuth }, async (request: AuthedRequest, reply) => {
    const body = request.body as Partial<CreateWorkspaceRequest>;
    if (!body?.name?.trim()) {
      return reply.code(400).send({ error: 'Workspace name required' });
    }
    const ws = await store.createWorkspace({ ownerId: request.authUser!.userId, name: body.name });
    return reply.code(201).send(ws);
  });

  app.get('/api/v1/workspaces/:workspaceId', { preHandler: requireAuth }, async (request: AuthedRequest, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };
    const role = await store.getWorkspaceRole(workspaceId, request.authUser!.userId);
    if (!role) return reply.code(403).send({ error: 'Forbidden' });
    const ws = await store.getWorkspace(workspaceId);
    if (!ws) return reply.code(404).send({ error: 'Workspace not found' });
    return { ...ws, role };
  });

  app.post(
    '/api/v1/workspaces/:workspaceId/members',
    { preHandler: requireAuth },
    async (request: AuthedRequest, reply) => {
      const { workspaceId } = request.params as { workspaceId: string };
      const actorRole = await store.getWorkspaceRole(workspaceId, request.authUser!.userId);
      if (!actorRole || !canManageMembers(actorRole)) {
        return reply.code(403).send({ error: 'Only workspace owners can manage members' });
      }
      const body = request.body as { userId?: string; role?: WorkspaceRole };
      if (!body?.userId || !body?.role || !['owner', 'editor', 'viewer'].includes(body.role)) {
        return reply.code(400).send({ error: 'Valid userId and role (owner|editor|viewer) required' });
      }
      const member = await store.upsertWorkspaceMember({
        workspaceId,
        userId: body.userId,
        role: body.role,
      });
      await store.recordAuditEvent({
        actorId: request.authUser!.userId,
        resourceId: `${workspaceId}:${body.userId}`,
        action: 'workspace.member.upsert',
        metadata: { role: body.role },
      });
      return reply.code(201).send(member);
    },
  );

  app.delete(
    '/api/v1/workspaces/:workspaceId/members/:userId',
    { preHandler: requireAuth },
    async (request: AuthedRequest, reply) => {
      const { workspaceId, userId } = request.params as { workspaceId: string; userId: string };
      const actorRole = await store.getWorkspaceRole(workspaceId, request.authUser!.userId);
      if (!actorRole || !canManageMembers(actorRole)) {
        return reply.code(403).send({ error: 'Only workspace owners can revoke members' });
      }
      await store.revokeWorkspaceMember(workspaceId, userId);
      await store.recordAuditEvent({
        actorId: request.authUser!.userId,
        resourceId: `${workspaceId}:${userId}`,
        action: 'workspace.member.revoke',
      });
      return reply.code(204).send();
    },
  );

  // --- Phase 3: Projects ---
  app.get('/api/v1/projects', { preHandler: requireAuth }, async (request: AuthedRequest) => {
    const projects = await store.listProjectsForUser(request.authUser!.userId);
    return { projects };
  });

  app.post('/api/v1/projects', { preHandler: requireAuth }, async (request: AuthedRequest, reply) => {
    const body = request.body as Partial<CreateProjectRequest>;
    if (!body?.workspaceId || !body?.name?.trim()) {
      return reply.code(400).send({ error: 'workspaceId and name required' });
    }
    const role = await store.getWorkspaceRole(body.workspaceId, request.authUser!.userId);
    if (!role || !canEdit(role)) {
      return reply.code(403).send({ error: 'Insufficient workspace permissions' });
    }
    const project = await store.createProject({
      workspaceId: body.workspaceId,
      name: body.name,
      creatorId: request.authUser!.userId,
    });
    return reply.code(201).send(project);
  });

  app.get('/api/v1/projects/:projectId', { preHandler: requireAuth }, async (request: AuthedRequest, reply) => {
    const { projectId } = request.params as { projectId: string };
    const role = await store.getProjectRole(projectId, request.authUser!.userId);
    if (!role) return reply.code(403).send({ error: 'Forbidden' });
    const project = await store.getProject(projectId);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    return { ...project, role, manifestDocumentName: getManifestRoomName(tenantId, projectId) };
  });

  // --- Phase 3: Files (Idempotent, stable fileId, normalized path) ---
  app.get('/api/v1/projects/:projectId/files', { preHandler: requireAuth }, async (request: AuthedRequest, reply) => {
    const { projectId } = request.params as { projectId: string };
    const role = await store.getProjectRole(projectId, request.authUser!.userId);
    if (!role) return reply.code(403).send({ error: 'Forbidden' });
    const files = await store.listFiles(projectId);
    return { projectId, files };
  });

  app.post('/api/v1/projects/:projectId/files', { preHandler: requireAuth }, async (request: AuthedRequest, reply) => {
    const { projectId } = request.params as { projectId: string };
    const role = await store.getProjectRole(projectId, request.authUser!.userId);
    if (!role || !canEdit(role)) {
      return reply.code(403).send({ error: 'Write permission required' });
    }
    const body = request.body as Partial<CreateFileRequest>;
    if (!body?.operationId || !body?.path) {
      return reply.code(400).send({ error: 'operationId and path are required' });
    }
    let normalizedPath: string;
    try {
      normalizedPath = normalizeAndValidatePath(body.path);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const file = await store.upsertFileIdempotent({
      projectId,
      operationId: body.operationId,
      fileId: body.fileId ?? crypto.randomUUID(),
      path: normalizedPath,
      languageId: body.languageId ?? inferLanguageId(normalizedPath),
      actorId: request.authUser!.userId,
    });
    return reply.code(201).send(file);
  });

  app.patch(
    '/api/v1/projects/:projectId/files/:fileId',
    { preHandler: requireAuth },
    async (request: AuthedRequest, reply) => {
      const { projectId, fileId } = request.params as { projectId: string; fileId: string };
      const role = await store.getProjectRole(projectId, request.authUser!.userId);
      if (!role || !canEdit(role)) {
        return reply.code(403).send({ error: 'Write permission required' });
      }
      const body = request.body as Partial<UpdateFileRequest>;
      if (!body?.operationId || !body?.path) {
        return reply.code(400).send({ error: 'operationId and path are required' });
      }
      let normalizedPath: string;
      try {
        normalizedPath = normalizeAndValidatePath(body.path);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
      const updated = await store.renameFileIdempotent({
        projectId,
        operationId: body.operationId,
        fileId,
        path: normalizedPath,
        languageId: inferLanguageId(normalizedPath),
        actorId: request.authUser!.userId,
      });
      if (!updated) return reply.code(404).send({ error: 'File not found' });
      return updated;
    },
  );

  app.delete(
    '/api/v1/projects/:projectId/files/:fileId',
    { preHandler: requireAuth },
    async (request: AuthedRequest, reply) => {
      const { projectId, fileId } = request.params as { projectId: string; fileId: string };
      const role = await store.getProjectRole(projectId, request.authUser!.userId);
      if (!role || !canEdit(role)) {
        return reply.code(403).send({ error: 'Write permission required' });
      }
      const body = (request.body ?? {}) as Partial<DeleteFileRequest>;
      const operationId = body.operationId ?? `delete:${fileId}`;
      const tombstoned = await store.deleteFileIdempotent({
        projectId,
        operationId,
        fileId,
        actorId: request.authUser!.userId,
      });
      if (!tombstoned) return reply.code(404).send({ error: 'File not found' });
      return tombstoned;
    },
  );

  // --- Phase 3: File Collaboration Session ---
  app.post(
    '/api/v1/projects/:projectId/files/:fileId/session',
    { preHandler: requireAuth },
    async (request: AuthedRequest, reply) => {
      const { projectId, fileId } = request.params as { projectId: string; fileId: string };
      const role = await store.getProjectRole(projectId, request.authUser!.userId);
      if (!role) return reply.code(403).send({ error: 'Forbidden' });
      const file = await store.getFile(projectId, fileId);
      if (!file) return reply.code(404).send({ error: 'File not found' });

      const documentName = getFileRoomName(tenantId, projectId, fileId);
      const token = await signRoomToken(
        {
          userId: request.authUser!.userId,
          projectId,
          fileId,
          documentName,
          role,
          tokenVersion: request.authUser!.tokenVersion,
        },
        jwtSecret,
      );

      const response: FileSessionResponse = {
        projectId,
        fileId,
        documentName,
        wsUrl,
        token,
      };
      return response;
    },
  );

  // --- Phase 5: Checkpoints & Restore ---
  app.get(
    '/api/v1/projects/:projectId/checkpoints',
    { preHandler: requireAuth },
    async (request: AuthedRequest, reply) => {
      const { projectId } = request.params as { projectId: string };
      const role = await store.getProjectRole(projectId, request.authUser!.userId);
      if (!role) return reply.code(403).send({ error: 'Forbidden' });
      const checkpoints = await store.listCheckpoints(projectId);
      return { projectId, checkpoints };
    },
  );

  app.post(
    '/api/v1/projects/:projectId/checkpoints',
    { preHandler: requireAuth },
    async (request: AuthedRequest, reply) => {
      const { projectId } = request.params as { projectId: string };
      const role = await store.getProjectRole(projectId, request.authUser!.userId);
      if (!role || !canEdit(role)) {
        return reply.code(403).send({ error: 'Write permission required' });
      }
      const body = (request.body ?? {}) as Partial<CreateCheckpointRequest>;
      const docName = body.docName ?? getManifestRoomName(tenantId, projectId);
      const checkpoint = await store.createCheckpoint({
        projectId,
        docName,
        reason: body.reason ?? 'manual-checkpoint',
        actorId: request.authUser!.userId,
      });
      return reply.code(201).send(checkpoint);
    },
  );

  app.post(
    '/api/v1/projects/:projectId/checkpoints/:checkpointId/restore',
    { preHandler: requireAuth },
    async (request: AuthedRequest, reply) => {
      const { projectId, checkpointId } = request.params as {
        projectId: string;
        checkpointId: string;
      };
      const role = await store.getProjectRole(projectId, request.authUser!.userId);
      if (!role || !canEdit(role)) {
        return reply.code(403).send({ error: 'Write permission required' });
      }
      const restored = await store.restoreCheckpoint(projectId, checkpointId);
      if (!restored) return reply.code(404).send({ error: 'Checkpoint not found' });
      await store.recordAuditEvent({
        actorId: request.authUser!.userId,
        resourceId: checkpointId,
        action: 'checkpoint.restore',
      });
      return { status: 'restored', docName: restored.docName, stateHash: restored.stateHash };
    },
  );

  // --- Phase 3: Portable ZIP Export (PRD PR-001) ---
  app.post('/api/v1/projects/:projectId/export', { preHandler: requireAuth }, async (request: AuthedRequest, reply) => {
    const { projectId } = request.params as { projectId: string };
    const role = await store.getProjectRole(projectId, request.authUser!.userId);
    if (!role) return reply.code(403).send({ error: 'Forbidden' });

    const files = await store.listFiles(projectId);
    const zip = new JSZip();
    for (const file of files) {
      if (file.status === 'tombstoned') continue;
      const safePath = normalizeAndValidatePath(file.path);
      const docName = getFileRoomName(tenantId, projectId, file.fileId);
      const state = await store.getDocumentState(docName);
      let text = '';
      if (state && state.binaryState.byteLength > 0) {
        const ydoc = new Y.Doc();
        Y.applyUpdate(ydoc, state.binaryState);
        text = ydoc.getText('content').toString();
        ydoc.destroy();
      }
      zip.file(safePath, text);
    }
    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer' });
    await store.recordAuditEvent({ actorId: request.authUser!.userId, resourceId: projectId, action: 'project.export' });
    return reply
      .header('Content-Type', 'application/zip')
      .header('Content-Disposition', `attachment; filename="project-${projectId}.zip"`)
      .send(zipBuffer);
  });

  // --- Conflicts ---
  app.get('/api/v1/conflicts/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const conflict = await store.getConflict(id);
    if (!conflict) return reply.code(404).send({ error: `Conflict ${id} not found` });
    return conflict;
  });

  app.patch('/api/v1/conflicts/:id', { preHandler: requireAuth }, async (request: AuthedRequest, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { strategy?: ResolutionStrategy };
    if (!body?.strategy) {
      return reply.code(400).send({ error: 'Resolution strategy required' });
    }
    const resolved = await store.resolveConflict({
      conflictId: id,
      strategy: body.strategy,
      actorId: request.authUser!.userId,
    });
    if (!resolved) return reply.code(404).send({ error: 'Conflict not found' });
    return resolved;
  });

  return app;
}
