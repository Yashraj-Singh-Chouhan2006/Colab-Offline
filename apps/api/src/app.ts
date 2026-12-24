import { spawn, spawnSync } from 'node:child_process';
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
    corsOrigin = ['http://localhost:5173', 'http://127.0.0.1:5173', 'https://offlinemesh.local'],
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

  // Collaboration signaling is intentionally callable from any OfflineMesh
  // desktop app (https://offlinemesh.local) and LAN browser origins.
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/v1/collab') || request.url.startsWith('/api/v1/network')) {
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Content-Type');
    }
    return payload;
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
      providerId?: string;
      baseUrl?: string;
      apiKey?: string;
      model?: string;
    };
    const prefix = typeof body?.prefix === 'string' ? body.prefix.slice(-2000) : '';
    const suffix = typeof body?.suffix === 'string' ? body.suffix.slice(0, 500) : '';
    if (!prefix.trim()) {
      return { suggestion: '' };
    }

    // Generic OpenAI-compatible provider path (TokenRouter, OpenRouter, OpenAI, Groq, Ollama, custom).
    const requestedBase = typeof body?.baseUrl === 'string' ? body.baseUrl.trim().replace(/\/+$/, '') : '';
    const requestedKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
    const requestedModel = typeof body?.model === 'string' ? body.model.trim() : '';
    if (requestedBase && requestedModel) {
      let parsedBase: URL;
      try {
        parsedBase = new URL(requestedBase);
      } catch {
        return reply.code(400).send({ error: 'Invalid baseUrl' });
      }
      const host = parsedBase.hostname.toLowerCase();
      const allowedHosts = new Set([
        'api.groq.com',
        'api.tokenrouter.io',
        'openrouter.ai',
        'api.openai.com',
        'localhost',
        '127.0.0.1',
      ]);
      if (!allowedHosts.has(host) || (parsedBase.protocol !== 'https:' && host !== 'localhost' && host !== '127.0.0.1')) {
        return reply.code(403).send({ error: 'Provider base URL is not allowed' });
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (requestedKey) headers.Authorization = `Bearer ${requestedKey}`;
        const res = await fetch(`${requestedBase}/chat/completions`, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model: requestedModel,
            temperature: 0.1,
            max_tokens: 160,
            stream: false,
            messages: [
              {
                role: 'system',
                content:
                  'You are an inline code completion engine. Output ONLY the exact code continuation that belongs immediately at the cursor between PREFIX and SUFFIX. Do not repeat PREFIX, do not add markdown fences, and do not explain.',
              },
              {
                role: 'user',
                content: `File: ${typeof body?.filePath === 'string' ? body.filePath : 'untitled'} (${
                  typeof body?.languageId === 'string' ? body.languageId : 'plaintext'
                })\n<PREFIX>\n${prefix}\n</PREFIX>\n<SUFFIX>\n${suffix}\n</SUFFIX>`,
              },
            ],
          }),
        });
        if (!res.ok) {
          return reply.code(502).send({ error: `AI provider error (${res.status})` });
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
    }

    const apiKey = body?.groqApiKey?.trim() || options.groqApiKey || process.env.GROQ_API_KEY;
    if (!apiKey) {
      return reply.code(503).send({ error: 'GROQ_API_KEY is not configured' });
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

  // Per-IP sliding-window limiter for invite signaling (revoke/answer/poll).
  const inviteRateBuckets = new Map<string, number[]>();
  app.addHook('preHandler', async (request, reply) => {
    if (!request.url.startsWith('/api/v1/collab/invites')) return;
    const mutating = request.method === 'POST' || request.method === 'DELETE';
    const key = `${request.ip}:${mutating ? 'mut' : 'read'}`;
    const now = Date.now();
    const recent = (inviteRateBuckets.get(key) ?? []).filter((t) => now - t < 60_000);
    const limit = mutating ? 30 : 240;
    if (recent.length >= limit) {
      return reply.code(429).send({ error: 'Too many collaboration requests. Try again shortly.' });
    }
    recent.push(now);
    inviteRateBuckets.set(key, recent);
  });

  app.post('/api/v1/collab/invites', async (request, reply) => {
    pruneExpiredInvites();
    const body = request.body as { offerSdp?: string };
    if (!body?.offerSdp || typeof body.offerSdp !== 'string') {
      return reply.code(400).send({ error: 'offerSdp is required' });
    }
    // 6 uppercase letters (A-Z, no digits) so host/join codes are always 6 letters.
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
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

  // Revoke an invite code so it can no longer be redeemed.
  app.delete('/api/v1/collab/invites/:code', async (request, reply) => {
    pruneExpiredInvites();
    const { code } = request.params as { code: string };
    const normalized = code.trim().toUpperCase();
    if (!collabInvites.has(normalized)) {
      return reply.code(404).send({ error: 'Invite code not found or expired' });
    }
    collabInvites.delete(normalized);
    return { ok: true, revoked: true };
  });

  // --- HTTP polling relay inbox for PeerMesh (works through tunnels/proxies) ---
  // Mirrors the desktop LocalApiServer relay so a deployed OfflineMesh API can
  // act as a shared relay server for peers whose WebRTC path is blocked.
  interface HttpRelayMessage {
    seq: number;
    clientId: string;
    data: string;
  }
  interface HttpRelayRoom {
    nextSeq: number;
    messages: HttpRelayMessage[];
    updatedAt: number;
  }
  const HTTP_RELAY_MAX_MESSAGES = 500;
  const HTTP_RELAY_PAGE_SIZE = 120;
  const HTTP_RELAY_MAX_BYTES = 2 * 1024 * 1024;
  const httpRelayRooms = new Map<string, HttpRelayRoom>();
  const pruneHttpRelayRooms = () => {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [key, room] of httpRelayRooms) {
      if (room.updatedAt < cutoff) httpRelayRooms.delete(key);
    }
  };
  const getHttpRelayRoom = (code: string): HttpRelayRoom => {
    let room = httpRelayRooms.get(code);
    if (!room) {
      room = { nextSeq: 0, messages: [], updatedAt: Date.now() };
      httpRelayRooms.set(code, room);
    }
    return room;
  };
  const relayRouteOptions = {
    bodyLimit: HTTP_RELAY_MAX_BYTES + 4096,
    config: { rateLimit: { max: 1200, timeWindow: '1 minute' } },
  };

  app.post('/api/v1/collab/relay-http/:code/send', relayRouteOptions, async (request, reply) => {
    pruneHttpRelayRooms();
    const code = String((request.params as { code?: string }).code ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) {
      return reply.code(400).send({ error: 'Invalid relay room code' });
    }
    const body = request.body as { clientId?: unknown; data?: unknown } | undefined;
    const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : '';
    const data = typeof body?.data === 'string' ? body.data : '';
    if (!clientId || !data) {
      return reply.code(400).send({ error: 'clientId and data are required' });
    }
    if (data.length > HTTP_RELAY_MAX_BYTES) {
      return reply.code(413).send({ error: 'Relay message is too large' });
    }
    const room = getHttpRelayRoom(code);
    room.nextSeq += 1;
    const seq = room.nextSeq;
    room.messages.push({ seq, clientId, data });
    room.updatedAt = Date.now();
    if (room.messages.length > HTTP_RELAY_MAX_MESSAGES) {
      room.messages.splice(0, room.messages.length - HTTP_RELAY_MAX_MESSAGES);
    }
    return { ok: true, seq };
  });

  app.get('/api/v1/collab/relay-http/:code/poll', relayRouteOptions, async (request, reply) => {
    pruneHttpRelayRooms();
    const code = String((request.params as { code?: string }).code ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) {
      return reply.code(400).send({ error: 'Invalid relay room code' });
    }
    const query = request.query as { clientId?: string; after?: string } | undefined;
    const clientId = typeof query?.clientId === 'string' ? query.clientId : '';
    const parsedAfter = Number.parseInt(typeof query?.after === 'string' ? query.after : '0', 10);
    const after = Number.isFinite(parsedAfter) && parsedAfter > 0 ? parsedAfter : 0;
    const room = getHttpRelayRoom(code);
    const messages: HttpRelayMessage[] = [];
    let nextSeq = room.nextSeq;
    for (const msg of room.messages) {
      if (msg.seq <= after) continue;
      if (msg.clientId === clientId) continue;
      messages.push({ seq: msg.seq, clientId: msg.clientId, data: msg.data });
      if (messages.length >= HTTP_RELAY_PAGE_SIZE) {
        // Resume from the last delivered message; the rest of the backlog must
        // not be skipped on the next poll.
        nextSeq = msg.seq;
        break;
      }
    }
    return { messages, nextSeq };
  });

  // --- LAN IP Discovery for Cross-Device Invite Links ---
  app.get('/api/v1/network/info', async (request) => {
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
    const address = request.server.server.address();
    const port = address && typeof address === 'object' ? address.port : Number(process.env.API_PORT ?? 4000);
    const lanUrl = lanIp ? `http://${lanIp}:${port}` : null;
    return { lanIp, port, lanUrl, candidates };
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
    if (room.size >= 8) {
      ws.close(1013, 'Relay room is full');
      return;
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
  let activeWorkspaceRoot: string | null = null;
  const resolveWorkspaceRoot = (): string => {
    if (activeWorkspaceRoot && fs.existsSync(activeWorkspaceRoot)) {
      return activeWorkspaceRoot;
    }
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

  const resolveTerminalDir = (raw: string, baseDir: string): string => {
    let value = (raw ?? '').trim().replace(/^["']|["']$/g, '');
    if (!value) value = '~';
    if (value === '~') return os.homedir();
    if (value.startsWith('~/') || value.startsWith('~\\')) {
      value = path.join(os.homedir(), value.slice(2));
    }
    return path.resolve(path.isAbsolute(value) ? value : path.join(baseDir, value));
  };
  const relativeOrAbsolute = (rootDir: string, dir: string): string => {
    const rel = path.relative(rootDir, dir);
    if (!rel) return '.';
    if (rel.startsWith('..') || path.isAbsolute(rel)) return dir;
    return rel;
  };

  // --- Real disk workspace endpoints (used by the web IDE when a local backend is available) ---
  const WORKSPACE_IGNORED_DIRS = new Set([
    '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', '.venv', 'venv',
    '__pycache__', '.next', '.dart_tool', '.idea', '.vscode', '.gradle', 'target',
  ]);
  const MAX_WORKSPACE_FILE_BYTES = 1024 * 1024;
  const MAX_WORKSPACE_FILES = 1000;
  const resolveWorkspaceFile = (rootDir: string, rawPath: unknown): string | null => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
    const cleaned = rawPath.trim().replace(/^[/\\]+/, '');
    if (!cleaned || path.isAbsolute(cleaned)) return null;
    const full = path.resolve(rootDir, cleaned);
    const prefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
    if (full === rootDir || !full.startsWith(prefix)) return null;
    return full;
  };
  const toRelativeWorkspacePath = (rootDir: string, full: string): string =>
    path.relative(rootDir, full).replace(/\\/g, '/');

  const readWorkspaceSnapshot = (rootDir: string) => {
    const files: Array<{ path: string; content: string; size: number }> = [];
    const directories: string[] = [];
    const walk = (dir: string, depth: number): void => {
      if (depth > 12 || files.length >= MAX_WORKSPACE_FILES) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (files.length >= MAX_WORKSPACE_FILES) break;
        const full = path.join(dir, entry.name);
        try {
          if (entry.isDirectory()) {
            if (WORKSPACE_IGNORED_DIRS.has(entry.name)) continue;
            directories.push(toRelativeWorkspacePath(rootDir, full));
            walk(full, depth + 1);
          } else if (entry.isFile()) {
            const stat = fs.statSync(full);
            if (stat.size > MAX_WORKSPACE_FILE_BYTES) continue;
            const bytes = fs.readFileSync(full);
            if (bytes.includes(0)) continue;
            files.push({
              path: toRelativeWorkspacePath(rootDir, full),
              content: bytes.toString('utf8'),
              size: stat.size,
            });
          }
        } catch {
          // Skip unreadable entries.
        }
      }
    };
    walk(rootDir, 0);
    files.sort((a, b) => a.path.localeCompare(b.path));
    directories.sort((a, b) => a.localeCompare(b));
    return { root: rootDir, files, directories };
  };

  app.get('/api/v1/workspace/files', async () => {
    return readWorkspaceSnapshot(resolveWorkspaceRoot());
  });

  app.post('/api/v1/workspace/open', async (request, reply) => {
    const body = request.body as { path?: string } | undefined;
    const raw = body?.path?.trim();
    if (!raw) {
      return reply.code(400).send({ error: 'Folder path is required' });
    }
    const target = resolveTerminalDir(raw, resolveWorkspaceRoot());
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      return reply.code(404).send({ error: `Folder not found: ${target}` });
    }
    activeWorkspaceRoot = target;
    return readWorkspaceSnapshot(target);
  });

  app.post('/api/v1/workspace/project/create', async (request, reply) => {
    const body = request.body as { name?: string; parentDir?: string; template?: string } | undefined;
    const name = body?.name?.trim();
    if (!name || /[<>:"/\\|?*]/.test(name)) {
      return reply.code(400).send({ error: 'Valid project name is required' });
    }
    const baseParent = body?.parentDir?.trim()
      ? resolveTerminalDir(body.parentDir.trim(), resolveWorkspaceRoot())
      : path.join(os.homedir(), 'OfflineMesh');
    const projectDir = path.resolve(baseParent, name);
    fs.mkdirSync(projectDir, { recursive: true });
    const tpl = (body?.template ?? '').toLowerCase();
    if (tpl === 'python') {
      fs.writeFileSync(path.join(projectDir, 'main.py'), `def main():\n    print("Hello from ${name}!")\n\nif __name__ == "__main__":\n    main()\n`, 'utf8');
      fs.writeFileSync(path.join(projectDir, 'requirements.txt'), '# Add Python dependencies here\n', 'utf8');
    } else if (tpl === 'node' || tpl === 'typescript') {
      fs.writeFileSync(path.join(projectDir, 'index.ts'), `export function greet(name: string): string {\n  return \`Hello, \${name}!\`;\n}\n\nconsole.log(greet('${name}'));\n`, 'utf8');
      fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: name.toLowerCase().replace(/\s+/g, '-'), version: '0.1.0', type: 'module' }, null, 2) + '\n', 'utf8');
    } else if (tpl === 'web') {
      fs.writeFileSync(path.join(projectDir, 'index.html'), `<!doctype html>\n<html>\n  <body>\n    <h1>${name}</h1>\n    <script src="app.js"></script>\n  </body>\n</html>\n`, 'utf8');
      fs.writeFileSync(path.join(projectDir, 'app.js'), `console.log('${name} ready');\n`, 'utf8');
    } else if (fs.readdirSync(projectDir).length === 0) {
      fs.writeFileSync(path.join(projectDir, 'README.md'), `# ${name}\n\nCreated in OfflineMesh IDE.\n`, 'utf8');
    }
    activeWorkspaceRoot = projectDir;
    return readWorkspaceSnapshot(projectDir);
  });

  app.post('/api/v1/workspace/file/create', async (request, reply) => {
    const body = request.body as { path?: string; content?: string; overwrite?: boolean } | undefined;
    const rootDir = resolveWorkspaceRoot();
    const full = resolveWorkspaceFile(rootDir, body?.path);
    if (!full) return reply.code(400).send({ error: `Invalid workspace path: ${body?.path ?? ''}` });
    try {
      if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
        return reply.code(400).send({ error: `Path is a directory: ${body?.path}` });
      }
      const existed = fs.existsSync(full);
      if (existed && !body?.overwrite) {
        return {
          path: toRelativeWorkspacePath(rootDir, full),
          existed: true,
          content: fs.readFileSync(full, 'utf8'),
        };
      }
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const content = body?.content ?? '';
      fs.writeFileSync(full, content, 'utf8');
      return {
        path: toRelativeWorkspacePath(rootDir, full),
        existed,
        size: Buffer.byteLength(content, 'utf8'),
      };
    } catch (err) {
      return reply.code(500).send({ error: `Could not write ${body?.path}: ${err instanceof Error ? err.message : String(err)}` });
    }
  });

  app.post('/api/v1/workspace/file/write', async (request, reply) => {
    const body = request.body as { path?: string; content?: string } | undefined;
    const rootDir = resolveWorkspaceRoot();
    const full = resolveWorkspaceFile(rootDir, body?.path);
    if (!full) return reply.code(400).send({ error: `Invalid workspace path: ${body?.path ?? ''}` });
    try {
      if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
        return reply.code(400).send({ error: `Path is a directory: ${body?.path}` });
      }
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const content = body?.content ?? '';
      fs.writeFileSync(full, content, 'utf8');
      return { path: toRelativeWorkspacePath(rootDir, full), size: Buffer.byteLength(content, 'utf8') };
    } catch (err) {
      return reply.code(500).send({ error: `Could not write ${body?.path}: ${err instanceof Error ? err.message : String(err)}` });
    }
  });

  app.post('/api/v1/workspace/folder/create', async (request, reply) => {
    const body = request.body as { path?: string } | undefined;
    const rootDir = resolveWorkspaceRoot();
    const full = resolveWorkspaceFile(rootDir, body?.path);
    if (!full) return reply.code(400).send({ error: `Invalid workspace path: ${body?.path ?? ''}` });
    try {
      if (fs.existsSync(full) && !fs.statSync(full).isDirectory()) {
        return reply.code(400).send({ error: `A file already exists at: ${body?.path}` });
      }
      fs.mkdirSync(full, { recursive: true });
      return { path: toRelativeWorkspacePath(rootDir, full), absolutePath: full };
    } catch (err) {
      return reply.code(500).send({ error: `Could not create folder ${body?.path}: ${err instanceof Error ? err.message : String(err)}` });
    }
  });

  app.post('/api/v1/workspace/file/rename', async (request, reply) => {
    const body = request.body as { oldPath?: string; newPath?: string; path?: string } | undefined;
    const rootDir = resolveWorkspaceRoot();
    const newRaw = body?.newPath ?? body?.path;
    const oldFull = resolveWorkspaceFile(rootDir, body?.oldPath);
    const newFull = resolveWorkspaceFile(rootDir, newRaw);
    if (!oldFull || !newFull) return reply.code(400).send({ error: 'Invalid workspace path' });
    try {
      if (!fs.existsSync(oldFull)) {
        return reply.code(404).send({ error: `Source not found: ${body?.oldPath}` });
      }
      if (fs.existsSync(newFull)) {
        return reply.code(409).send({ error: `A file or folder already exists at: ${newRaw}` });
      }
      fs.mkdirSync(path.dirname(newFull), { recursive: true });
      fs.renameSync(oldFull, newFull);
      return {
        oldPath: toRelativeWorkspacePath(rootDir, oldFull),
        path: toRelativeWorkspacePath(rootDir, newFull),
      };
    } catch (err) {
      return reply.code(500).send({ error: `Could not rename ${body?.oldPath}: ${err instanceof Error ? err.message : String(err)}` });
    }
  });

  app.post('/api/v1/workspace/file/delete', async (request, reply) => {
    const body = request.body as { path?: string } | undefined;
    const rootDir = resolveWorkspaceRoot();
    const full = resolveWorkspaceFile(rootDir, body?.path);
    if (!full) return reply.code(400).send({ error: `Invalid workspace path: ${body?.path ?? ''}` });
    try {
      let deleted = false;
      if (fs.existsSync(full)) {
        fs.rmSync(full, { recursive: true, force: true });
        deleted = true;
      }
      return { path: toRelativeWorkspacePath(rootDir, full), deleted };
    } catch (err) {
      return reply.code(500).send({ error: `Could not delete ${body?.path}: ${err instanceof Error ? err.message : String(err)}` });
    }
  });

  const isWinPlatform = process.platform === 'win32';
  interface ToolRunResult {
    exitCode: number;
    stdout: string;
    stderr: string;
  }
  const TOOL_INSTALL_HINTS: Record<string, string> = {
    python: 'winget install --id Python.Python.3.12 -e',
    node: 'winget install --id OpenJS.NodeJS.LTS -e',
    gcc: 'winget install --id BrechtSanders.WinLibs.MCF.UCRT -e',
    'g++': 'winget install --id BrechtSanders.WinLibs.MCF.UCRT -e',
    javac: 'winget install --id EclipseAdoptium.Temurin.25.JDK -e',
    java: 'winget install --id EclipseAdoptium.Temurin.25.JDK -e',
    kotlinc: 'Download from https://kotlinlang.org/docs/command-line.html (or: scoop install kotlin)',
    ruby: 'winget install --id RubyInstallerTeam.Ruby.3.4 -e',
    dart: 'Install Flutter SDK (includes Dart): https://docs.flutter.dev/get-started/install/windows',
    flutter: 'Install Flutter SDK: https://docs.flutter.dev/get-started/install/windows',
    go: 'winget install --id GoLang.Go -e',
    rustc: 'winget install --id Rustlang.Rustup -e',
    php: 'winget install --id PHP.PHP -e',
    git: 'winget install --id Git.Git -e',
    tsx: 'npm install -g tsx',
  };
  const findToolOnPath = (name: string): string | null => {
    if (path.isAbsolute(name)) return fs.existsSync(name) ? name : null;
    try {
      const res = spawnSync(isWinPlatform ? 'where' : 'which', [name], { encoding: 'utf8', timeout: 5000 });
      if (res.status !== 0 || !res.stdout) return null;
      const first = res.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      return first ?? null;
    } catch {
      return null;
    }
  };
  const runChildProcess = (
    cmd: string,
    args: string[],
    cwd: string,
    timeoutMs = 30000,
  ): Promise<ToolRunResult> =>
    new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawn(cmd, args, {
        cwd,
        env: process.env,
        shell: isWinPlatform && /\.(cmd|bat)$/i.test(cmd),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const done = (exitCode: number): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode, stdout, stderr });
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        stderr += `\n[Timed out after ${Math.round(timeoutMs / 1000)}s]`;
        done(124);
      }, timeoutMs);
      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
      child.on('error', (err) => { stderr += err.message; done(1); });
      child.on('close', (code) => done(code ?? 0));
    });
  const runTool = async (
    name: string,
    args: string[],
    cwd: string,
    timeoutMs = 30000,
  ): Promise<ToolRunResult> => {
    const resolved = findToolOnPath(name);
    if (!resolved) {
      return {
        exitCode: 127,
        stdout: '',
        stderr:
          `Toolchain missing: '${name}' was not found in PATH.\n` +
          `Install it with: ${TOOL_INSTALL_HINTS[name] ?? "install it and add it to PATH"}\n` +
          'After installing, run `toolchains` in the terminal to verify.',
      };
    }
    return runChildProcess(resolved, args, cwd, timeoutMs);
  };

  // --- Git integration (desktop parity) ---
  const runGit = (args: string[], timeout = 60000) =>
    spawnSync('git', ['-C', resolveWorkspaceRoot(), ...args], {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
    });

  app.post('/api/v1/git/status', async () => {
    const root = resolveWorkspaceRoot();
    const check = runGit(['rev-parse', '--is-inside-work-tree'], 8000);
    if (check.status !== 0) {
      return { isRepo: false, branch: null, files: [], raw: (check.stderr ?? '').trim() };
    }
    const status = runGit(['status', '--porcelain=v1', '-b'], 8000);
    const branchResult = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], 8000);
    const branch = branchResult.status === 0 ? (branchResult.stdout ?? '').trim() : '';
    const files = (status.stdout ?? '')
      .replace(/\r/g, '')
      .split('\n')
      .filter((line) => line.length >= 4 && !line.startsWith('##'))
      .map((line) => ({
        index: line.slice(0, 1),
        worktree: line.slice(1, 2),
        path: line.slice(3).trim(),
        status: (line.slice(0, 1).trim() || line.slice(1, 2).trim()).trim(),
      }));
    return { isRepo: true, branch, files, raw: status.stdout ?? '', root };
  });

  app.post('/api/v1/git/run', async (request, reply) => {
    const body = request.body as { args?: unknown } | undefined;
    const args = Array.isArray(body?.args) ? body.args : null;
    if (!args || args.length === 0 || args.length > 24) {
      return reply.code(400).send({ error: 'args must contain 1-24 items' });
    }
    const normalized: string[] = [];
    for (const value of args) {
      const text = String(value ?? '');
      if (text.length > 1000 || text.includes('\0')) {
        return reply.code(400).send({ error: 'Invalid git argument' });
      }
      normalized.push(text);
    }
    const result = runGit(normalized, 60000);
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      ok: result.status === 0,
    };
  });

  app.get('/api/v1/terminal/toolchains', async (_request, reply) => {
    if (process.env.NODE_ENV === 'production') {
      return reply.code(403).send({ error: 'Terminal execution is disabled in production' });
    }
    const specs = [
      { id: 'python', label: 'Python', cmd: 'python', versionArg: '--version' },
      { id: 'node', label: 'Node.js', cmd: 'node', versionArg: '--version' },
      { id: 'gcc', label: 'GCC (C)', cmd: 'gcc', versionArg: '--version' },
      { id: 'g++', label: 'G++ (C++)', cmd: 'g++', versionArg: '--version' },
      { id: 'javac', label: 'Java (javac)', cmd: 'javac', versionArg: '-version' },
      { id: 'kotlinc', label: 'Kotlin (kotlinc)', cmd: 'kotlinc', versionArg: '-version' },
      { id: 'ruby', label: 'Ruby', cmd: 'ruby', versionArg: '--version' },
      { id: 'dart', label: 'Dart / Flutter', cmd: 'dart', versionArg: '--version' },
      { id: 'go', label: 'Go', cmd: 'go', versionArg: 'version' },
      { id: 'git', label: 'Git', cmd: 'git', versionArg: '--version' },
    ];
    const toolchains = specs.map((spec) => {
      const resolved = findToolOnPath(spec.cmd);
      let version = '';
      if (resolved) {
        try {
          const res = spawnSync(resolved, [spec.versionArg], {
            encoding: 'utf8',
            timeout: 8000,
            shell: isWinPlatform && /\.(cmd|bat)$/i.test(resolved),
          });
          const first = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find(Boolean);
          version = (first ?? 'installed').slice(0, 100);
        } catch {
          version = 'installed';
        }
      }
      return {
        id: spec.id,
        label: spec.label,
        installed: Boolean(resolved),
        path: resolved ?? '',
        version,
        installHint: TOOL_INSTALL_HINTS[spec.cmd] ?? '',
      };
    });
    return { toolchains };
  });

  app.post('/api/v1/terminal/exec', async (request, reply) => {
    if (process.env.NODE_ENV === 'production') {
      return reply.code(403).send({ error: 'Terminal execution is disabled in production' });
    }
    const body = request.body as {
      command?: string;
      cwd?: string;
      ideFiles?: Array<{ path: string; content: string }>;
      stream?: boolean;
    } | undefined;
    const command = body?.command?.trim();
    if (!command) {
      return reply.code(400).send({ error: 'Command is required' });
    }

    const rootDir = resolveWorkspaceRoot();
    let requestedCwd = rootDir;
    if (body?.cwd && body.cwd !== '.') {
      try {
        requestedCwd = resolveTerminalDir(body.cwd, rootDir);
      } catch {
        requestedCwd = rootDir;
      }
    }
    const safeCwd =
      fs.existsSync(requestedCwd) && fs.statSync(requestedCwd).isDirectory()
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

    const streamRequested = Boolean(body?.stream);
    let streamStarted = false;
    const ensureStream = () => {
      if (!streamStarted) {
        streamStarted = true;
        reply.hijack();
        reply.raw.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          Connection: 'close',
        });
      }
      return reply.raw;
    };
    const writeStreamEvent = (evt: Record<string, unknown>): void => {
      try {
        reply.raw.write(`${JSON.stringify(evt)}\n`);
      } catch {
        // Client disconnected.
      }
    };
    const endStream = (exitCode: number, dir: string, stderrText?: string): void => {
      if (stderrText) writeStreamEvent({ type: 'stderr', text: `${stderrText}\n` });
      writeStreamEvent({
        type: 'exit',
        exitCode,
        cwd: dir,
        relativeCwd: relativeOrAbsolute(rootDir, dir),
      });
      try {
        reply.raw.end();
      } catch {
        // Already closed.
      }
    };

    // Handle `cd <dir>` directly so directory state persists across commands.
    const cdMatch = /^cd(?:\s+(.+))?$/i.exec(command);
    if (cdMatch) {
      let targetArg = cdMatch[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
      if (/^\/d\s+/i.test(targetArg)) targetArg = targetArg.replace(/^\/d\s+/i, '').trim();
      let cdExit = 0;
      let cdError = '';
      let cdDir = safeCwd;
      if (!targetArg || targetArg === '~') {
        cdDir = os.homedir();
      } else {
        let nextDir = '';
        try {
          nextDir = resolveTerminalDir(targetArg, safeCwd);
        } catch {
          nextDir = '';
        }
        if (!nextDir) {
          cdExit = 1;
          cdError = `cd: invalid directory: ${targetArg}`;
        } else if (!fs.existsSync(nextDir) || !fs.statSync(nextDir).isDirectory()) {
          cdExit = 1;
          cdError = `cd: no such directory: ${targetArg}`;
        } else {
          cdDir = nextDir;
        }
      }
      if (streamRequested) {
        ensureStream();
        endStream(cdExit, cdExit === 0 ? cdDir : safeCwd, cdError || undefined);
        return;
      }
      return {
        exitCode: cdExit,
        stdout: '',
        stderr: cdError,
        cwd: cdExit === 0 ? cdDir : safeCwd,
        relativeCwd: relativeOrAbsolute(rootDir, cdExit === 0 ? cdDir : safeCwd),
      };
    }

    if (streamRequested) {
      const raw = ensureStream();
      const child = isWinPlatform
        ? spawn(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'; ${command}`,
            ],
            { cwd: execCwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
          )
        : spawn('/bin/sh', ['-c', command], {
            cwd: execCwd,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
      let finished = false;
      let clientClosed = false;
      raw.on('close', () => {
        clientClosed = true;
        if (!finished) {
          try {
            child.kill();
          } catch {
            // Already exited.
          }
        }
      });
      const finish = (exitCode: number): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (!clientClosed) endStream(exitCode, safeCwd);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Already exited.
        }
        writeStreamEvent({ type: 'stderr', text: '\n[Process timed out after 120s]\n' });
        finish(124);
      }, 120_000);
      child.stdout?.on('data', (chunk: Buffer) => {
        if (!clientClosed) writeStreamEvent({ type: 'stdout', text: chunk.toString('utf8') });
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (!clientClosed) writeStreamEvent({ type: 'stderr', text: chunk.toString('utf8') });
      });
      child.on('error', (err) => {
        writeStreamEvent({ type: 'stderr', text: `${err.message}\n` });
        finish(1);
      });
      child.on('close', (code) => finish(code ?? 0));
      return;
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
          relativeCwd: relativeOrAbsolute(rootDir, safeCwd),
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
    const runId = crypto.randomBytes(4).toString('hex');
    const compileThenRun = async (
      compiler: string,
      compileArgs: string[],
      cwd: string,
      compileTimeoutMs: number,
      runner: string,
      runArgs: string[],
      runTimeoutMs: number,
      cleanupDir?: string,
      cleanupFile?: string,
    ): Promise<ToolRunResult> => {
      const compile = await runTool(compiler, compileArgs, cwd, compileTimeoutMs);
      try {
        if (compile.exitCode !== 0) {
          return {
            exitCode: compile.exitCode,
            stdout: compile.stdout,
            stderr: compile.stderr || compile.stdout,
          };
        }
        const run = await runTool(runner, runArgs, cwd, runTimeoutMs);
        const warnings = `${compile.stdout}${compile.stderr}`.trim();
        return {
          exitCode: run.exitCode,
          stdout: run.stdout,
          stderr: warnings.length > 0 ? `${warnings}\n${run.stderr}` : run.stderr,
        };
      } finally {
        if (cleanupFile) {
          try { if (fs.existsSync(cleanupFile)) fs.unlinkSync(cleanupFile); } catch { /* ignore */ }
        }
        if (cleanupDir) {
          try { if (fs.existsSync(cleanupDir)) fs.rmSync(cleanupDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
    };

    if (ext === '.py') {
      return await runTool('python', [targetFile], sandboxDir, 30000);
    }
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      return await runTool('node', [targetFile], sandboxDir, 30000);
    }
    if (ext === '.ts' || ext === '.tsx') {
      const localTsx = path.join(
        resolveWorkspaceRoot(),
        'node_modules',
        '.bin',
        isWinPlatform ? 'tsx.cmd' : 'tsx',
      );
      if (fs.existsSync(localTsx)) {
        return await runChildProcess(localTsx, [targetFile], sandboxDir, 60000);
      }
      if (findToolOnPath('tsx')) {
        return await runTool('tsx', [targetFile], sandboxDir, 60000);
      }
      if (ext === '.ts') {
        // Node 22.6+/24 strips TypeScript types natively.
        return await runTool('node', [targetFile], sandboxDir, 30000);
      }
      return await runTool('npx', ['--yes', 'tsx', targetFile], sandboxDir, 90000);
    }
    if (ext === '.c') {
      const outExe = path.join(sandboxDir, `out-${runId}.exe`);
      return await compileThenRun(
        'gcc',
        ['-std=c11', '-Wall', '-O2', '-o', outExe, targetFile, '-lm'],
        sandboxDir,
        60000,
        outExe,
        [],
        30000,
        undefined,
        outExe,
      );
    }
    if (ext === '.cpp' || ext === '.cc' || ext === '.cxx') {
      const outExe = path.join(sandboxDir, `out-${runId}.exe`);
      return await compileThenRun(
        'g++',
        ['-std=c++17', '-Wall', '-O2', '-o', outExe, targetFile],
        sandboxDir,
        60000,
        outExe,
        [],
        30000,
        undefined,
        outExe,
      );
    }
    if (ext === '.java') {
      const baseName = path.basename(targetFile, '.java');
      let className = baseName;
      const cls = /\bpublic\s+(?:final\s+|abstract\s+|sealed\s+)?class\s+([A-Za-z_]\w*)/.exec(content);
      if (cls?.[1]) className = cls[1];
      if (className !== baseName) {
        // javac requires public class names to match the file name; the
        // single-file source launcher accepts any file name.
        return await runTool('java', [targetFile], sandboxDir, 30000);
      }
      const classesDir = path.join(sandboxDir, `classes-${runId}`);
      fs.mkdirSync(classesDir, { recursive: true });
      let mainClass = className;
      const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(content);
      if (pkg?.[1]) mainClass = `${pkg[1]}.${className}`;
      return await compileThenRun(
        'javac',
        ['-encoding', 'UTF-8', '-d', classesDir, targetFile],
        sandboxDir,
        60000,
        'java',
        ['-cp', classesDir, mainClass],
        30000,
        classesDir,
      );
    }
    if (ext === '.kt' || ext === '.kts') {
      if (ext === '.kts') {
        return await runTool('kotlinc', ['-script', targetFile], sandboxDir, 90000);
      }
      const outJar = path.join(sandboxDir, `out-${runId}.jar`);
      return await compileThenRun(
        'kotlinc',
        [targetFile, '-include-runtime', '-d', outJar],
        sandboxDir,
        120000,
        'java',
        ['-jar', outJar],
        30000,
        undefined,
        outJar,
      );
    }
    if (ext === '.rb') {
      return await runTool('ruby', [targetFile], sandboxDir, 30000);
    }
    if (ext === '.go') {
      return await runTool('go', ['run', targetFile], sandboxDir, 90000);
    }
    if (ext === '.php') {
      return await runTool('php', [targetFile], sandboxDir, 30000);
    }
    if (ext === '.rs') {
      const outExe = path.join(sandboxDir, `out-${runId}.exe`);
      return await compileThenRun(
        'rustc',
        [targetFile, '-O', '-o', outExe],
        sandboxDir,
        90000,
        outExe,
        [],
        30000,
        undefined,
        outExe,
      );
    }
    if (ext === '.dart') {
      if (content.includes('package:flutter/')) {
        return {
          exitCode: 1,
          stdout: '',
          stderr:
            'This file imports Flutter (package:flutter/...), which needs a Flutter project.\n' +
            'Standalone Dart files run directly. Create a Flutter app with `flutter create my_app`, ' +
            'copy lib/ files into it, then run `flutter run`.',
        };
      }
      return await runTool('dart', ['run', targetFile], sandboxDir, 60000);
    }
    return {
      exitCode: 0,
      stdout: `Saved ${filePath} (${content.length} bytes). Compile & run supports .py, .js, .ts, .tsx, .c, .cpp, .java, .kt, .rb, .go, .dart, .php, .rs files.`,
      stderr: '',
    };
  });

  return app;
}
