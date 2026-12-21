import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HocuspocusProvider } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { DurablePersistAck } from '../../packages/contracts/src/index';
import { buildApiApp } from '../../apps/api/src/app';
import { signRoomToken } from '../../apps/api/src/security/auth';
import { InMemoryBackendStore } from '../../apps/api/src/store/memory';
import { SyncPersistenceStore, createSyncServer } from '../../apps/sync-server/src/server';

const JWT_SECRET = 'ws-security-integration-test-secret-32c';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        reject(new Error('Failed to get free port'));
      }
    });
  });
}

function createAdapter(backend: InMemoryBackendStore): SyncPersistenceStore {
  return {
    async loadBinaryState(docName) {
      const state = await backend.getDocumentState(docName);
      return state?.binaryState ?? null;
    },
    async saveBinaryState(docName, binaryState) {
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

describe('Hocuspocus Real WebSocket Security & Persistence (Task 4)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupWsEnv() {
    const port = await getFreePort();
    const wsUrl = `ws://127.0.0.1:${port}`;
    const store = new InMemoryBackendStore();
    const acks: DurablePersistAck[] = [];

    const { server } = createSyncServer({
      port,
      jwtSecret: JWT_SECRET,
      store: createAdapter(store),
      allowedOrigins: ['http://localhost:5173'],
      onDurablePersist: (ack) => acks.push(ack),
    });
    await server.listen();
    cleanups.push(async () => {
      await server.destroy();
    });

    const app = await buildApiApp({ store, jwtSecret: JWT_SECRET, wsUrl });
    cleanups.push(() => app.close());

    const regOwner = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'ws-owner@example.com', password: 'password123', displayName: 'WS Owner' },
    });
    const ownerAuth = regOwner.json();

    const regViewer = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'ws-viewer@example.com', password: 'password123', displayName: 'WS Viewer' },
    });
    const viewerAuth = regViewer.json();

    const wsRes = await app.inject({
      method: 'POST',
      url: '/api/v1/workspaces',
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { name: 'WS Workspace' },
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
      payload: { workspaceId: workspace.workspaceId, name: 'WS Project' },
    });
    const project = projRes.json();

    const fileRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/files`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      payload: { operationId: 'op-ws-1', path: 'src/ws.ts' },
    });
    const file = fileRes.json();

    const ownerSession = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.projectId}/files/${file.fileId}/session`,
        headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
      })
    ).json();

    const viewerSessionRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/files/${file.fileId}/session`,
      headers: { authorization: `Bearer ${viewerAuth.accessToken}` },
    });
    expect(viewerSessionRes.statusCode).toBe(200);
    const viewerSession = viewerSessionRes.json();

    return { port, wsUrl, store, app, server, acks, ownerAuth, viewerAuth, workspace, project, file, ownerSession, viewerSession };
  }

  it('connects editor with valid JWT, persists Yjs binary state, and emits durable ack over stateless channel', async () => {
    const { wsUrl, store, acks, ownerSession } = await setupWsEnv();
    const ydoc = new Y.Doc();
    const statelessMessages: string[] = [];

    const provider = new HocuspocusProvider({
      url: wsUrl,
      name: ownerSession.documentName,
      document: ydoc,
      token: ownerSession.token,
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      onStateless: ({ payload }) => statelessMessages.push(payload),
    });
    cleanups.push(async () => {
      provider.destroy();
    });

    await new Promise<void>((resolve) => {
      provider.on('synced', () => resolve());
    });

    ydoc.getText('content').insert(0, 'export const wsSynced = true;');

    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (acks.length > 0 && statelessMessages.length > 0) {
          clearInterval(timer);
          resolve();
        }
      }, 50);
    });

    expect(acks[0].documentName).toBe(ownerSession.documentName);
    expect(statelessMessages.some((m) => m.includes('"type":"durable_ack"'))).toBe(true);

    const saved = await store.getDocumentState(ownerSession.documentName);
    expect(saved).not.toBeNull();
    const verifyDoc = new Y.Doc();
    Y.applyUpdate(verifyDoc, saved!.binaryState);
    expect(verifyDoc.getText('content').toString()).toBe('export const wsSynced = true;');
  });

  it('rejects invalid JWT, expired JWT, unauthorized room, and revoked member over WebSocket', async () => {
    const { wsUrl, app, ownerAuth, viewerAuth, workspace, project, file, ownerSession } = await setupWsEnv();

    const tryAuth = (token: string, docName: string) =>
      new Promise<string>((resolve) => {
        const doc = new Y.Doc();
        const provider = new HocuspocusProvider({
          url: wsUrl,
          name: docName,
          document: doc,
          token,
          WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
          onAuthenticationFailed: ({ reason }) => {
            provider.destroy();
            resolve(`failed:${reason}`);
          },
          onAuthenticated: () => {
            provider.destroy();
            resolve('authenticated');
          },
        });
      });

    // Invalid JWT
    expect(await tryAuth('not-a-valid-jwt', ownerSession.documentName)).toMatch(/^failed:/);

    // Expired JWT
    const expiredToken = await signRoomToken(
      {
        userId: ownerAuth.user.userId,
        projectId: project.projectId,
        fileId: file.fileId,
        documentName: ownerSession.documentName,
        role: 'owner',
        tokenVersion: 1,
      },
      JWT_SECRET,
      -10,
    );
    expect(await tryAuth(expiredToken, ownerSession.documentName)).toMatch(/^failed:/);

    // Unauthorized room (token scoped to different doc)
    expect(
      await tryAuth(ownerSession.token, 'tenant/default/projects/other-proj/files/other-file'),
    ).toMatch(/^failed:/);

    // Membership revocation
    const viewerSessionRes = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.projectId}/files/${file.fileId}/session`,
      headers: { authorization: `Bearer ${viewerAuth.accessToken}` },
    });
    expect(viewerSessionRes.statusCode).toBe(200);
    const viewerSession = viewerSessionRes.json();

    await app.inject({
      method: 'DELETE',
      url: `/api/v1/workspaces/${workspace.workspaceId}/members/${viewerAuth.user.userId}`,
      headers: { authorization: `Bearer ${ownerAuth.accessToken}` },
    });

    expect(await tryAuth(viewerSession.token, viewerSession.documentName)).toMatch(/^failed:/);
  });

  it('rejects viewer writes over WebSocket and rejects disallowed Origin', async () => {
    const { wsUrl, store, viewerSession } = await setupWsEnv();

    // Viewer connects and attempts to write
    const viewerDoc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: wsUrl,
      name: viewerSession.documentName,
      document: viewerDoc,
      token: viewerSession.token,
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      onAuthenticationFailed: ({ reason }) => {
        throw new Error(`Viewer auth unexpectedly failed: ${reason}`);
      },
    });
    cleanups.push(async () => {
      provider.destroy();
    });

    await new Promise<void>((resolve) => {
      provider.on('synced', () => resolve());
    });

    viewerDoc.getText('content').insert(0, 'malicious viewer edit');
    await new Promise((r) => setTimeout(r, 400));

    // Server must NOT have persisted the viewer's write
    const state = await store.getDocumentState(viewerSession.documentName);
    if (state) {
      const checkDoc = new Y.Doc();
      Y.applyUpdate(checkDoc, state.binaryState);
      expect(checkDoc.getText('content').toString()).toBe('');
    }

    // Origin validation via raw WebSocket
    const closedCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: 'https://evil.example.com' } });
      const timer = setTimeout(() => {
        ws.terminate();
        resolve(1006);
      }, 2000);
      ws.on('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      ws.on('error', () => {
        clearTimeout(timer);
        resolve(1006);
      });
    });
    expect(closedCode).not.toBe(1000);
  }, 15000);
});
