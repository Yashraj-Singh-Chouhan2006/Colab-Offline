import { Server } from '@hocuspocus/server';
import * as Y from 'yjs';

/**
 * In-memory binary Yjs state store for skeleton.
 * Production must persist native Yjs binary updates/state into PostgreSQL `yjs_document_state`
 * inside a transaction before emitting durable persistence acknowledgement (TRD §5.2 & §7.2).
 */
const binaryDocumentStore = new Map<string, Uint8Array>();

const port = Number(process.env.SYNC_PORT ?? 4001);

const server = Server.configure({
  port,
  async onAuthenticate(data) {
    // Validate token & room authorization against project_members / workspace_members (TRD §8.1).
    if (!data.token && process.env.NODE_ENV === 'production') {
      throw new Error('Unauthorized room access');
    }
    return {
      userId: data.token || 'anonymous-dev',
    };
  },
  async onLoadDocument(data) {
    const existing = binaryDocumentStore.get(data.documentName);
    if (existing) {
      Y.applyUpdate(data.document, existing);
    }
    return data.document;
  },
  async onStoreDocument(data) {
    const binaryState = Y.encodeStateAsUpdate(data.document);
    binaryDocumentStore.set(data.documentName, binaryState);
    // Durable persistence hook: emit ack / watermark only after DB commit succeeds.
  },
});

server.listen().then(() => {
  console.log(`[sync-server] Hocuspocus listening on ws://0.0.0.0:${port}`);
});
