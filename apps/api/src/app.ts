import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import JSZip from 'jszip';
import { WebSocket, WebSocketServer } from 'ws';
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
  corsOrigin?: boolean | string | string[];
  rateLimitMax?: number;
  logger?: boolean;
  groqApiKey?: string;
  groqModel?: string;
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

  // --- AI Inline Completion (Groq API, optional online enhancement) ---
  app.post('/api/v1/ai/complete', async (request, reply) => {
    const body = request.body as {
      filePath?: string;
      languageId?: string;
      prefix?: string;
      suffix?: string;
      groqApiKey?: string;
      groqModel?: string;
    };
    const apiKey = body?.groqApiKey?.trim() || options.groqApiKey || process.env.GROQ_API_KEY;
    if (!apiKey) {
      return reply.code(503).send({ error: 'GROQ_API_KEY is not configured' });
    }
    const prefix = typeof body?.prefix === 'string' ? body.prefix.slice(-2000) : '';
    const suffix = typeof body?.suffix === 'string' ? body.suffix.slice(0, 500) : '';
    if (!prefix.trim()) {
      return { suggestion: '' };
    }

    const model =
      body?.groqModel?.trim() || options.groqModel || process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
    const filePath = typeof body?.filePath === 'string' ? body.filePath : 'untitled';
    const languageId = typeof body?.languageId === 'string' ? body.languageId : 'plaintext';

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const callGroq = async (targetModel: string) =>
        fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          signal: controller.signal,
          body: JSON.stringify({
            model: targetModel,
            temperature: 0.1,
            max_tokens: 256,
            reasoning_effort: 'low',
            messages: [
              {
                role: 'system',
                content:
                  'You are an inline code completion engine. Output ONLY the exact code continuation that belongs immediately at the cursor between PREFIX and SUFFIX. Do not repeat PREFIX, do not add markdown fences, and do not explain.',
              },
              {
                role: 'user',
                content: `File: ${filePath} (${languageId})\n<PREFIX>\n${prefix}\n</PREFIX>\n<SUFFIX>\n${suffix}\n</SUFFIX>`,
              },
            ],
          }),
        });

      let res = await callGroq(model);
      if (res.status === 404 && model !== 'openai/gpt-oss-20b') {
        res = await callGroq('openai/gpt-oss-20b');
      }
      if (!res.ok) {
        return reply.code(502).send({ error: `Groq API error (${res.status})` });
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      let suggestion = data.choices?.[0]?.message?.content ?? '';
      suggestion = suggestion.replace(/^```[a-zA-Z]*\n?/, '').replace(/```$/, '');
      return { suggestion };
    } catch {
    return { suggestion: '' };
    } finally {
      clearTimeout(timeout);
    }
  });

  // --- WebRTC Short-Code Signaling Relay (15-min TTL, in-memory) ---
  const collabInvites = new Map<
    string,
    { code: string; offerSdp: string; answerSdp: string | null; expiresAt: number }
  >();

  const pruneExpiredInvites = () => {
    const now = Date.now();
    for (const [k, v] of collabInvites.entries()) {
      if (v.expiresAt <= now) collabInvites.delete(k);
    }
  };

  app.post('/api/v1/collab/invites', async (request, reply) => {
    pruneExpiredInvites();
    const body = request.body as { offerSdp?: string };
    if (!body?.offerSdp || typeof body.offerSdp !== 'string') {
      return reply.code(400).send({ error: 'offerSdp is required' });
    }
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += alphabet[crypto.randomInt(0, alphabet.length)];
    }
    collabInvites.set(code, {
      code,
      offerSdp: body.offerSdp,
      answerSdp: null,
      expiresAt: Date.now() + 15 * 60_000,
    });
    return reply.code(201).send({ code, expiresInSeconds: 900 });
  });

  app.get('/api/v1/collab/invites/:code', async (request, reply) => {
    pruneExpiredInvites();
    const { code } = request.params as { code: string };
    const invite = collabInvites.get(code.trim().toUpperCase());
    if (!invite) {
      return reply.code(404).send({ error: 'Invite code not found or expired' });
    }
    return { code: invite.code, offerSdp: invite.offerSdp };
  });

  app.post('/api/v1/collab/invites/:code/answer', async (request, reply) => {
    pruneExpiredInvites();
    const { code } = request.params as { code: string };
    const invite = collabInvites.get(code.trim().toUpperCase());
    if (!invite) {
      return reply.code(404).send({ error: 'Invite code not found or expired' });
    }
    const body = request.body as { answerSdp?: string };
    if (!body?.answerSdp || typeof body.answerSdp !== 'string') {
      return reply.code(400).send({ error: 'answerSdp is required' });
    }
    invite.answerSdp = body.answerSdp;
    return { ok: true };
  });

  app.get('/api/v1/collab/invites/:code/answer', async (request, reply) => {
    pruneExpiredInvites();
    const { code } = request.params as { code: string };
    const invite = collabInvites.get(code.trim().toUpperCase());
    if (!invite) {
      return reply.code(404).send({ error: 'Invite code not found or expired' });
    }
    return { ready: invite.answerSdp !== null, answerSdp: invite.answerSdp };
  });

  // --- LAN IP Discovery for Cross-Device Invite Links ---
  app.get('/api/v1/network/info', async () => {
    const nets = os.networkInterfaces();
    const candidates: string[] = [];
    for (const iface of Object.values(nets)) {
      for (const info of iface ?? []) {
        if (info.family === 'IPv4' && !info.internal) {
          candidates.push(info.address);
        }
      }
    }
    // Prefer standard private LAN ranges (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
    const lanIp =
      candidates.find((ip) => ip.startsWith('192.168.')) ??
      candidates.find((ip) => ip.startsWith('10.')) ??
      candidates[0] ??
      null;
    return { lanIp, candidates };
  });

  // --- WebSocket Relay for Cross-Device PeerMesh Fallback (when WebRTC UDP is blocked) ---
  const relayRooms = new Map<string, Set<WebSocket>>();
  const wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws: WebSocket, _req: unknown, roomCode: string) => {
    let room = relayRooms.get(roomCode);
    if (!room) {
      room = new Set();
      relayRooms.set(roomCode, room);
    }
    room.add(ws);

    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      const text = isBinary ? data : data.toString();
      for (const peer of room!) {
        if (peer !== ws && peer.readyState === WebSocket.OPEN) {
          peer.send(text);
        }
      }
    });

    ws.on('close', () => {
      room?.delete(ws);
      if (room && room.size === 0) {
        relayRooms.delete(roomCode);
      }
    });
  });

  app.server.on('upgrade', (req, socket, head) => {
    const url = req.url ?? '';
    const match = /^\/api\/v1\/collab\/relay\/([A-Za-z0-9]{6})(?:\?.*)?$/.exec(url);
    if (!match) return;
    const roomCode = match[1].toUpperCase();
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, roomCode);
    });
  });

  app.addHook('onClose', async () => {
    wss.close();
  });

  // --- Local Development Terminal Runner (disabled in production) ---
  const resolveWorkspaceRoot = (): string => {
    let dir = process.cwd();
    for (let i = 0; i < 4; i += 1) {
      if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return process.cwd();
  };

  app.post('/api/v1/terminal/exec', async (request, reply) => {
    if (process.env.NODE_ENV === 'production') {
      return reply.code(403).send({ error: 'Terminal execution is disabled in production' });
    }
    const body = request.body as {
      command?: string;
      cwd?: string;
      ideFiles?: Array<{ path: string; content: string }>;
    } | undefined;
    const command = body?.command?.trim();
    if (!command) {
      return reply.code(400).send({ error: 'Command is required' });
    }

    const rootDir = resolveWorkspaceRoot();
    const requestedCwd = body?.cwd ? path.resolve(rootDir, body.cwd) : rootDir;
    const safeCwd =
      requestedCwd.startsWith(rootDir) && fs.existsSync(requestedCwd) && fs.statSync(requestedCwd).isDirectory()
        ? requestedCwd
        : rootDir;

    // If the user references an in-browser IDE file (e.g. `python app.py` or `node foo.js`)
    // that doesn't exist on disk in safeCwd, materialize IDE files into a temp sandbox dir.
    let execCwd = safeCwd;
    if (Array.isArray(body?.ideFiles) && body.ideFiles.length > 0) {
      const referencedIdeFile = body.ideFiles.find((f) => {
        const clean = f.path.replace(/\\/g, '/');
        const base = path.posix.basename(clean);
        const onDisk = fs.existsSync(path.join(safeCwd, clean));
        return !onDisk && (command.includes(clean) || command.includes(base));
      });
      if (referencedIdeFile) {
        const sandboxDir = path.join(os.tmpdir(), 'offlinemesh-ide-sandbox');
        fs.mkdirSync(sandboxDir, { recursive: true });
        for (const f of body.ideFiles) {
          const target = path.resolve(sandboxDir, f.path);
          if (!target.startsWith(sandboxDir)) continue;
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, f.content, 'utf8');
        }
        execCwd = sandboxDir;
      }
    }

    // Handle `cd <dir>` directly so directory state persists across commands.
    const cdMatch = /^cd(?:\s+(.+))?$/i.exec(command);
    if (cdMatch) {
      const targetArg = cdMatch[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
      if (!targetArg || targetArg === '~') {
        return { exitCode: 0, stdout: '', stderr: '', cwd: rootDir, relativeCwd: '.' };
      }
      const nextDir = path.resolve(safeCwd, targetArg);
      if (!nextDir.startsWith(rootDir)) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'cd: cannot navigate outside workspace root',
          cwd: safeCwd,
          relativeCwd: path.relative(rootDir, safeCwd) || '.',
        };
      }
      if (!fs.existsSync(nextDir) || !fs.statSync(nextDir).isDirectory()) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `cd: no such directory: ${targetArg}`,
          cwd: safeCwd,
          relativeCwd: path.relative(rootDir, safeCwd) || '.',
        };
      }
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        cwd: nextDir,
        relativeCwd: path.relative(rootDir, nextDir) || '.',
      };
    }

    return await new Promise((resolve) => {
      const isWin = process.platform === 'win32';
      const child = isWin
        ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
            cwd: execCwd,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn('/bin/sh', ['-c', command], {
            cwd: execCwd,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
          });

      const MAX_BYTES = 64 * 1024;
      let stdout = '';
      let stderr = '';
      let settled = false;

      const finish = (exitCode: number): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          exitCode,
          stdout,
          stderr,
          cwd: safeCwd,
          relativeCwd: path.relative(rootDir, safeCwd) || '.',
        });
      };

      const timer = setTimeout(() => {
        child.kill();
        stderr += '\n[Process timed out after 30s]';
        finish(124);
      }, 30_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_BYTES) {
          stdout += chunk.toString('utf8').slice(0, MAX_BYTES - stdout.length);
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_BYTES) {
          stderr += chunk.toString('utf8').slice(0, MAX_BYTES - stderr.length);
        }
      });

      child.on('error', (err) => {
        stderr += err.message;
        finish(1);
      });

      child.on('close', (code) => {
        finish(code ?? 0);
      });
    });
  });

  app.post('/api/v1/terminal/run-file', async (request, reply) => {
    if (process.env.NODE_ENV === 'production') {
      return reply.code(403).send({ error: 'Code execution is disabled in production' });
    }
    const body = request.body as { path?: string; content?: string } | undefined;
    const filePath = body?.path?.trim();
    const content = body?.content ?? '';
    if (!filePath) {
      return reply.code(400).send({ error: 'File path is required' });
    }

    const sandboxDir = path.join(os.tmpdir(), 'offlinemesh-ide-sandbox');
    const targetFile = path.resolve(sandboxDir, filePath);
    if (!targetFile.startsWith(sandboxDir)) {
      return reply.code(400).send({ error: 'Invalid file path' });
    }
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, content, 'utf8');

    const ext = path.extname(filePath).toLowerCase();
    let cmd = '';
    let args: string[] = [];
    if (ext === '.py') {
      cmd = 'python';
      args = [targetFile];
    } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      cmd = 'node';
      args = [targetFile];
    } else if (ext === '.ts' || ext === '.tsx') {
      const tsxBin = path.join(resolveWorkspaceRoot(), 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
      cmd = fs.existsSync(tsxBin) ? tsxBin : 'npx';
      args = fs.existsSync(tsxBin) ? [targetFile] : ['tsx', targetFile];
    } else {
      return {
        exitCode: 0,
        stdout: `Saved ${filePath} (${content.length} bytes). Direct runner supports .py, .js, .ts files.`,
        stderr: '',
      };
    }

    return await new Promise((resolve) => {
      const child = spawn(cmd, args, {
        cwd: sandboxDir,
        env: process.env,
        shell: process.platform === 'win32' && cmd.endsWith('.cmd'),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const done = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode, stdout, stderr });
      };
      const timer = setTimeout(() => {
        child.kill();
        stderr += '\n[Timed out after 15s]';
        done(124);
      }, 15_000);
      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
      child.on('error', (err) => { stderr += err.message; done(1); });
      child.on('close', (code) => done(code ?? 0));
    });
  });

  return app;
}
