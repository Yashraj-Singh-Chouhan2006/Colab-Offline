import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DurablePersistAck, WorkspaceRole } from '../../packages/contracts/src/index';
import { buildApiApp } from '../../apps/api/src/app';
import { InMemoryBackendStore } from '../../apps/api/src/store/memory';
import { SyncPersistenceStore, createSyncServer } from '../../apps/sync-server/src/server';

const JWT_SECRET = 'integration-test-jwt-secret-key-32-chars';
const WS_URL = 'ws://localhost:4001';

function createSyncStoreAdapter(
  backend: InMemoryBackendStore,
  options: { failOnSave?: boolean } = {},
): SyncPersistenceStore {
  return {
    async loadBinaryState(docName) {
      const state = await backend.getDocumentState(docName);
      return state?.binaryState ?? null;
    },
    async saveBinaryState(docName, binaryState) {
      if (options.failOnSave) {
        throw new Error('Simulated PostgreSQL write failure');
      }
      const saved = await backend.saveDocumentState(docName, binaryState);
      return { stateHash: saved.stateHash, updatedAt: saved.updatedAt };
    },
    async authorizeRoom({ userId, documentName, tokenVersion }) {
      const match = /^tenant\/[^/]+\/projects\/([^/]+)\/(manifest|files\/[^/]+)$/.exec(documentName);
      if (!match) return { allowed: false, role: null };
      const user = await backend.findUserById(userId);
      if (!user || user.status !== 'active') return { allowed: false, role: null };
      if (tokenVersion !== undefined && user.tokenVersion !== tokenVersion) {
        return { allowed: false, role: null };
      }
      const role = await backend.getProjectRole(match[1], userId);
      return { allowed: role !== null, role };
    },
    async healthCheck() {
      return backend.healthCheck();
    },
  };
}

describe('Backend API, Auth, RBAC, Hocuspocus & Persistence Integration (Phase 8)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function setupStack() {
    const store = new InMemoryBackendStore();
    const app = await buildApiApp({ store, jwtSecret: JWT_SECRET, wsUrl: WS_URL });
    cleanups.push(() => app.close());

    const regOwner = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'owner@example.com', password: 'password123', displayName: 'Owner' },
    });
    const ownerAuth = regOwner.json();

    const regViewer = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'viewer@example.com', password: 'password123', displayName: 'Viewer' },
    });
    const viewerAuth = regViewer.json();

    const wsRes = await app.inject({
      method: 'POST',
      url: '/api/v1/workspaces',
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { name: 'Team Workspace' },
    });
    const workspace = wsRes.json();

    await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspace.workspaceId}/members`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { userId: viewerAuth.user.userId, role: 'viewer' },
    });

    const projRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { workspaceId: workspace.workspaceId, name: 'OfflineMesh Demo' },
    });
    const project = projRes.json();

    return { store, app, ownerAuth, viewerAuth, workspace, project };
  }

  it('1. handles registration, login, and refresh token rotation', async () => {
    const { app, ownerAuth } = await setupStack();

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@example.com', password: 'password123' },
    });
    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.json().accessToken).toBeTruthy();

    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: ownerAuth.refreshToken },
    });
    expect(refreshRes.statusCode).toBe(200);
    expect(refreshRes.json().accessToken).toBeTruthy();

    // Reuse of rotated refresh token must fail
    const reuseRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: ownerAuth.refreshToken },
    });
    expect(reuseRes.statusCode).toBe(401);
  });

  it('2 & 5 & 6. enforces workspace permissions, path validation, and idempotent file operations', async () => {
    const { app, ownerAuth, viewerAuth, project } = await setupStack();

    // Viewer cannot create a file
    const viewerCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/files`,
      headers: { authorization: `Bearer ${viewerAuth.accessToken}` },
      payload: { operationId: 'op-1', path: 'src/hack.ts' },
    });
    expect(viewerCreate.statusCode).toBe(403);

    // Path traversal rejected
    const traversal = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/files`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { operationId: 'op-bad', path: '../etc/passwd' },
    });
    expect(traversal.statusCode).toBe(400);

    // Owner creates file with operationId; duplicate delivery returns same fileId
    const create1 = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/files`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { operationId: 'op-create-1', path: '/src\\index.ts' },
    });
    expect(create1.statusCode).toBe(201);
    const createdFile = create1.json();
    expect(createdFile.path).toBe('src/index.ts');

    const createDup = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/files`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { operationId: 'op-create-1', path: 'src/index.ts' },
    });
    expect(createDup.statusCode).toBe(201);
    expect(createDup.json().fileId).toBe(createdFile.fileId);

    // Rename preserves fileId
    const renameRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${project.projectId}/files/${createdFile.fileId}`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { operationId: 'op-rename-1', path: 'src/main.ts' },
    });
    expect(renameRes.statusCode).toBe(200);
    expect(renameRes.json().fileId).toBe(createdFile.fileId);
    expect(renameRes.json().path).toBe('src/main.ts');
  });

  it('3 & 4. rejects unauthorized room join and enforces read-only for viewer in Hocuspocus', async () => {
    const { store, app, ownerAuth, viewerAuth, project } = await setupStack();
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/files`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { operationId: 'op-f1', path: 'src/app.ts' },
    });
    const file = createRes.json();

    const viewerSessionRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/files/${file.fileId}/session`,
      headers: { authorization: `Bearer ${viewerAuth.accessToken}` },
    });
    expect(viewerSessionRes.statusCode).toBe(200);
    const viewerSession = viewerSessionRes.json();

    const { server } = createSyncServer({
      port: 0,
      jwtSecret: JWT_SECRET,
      store: createSyncStoreAdapter(store),
    });

    const onAuthenticate = server.configuration.onAuthenticate!;
    // Missing token rejected
    await expect(
      onAuthenticate({
        token: '',
        documentName: viewerSession.documentName,
        connection: { readOnly: false },
      } as never),
    ).rejects.toThrow();

    // Viewer gets readOnly = true
    const connConfig = { readOnly: false };
    const ctx = (await onAuthenticate({
      token: viewerSession.token,
      documentName: viewerSession.documentName,
      connection: connConfig,
    } as never)) as { userId: string; role: WorkspaceRole };
    expect(ctx.role).toBe('viewer');
    expect(connConfig.readOnly).toBe(true);
  });

  it('7 & 8 & 11. persists binary Yjs state, survives server restart, and restores checkpoints', async () => {
    const { store, app, ownerAuth, project } = await setupStack();
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/files`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { operationId: 'op-f2', path: 'src/persist.ts' },
    });
    const file = createRes.json();
    const docName = `tenant/default/projects/${project.projectId}/files/${file.fileId}`;

    const acks: DurablePersistAck[] = [];
    const syncAdapter = createSyncStoreAdapter(store);
    const { server: server1 } = createSyncServer({
      port: 0,
      jwtSecret: JWT_SECRET,
      store: syncAdapter,
      onDurablePersist: (ack) => acks.push(ack),
    });

    // Simulate document edit + store
    const doc1 = new Y.Doc();
    doc1.getText('content').insert(0, 'export const persisted = true;');
    await server1.configuration.onStoreDocument!({
      documentName: docName,
      document: doc1,
    } as never);

    expect(acks).toHaveLength(1);
    expect(acks[0].documentName).toBe(docName);

    // Create checkpoint before further edits
    const ckptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/checkpoints`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { docName, reason: 'before-refactor' },
    });
    expect(ckptRes.statusCode).toBe(201);
    const checkpoint = ckptRes.json();

    // Server restart: fresh server2 loads binary state from store
    const { server: server2 } = createSyncServer({
      port: 0,
      jwtSecret: JWT_SECRET,
      store: syncAdapter,
    });
    const reloadedDoc = new Y.Doc();
    await server2.configuration.onLoadDocument!({
      documentName: docName,
      document: reloadedDoc,
    } as never);
    expect(reloadedDoc.getText('content').toString()).toBe('export const persisted = true;');

    // Overwrite state, then restore checkpoint
    const modifiedDoc = new Y.Doc();
    modifiedDoc.getText('content').insert(0, 'broken');
    await server2.configuration.onStoreDocument!({
      documentName: docName,
      document: modifiedDoc,
    } as never);

    const restoreRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/checkpoints/${checkpoint.checkpointId}/restore`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
    });
    expect(restoreRes.statusCode).toBe(200);

    const restoredDoc = new Y.Doc();
    await server2.configuration.onLoadDocument!({
      documentName: docName,
      document: restoredDoc,
    } as never);
    expect(restoredDoc.getText('content').toString()).toBe('export const persisted = true;');
  });

  it('9 & 10. handles database write failure without emitting durable ack and rejects bad origin', async () => {
    const { store, app } = await setupStack();
    const acks: DurablePersistAck[] = [];
    const { server, metrics } = createSyncServer({
      port: 0,
      jwtSecret: JWT_SECRET,
      store: createSyncStoreAdapter(store, { failOnSave: true }),
      allowedOrigins: ['http://localhost:5173'],
      onDurablePersist: (ack) => acks.push(ack),
    });

    const doc = new Y.Doc();
    await expect(
      server.configuration.onStoreDocument!({
        documentName: 'tenant/default/projects/p1/files/f1',
        document: doc,
      } as never),
    ).rejects.toThrow('Simulated PostgreSQL write failure');
    expect(acks).toHaveLength(0);
    expect(metrics.persistenceFailuresTotal).toBe(1);

    // Origin validation
    await expect(
      server.configuration.onConnect!({
        requestHeaders: { origin: 'https://evil.example.com' },
      } as never),
    ).rejects.toThrow('Origin not allowed');

    // Health check reflects DB failure
    store.healthCheck = async () => false;
    const healthRes = await app.inject({ method: 'GET', url: '/health' });
    expect(healthRes.statusCode).toBe(503);
  });

  it('12. revokes access immediately when workspace membership is removed', async () => {
    const { app, ownerAuth, viewerAuth, workspace, project } = await setupStack();

    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/workspaces/${workspace.workspaceId}/members/${viewerAuth.user.userId}`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
    });
    expect(revokeRes.statusCode).toBe(204);

    // Viewer's existing accessToken is immediately rejected due to tokenVersion bump
    const afterRevoke = await app.inject({
      method: 'GET',
      url: `/api/v1/projects/${project.projectId}`,
      headers: { authorization: `Bearer ${viewerAuth.accessToken}` },
    });
    expect(afterRevoke.statusCode).toBe(401);
  });
});
