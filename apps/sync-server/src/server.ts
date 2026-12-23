import crypto from 'node:crypto';
import { Hocuspocus } from '@hocuspocus/server';
import { jwtVerify } from 'jose';
import * as Y from 'yjs';
import { DurablePersistAck, WorkspaceRole, canEdit } from '@offlinemesh/contracts';

export interface SyncPersistenceStore {
  loadBinaryState(docName: string): Promise<Uint8Array | null>;
  saveBinaryState(docName: string, binaryState: Uint8Array): Promise<{ stateHash: string; updatedAt: string }>;
  authorizeRoom(params: {
    userId: string;
    documentName: string;
    tokenVersion?: number;
  }): Promise<{ allowed: boolean; role: WorkspaceRole | null }>;
  healthCheck(): Promise<boolean>;
}

export interface SyncServerOptions {
  port: number;
  jwtSecret: string;
  store: SyncPersistenceStore;
  allowedOrigins?: string[];
  maxConnections?: number;
  maxMessageBytes?: number;
  allowUnauthenticatedDev?: boolean;
  onDurablePersist?: (ack: DurablePersistAck) => void;
}

export interface SyncMetrics {
  activeRooms: number;
  connectionsTotal: number;
  authFailuresTotal: number;
  persistenceFailuresTotal: number;
  lastPersistMs: number;
  lastLoadMs: number;
}

export function createSyncServer(options: SyncServerOptions) {
  const {
    port,
    jwtSecret,
    store,
    allowedOrigins = ['http://localhost:5173', 'http://127.0.0.1:5173'],
    maxConnections = 500,
    maxMessageBytes = 2_097_152, // 2 MB WebSocket payload limit
    allowUnauthenticatedDev = false,
    onDurablePersist,
  } = options;

  const secretKey = new TextEncoder().encode(jwtSecret);
  const metrics: SyncMetrics = {
    activeRooms: 0,
    connectionsTotal: 0,
    authFailuresTotal: 0,
    persistenceFailuresTotal: 0,
    lastPersistMs: 0,
    lastLoadMs: 0,
  };

  let activeConnections = 0;

  const server = new Hocuspocus({
    port,
    debounce: 200,
    maxDebounce: 1000,
    async onRequest({ request, response }) {
      if (request.url === '/health') {
        const dbOk = await store.healthCheck();
        response.writeHead(dbOk ? 200 : 503, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            status: dbOk ? 'ok' : 'degraded',
            service: 'sync-server',
            database: dbOk ? 'up' : 'down',
            activeRooms: server.getDocumentsCount(),
            connections: activeConnections,
          }),
        );
        throw null; // Signal Hocuspocus that response was handled
      }
      if (request.url === '/metrics') {
        metrics.activeRooms = server.getDocumentsCount();
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ...metrics, activeConnections }));
        throw null;
      }
    },
    async onConnect(data) {
      const origin = data.requestHeaders.origin;
      if (origin && allowedOrigins.length > 0 && !allowedOrigins.includes(origin)) {
        metrics.authFailuresTotal += 1;
        throw new Error('Origin not allowed');
      }
      if (activeConnections >= maxConnections) {
        throw new Error('Connection limit exceeded');
      }
      activeConnections += 1;
      metrics.connectionsTotal += 1;
    },
    async onDisconnect() {
      activeConnections = Math.max(0, activeConnections - 1);
    },
    async beforeHandleMessage(data) {
      if (data.update && data.update.byteLength > maxMessageBytes) {
        throw new Error('WebSocket payload size limit exceeded');
      }
    },
    async onAuthenticate(data) {
      if (!data.token) {
        if (allowUnauthenticatedDev) {
          data.connection.readOnly = false;
          return { userId: 'dev-guest', role: 'editor' as WorkspaceRole };
        }
        metrics.authFailuresTotal += 1;
        throw new Error('Missing authentication token');
      }
      let userId: string;
      let tokenDocName: string | undefined;
      let tokenVersion: number | undefined;
      try {
        const { payload } = await jwtVerify(data.token, secretKey);
        if (!payload.sub) {
          throw new Error('Missing subject');
        }
        userId = payload.sub;
        tokenDocName = typeof payload.documentName === 'string' ? payload.documentName : undefined;
        tokenVersion = typeof payload.tokenVersion === 'number' ? payload.tokenVersion : undefined;
      } catch {
        metrics.authFailuresTotal += 1;
        throw new Error('Invalid or expired token');
      }

      if (tokenDocName && tokenDocName !== data.documentName) {
        metrics.authFailuresTotal += 1;
        throw new Error('Token not scoped to requested document');
      }

      const authz = await store.authorizeRoom({
        userId,
        documentName: data.documentName,
        tokenVersion,
      });

      if (!authz.allowed || !authz.role) {
        metrics.authFailuresTotal += 1;
        throw new Error('Unauthorized room access');
      }

      // Enforce read-only mode for VIEWER role (Phase 4)
      data.connection.readOnly = !canEdit(authz.role);

      return {
        userId,
        role: authz.role,
      };
    },
    async onLoadDocument(data) {
      const start = performance.now();
      const existing = await store.loadBinaryState(data.documentName);
      if (existing && existing.byteLength > 0) {
        Y.applyUpdate(data.document, existing);
      }
      metrics.lastLoadMs = Math.round(performance.now() - start);
      return data.document;
    },
    async onStoreDocument(data) {
      const start = performance.now();
      try {
        const binaryState = Y.encodeStateAsUpdate(data.document);
        const saved = await store.saveBinaryState(data.documentName, binaryState);
        metrics.lastPersistMs = Math.round(performance.now() - start);

        const ack: DurablePersistAck = {
          documentName: data.documentName,
          stateHash: saved.stateHash || crypto.createHash('sha256').update(binaryState).digest('hex'),
          persistedAt: saved.updatedAt,
        };
        if (typeof (data.document as { broadcastStateless?: unknown }).broadcastStateless === 'function') {
          data.document.broadcastStateless(JSON.stringify({ type: 'durable_ack', ...ack }));
        }
        onDurablePersist?.(ack);
      } catch (err) {
        metrics.persistenceFailuresTotal += 1;
        throw err;
      }
    },
  });

  return { server, metrics };
}
