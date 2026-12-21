import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  LocalPersistenceFactory,
  HocuspocusProviderConfig,
  HocuspocusProviderFactory,
  ReconnectScheduler,
  WorkspaceManifest,
  computeReconnectDelayMs,
  deriveSyncState,
  encodeBinaryState,
  encodeDiffUpdate,
  encodeStateVector,
  getActiveCollaborativeSessionCount,
  getCollaborativeFileDocName,
  openCollaborativeFile,
} from '../index.js';

/**
 * In-memory persistence store simulating browser IndexedDB across tab reload.
 */
function createMemoryPersistenceStore() {
  const store = new Map<string, Uint8Array>();

  const factory: LocalPersistenceFactory = ({ docName, doc, onSynced }) => {
    const save = () => {
      store.set(docName, Y.encodeStateAsUpdate(doc));
    };

    const existing = store.get(docName);
    const whenSynced = Promise.resolve().then(() => {
      if (existing) {
        Y.applyUpdate(doc, existing, 'offlinemesh:local-persistence');
      }
      doc.on('update', save);
      onSynced();
      return true;
    });

    return {
      whenSynced,
      flush: async () => {
        save();
        return true;
      },
      destroy: async () => {
        save();
        doc.off('update', save);
      },
    };
  };

  return { store, factory };
}

/**
 * In-memory Hocuspocus-like relay server backed by Y.Doc for convergence & restart tests.
 */
class MockSyncServer {
  private docs = new Map<string, Uint8Array>();
  private online = true;
  private clients = new Set<{
    name: string;
    doc: Y.Doc;
    config: HocuspocusProviderConfig;
  }>();

  isOnline(): boolean {
    return this.online;
  }

  restart(): void {
    // Preserve persisted binary snapshots, drop all active client connections.
    this.online = false;
    const dropped = Array.from(this.clients);
    this.clients.clear();
    for (const c of dropped) {
      c.config.onDisconnect?.();
    }
    this.online = true;
  }

  goOffline(): void {
    this.online = false;
    const dropped = Array.from(this.clients);
    this.clients.clear();
    for (const c of dropped) {
      c.config.onDisconnect?.();
    }
  }

  goOnline(): void {
    this.online = true;
  }

  private getServerDoc(name: string): Y.Doc {
    const doc = new Y.Doc({ guid: name });
    const saved = this.docs.get(name);
    if (saved) {
      Y.applyUpdate(doc, saved);
    }
    return doc;
  }

  private syncClientWithServer(name: string, clientDoc: Y.Doc): void {
    const serverDoc = this.getServerDoc(name);
    const serverUpdate = Y.encodeStateAsUpdate(serverDoc, Y.encodeStateVector(clientDoc));
    const clientUpdate = Y.encodeStateAsUpdate(clientDoc, Y.encodeStateVector(serverDoc));
    Y.applyUpdate(clientDoc, serverUpdate, 'mock-server');
    Y.applyUpdate(serverDoc, clientUpdate, 'mock-client');
    this.docs.set(name, Y.encodeStateAsUpdate(serverDoc));
    serverDoc.destroy();
  }

  createProviderFactory(): HocuspocusProviderFactory {
    return (config) => {
      const entry = { name: config.name, doc: config.document, config };
      let destroyed = false;
      let isSynced = false;

      const onLocalUpdate = (update: Uint8Array, origin: unknown) => {
        if (destroyed || !this.online || !this.clients.has(entry)) return;
        if (origin === 'mock-server') return;
        const serverDoc = this.getServerDoc(config.name);
        Y.applyUpdate(serverDoc, update, 'mock-client');
        this.docs.set(config.name, Y.encodeStateAsUpdate(serverDoc));
        serverDoc.destroy();
        for (const peer of this.clients) {
          if (peer !== entry && peer.name === config.name) {
            Y.applyUpdate(peer.doc, update, 'mock-server');
          }
        }
      };

      const connect = () => {
        if (destroyed) return;
        if (!this.online) {
          config.onStatus?.({ status: 'disconnected' });
          config.onDisconnect?.();
          return;
        }
        config.onStatus?.({ status: 'connected' });
        config.onConnect?.();
        if (config.token) {
          config.onAuthenticated?.();
        }
        this.clients.add(entry);
        this.syncClientWithServer(config.name, config.document);
        // Also fan out server state to any other connected clients on same doc.
        for (const peer of this.clients) {
          if (peer !== entry && peer.name === config.name) {
            this.syncClientWithServer(peer.name, peer.doc);
          }
        }
        isSynced = true;
        config.onSynced?.({ state: true });
      };

      config.document.on('update', onLocalUpdate);
      queueMicrotask(connect);

      return {
        get isSynced() {
          return isSynced;
        },
        awareness: null,
        connect,
        disconnect: () => {
          this.clients.delete(entry);
          isSynced = false;
          config.onDisconnect?.();
        },
        destroy: () => {
          destroyed = true;
          this.clients.delete(entry);
          config.document.off('update', onLocalUpdate);
        },
      };
    };
  }
}

function syncPair(a: Y.Doc, b: Y.Doc): void {
  const diffAB = encodeDiffUpdate(a, encodeStateVector(b));
  const diffBA = encodeDiffUpdate(b, encodeStateVector(a));
  Y.applyUpdate(b, diffAB);
  Y.applyUpdate(a, diffBA);
}

describe('@offlinemesh/crdt-engine', () => {
  it('constructs canonical document name using projectId and fileId only', () => {
    expect(getCollaborativeFileDocName('proj-1', 'file-42')).toBe(
      'offlinemesh:project:proj-1:file:file-42',
    );
    expect(() => getCollaborativeFileDocName('', 'file-42')).toThrow();
    expect(() => getCollaborativeFileDocName('proj-1', '   ')).toThrow();
  });

  it('prevents duplicate initialization and cleans up safely on destroy', async () => {
    const persistence = createMemoryPersistenceStore();
    const h1 = openCollaborativeFile({
      projectId: 'proj-dedupe',
      fileId: 'file-1',
      persistenceFactory: persistence.factory,
    });
    const h2 = openCollaborativeFile({
      projectId: 'proj-dedupe',
      fileId: 'file-1',
      persistenceFactory: persistence.factory,
    });

    expect(h1.doc).toBe(h2.doc);
    expect(h1.text).toBe(h2.text);
    expect(h1.documentName).toBe('offlinemesh:project:proj-dedupe:file:file-1');
    expect(getActiveCollaborativeSessionCount()).toBe(1);

    h1.text.insert(0, 'hello');
    expect(h2.text.toString()).toBe('hello');

    await h1.destroy();
    await h1.destroy(); // double destroy must be safe
    expect(getActiveCollaborativeSessionCount()).toBe(1);

    await h2.destroy();
    expect(getActiveCollaborativeSessionCount()).toBe(0);
  });

  it('converges when two clients edit independently offline', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    a.getText('content').insert(0, 'line1\nline2\n');
    syncPair(a, b);

    a.getText('content').insert(6, '// A edit\n');
    b.getText('content').insert(b.getText('content').length, '// B edit\n');

    syncPair(a, b);
    expect(a.getText('content').toString()).toBe(b.getText('content').toString());
    expect(a.getText('content').toString()).toContain('// A edit');
    expect(a.getText('content').toString()).toContain('// B edit');
    a.destroy();
    b.destroy();
  });

  it.each([
    ['A-B-C', [0, 1, 2]],
    ['C-A-B', [2, 0, 1]],
  ])('converges when three clients reconnect in %s order', (_label, order) => {
    const docs = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
    docs[0].getText('content').insert(0, 'const base = true;\n');
    syncPair(docs[0], docs[1]);
    syncPair(docs[0], docs[2]);

    docs[0].getText('content').insert(docs[0].getText('content').length, 'const a = 1;\n');
    docs[1].getText('content').insert(docs[1].getText('content').length, 'const b = 2;\n');
    docs[2].getText('content').insert(docs[2].getText('content').length, 'const c = 3;\n');

    for (let i = 0; i < order.length; i += 1) {
      for (let j = 0; j < order.length; j += 1) {
        if (i !== j) {
          syncPair(docs[order[i]], docs[order[j]]);
        }
      }
    }

    const finalA = docs[0].getText('content').toString();
    expect(finalA).toBe(docs[1].getText('content').toString());
    expect(finalA).toBe(docs[2].getText('content').toString());
    expect(finalA).toContain('const a = 1;');
    expect(finalA).toContain('const b = 2;');
    expect(finalA).toContain('const c = 3;');
    docs.forEach((d) => d.destroy());
  });

  it('handles same-file concurrent edits without losing either edit', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    a.getText('content').insert(0, 'fn() {}');
    syncPair(a, b);

    a.getText('content').insert(3, 'a');
    b.getText('content').insert(3, 'b');

    syncPair(a, b);
    expect(a.getText('content').toString()).toBe(b.getText('content').toString());
    expect(a.getText('content').toString()).toContain('a');
    expect(a.getText('content').toString()).toContain('b');
    a.destroy();
    b.destroy();
  });

  it('restores local persistence BEFORE starting remote sync (browser reload)', async () => {
    const persistence = createMemoryPersistenceStore();
    const order: string[] = [];

    const first = openCollaborativeFile({
      projectId: 'proj-reload',
      fileId: 'file-reload',
      persistenceFactory: persistence.factory,
    });
    await first.whenLocalLoaded;
    first.text.insert(0, 'export const saved = 42;');
    await first.destroy();

    const second = openCollaborativeFile({
      projectId: 'proj-reload',
      fileId: 'file-reload',
      wsUrl: 'ws://localhost:4001',
      token: 'jwt-test-token',
      persistenceFactory: (opts) =>
        persistence.factory({
          ...opts,
          onSynced: () => {
            order.push('local-restored');
            opts.onSynced();
          },
        }),
      providerFactory: (cfg) => {
        order.push(`remote-start:${cfg.name}:${cfg.document.getText('content').toString()}`);
        return {
          isSynced: false,
          awareness: null,
          destroy: () => {},
        };
      },
    });

    await second.whenLocalLoaded;
    await Promise.resolve();

    expect(order[0]).toBe('local-restored');
    expect(order[1]).toBe(
      'remote-start:offlinemesh:project:proj-reload:file:file-reload:export const saved = 42;',
    );
    await second.destroy();
  });

  it('preserves edits during network disconnect and converges after server restart', async () => {
    const server = new MockSyncServer();
    const p1 = createMemoryPersistenceStore();

    const client = openCollaborativeFile({
      projectId: 'proj-net',
      fileId: 'file-net',
      wsUrl: 'ws://localhost:4001',
      token: 'jwt-token',
      persistenceFactory: p1.factory,
      providerFactory: server.createProviderFactory(),
      reconnectPolicy: { baseDelayMs: 100, maxDelayMs: 200, jitterRatio: 0 },
    });

    await client.whenLocalLoaded;
    await new Promise((r) => setTimeout(r, 20));
    expect(client.getStatus().connectionStatus).toBe('connected');

    client.text.insert(0, 'initial');
    server.goOffline();
    expect(client.getStatus().connectionStatus).toBe('disconnected');

    // Edit while offline
    client.text.insert(7, ' + offline');
    expect(client.getStatus().pendingUpdates).toBeGreaterThan(0);

    // Server restarts and comes back online
    server.restart();
    await new Promise((r) => setTimeout(r, 150));

    expect(client.getStatus().connectionStatus).toBe('connected');
    expect(client.text.toString()).toBe('initial + offline');

    // Verify server did NOT silently lose state and honest ack gate works
    expect(client.getStatus().syncState).not.toBe('fully_synced');
    client.markServerAcknowledged({ durable: true, revisionId: 'rev-1' });
    expect(client.getStatus().syncState).toBe('fully_synced');

    await client.destroy();
  });

  it('is idempotent under duplicate update delivery', () => {
    const source = new Y.Doc();
    const target = new Y.Doc();
    source.getText('content').insert(0, 'export const idempotent = true;');
    const update = encodeBinaryState(source);

    Y.applyUpdate(target, update);
    Y.applyUpdate(target, update);
    Y.applyUpdate(target, update);

    expect(target.getText('content').toString()).toBe('export const idempotent = true;');
    source.destroy();
    target.destroy();
  });

  it('never treats rename as a new file identity in WorkspaceManifest', () => {
    const manifest = new WorkspaceManifest('proj-rename');
    manifest.createFile({ fileId: 'f-1', path: 'src/old.ts', actorId: 'user-1' });
    const docNameBefore = getCollaborativeFileDocName('proj-rename', 'f-1');

    manifest.renameFile('f-1', 'src/new.ts', 'user-1');
    const active = manifest.listActiveFiles();
    expect(active).toHaveLength(1);
    expect(active[0]?.fileId).toBe('f-1');
    expect(active[0]?.path).toBe('src/new.ts');
    expect(getCollaborativeFileDocName('proj-rename', active[0]!.fileId)).toBe(docNameBefore);
  });

  it('computes bounded exponential backoff with jitter and cancels cleanly', () => {
    const d0 = computeReconnectDelayMs(0, { baseDelayMs: 500, maxDelayMs: 5000, jitterRatio: 0.2 });
    const d1 = computeReconnectDelayMs(1, { baseDelayMs: 500, maxDelayMs: 5000, jitterRatio: 0.2 });
    const d10 = computeReconnectDelayMs(10, { baseDelayMs: 500, maxDelayMs: 5000, jitterRatio: 0 });
    expect(d0).toBeGreaterThanOrEqual(400);
    expect(d0).toBeLessThanOrEqual(600);
    expect(d1).toBeGreaterThanOrEqual(800);
    expect(d1).toBeLessThanOrEqual(1200);
    expect(d10).toBe(5000);

    vi.useFakeTimers();
    try {
      const scheduler = new ReconnectScheduler({ baseDelayMs: 200, jitterRatio: 0, maxAttempts: 2 });
      const cb = vi.fn();
      expect(scheduler.schedule(cb)).toBe(200);
      expect(scheduler.hasPendingRetry()).toBe(true);
      scheduler.cancel();
      vi.advanceTimersByTime(5000);
      expect(cb).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('honestly derives syncState and triggers revision snapshot hook', async () => {
    expect(
      deriveSyncState({
        isOnline: true,
        hasLocalError: false,
        hasUnresolvedConflicts: false,
        localPersisted: true,
        pendingUpdates: 0,
        isSyncing: false,
        serverAcked: false,
      }),
    ).toBe('local_saved');

    expect(
      deriveSyncState({
        isOnline: true,
        hasLocalError: false,
        hasUnresolvedConflicts: false,
        localPersisted: true,
        pendingUpdates: 0,
        isSyncing: false,
        serverAcked: true,
      }),
    ).toBe('fully_synced');

    const snapshots: number[] = [];
    const persistence = createMemoryPersistenceStore();
    const handle = openCollaborativeFile({
      projectId: 'proj-snap',
      fileId: 'file-snap',
      persistenceFactory: persistence.factory,
      onRevisionSnapshot: (snap) => snapshots.push(snap.textLength),
    });
    await handle.whenLocalLoaded;
    handle.text.insert(0, 'abc');
    expect(snapshots).toContain(3);
    const manual = handle.captureSnapshot();
    expect(manual.textLength).toBe(3);
    await handle.destroy();
  });

  it('measures incremental delta payload size and sync latency across large documents', () => {
    const sizes = [1_000, 10_000, 100_000];
    for (const size of sizes) {
      const docA = new Y.Doc();
      const docB = new Y.Doc();
      const seed = 'x'.repeat(size);

      const tPersistStart = performance.now();
      docA.getText('content').insert(0, seed);
      const fullPayload = encodeBinaryState(docA);
      Y.applyUpdate(docB, fullPayload);
      const tPersistEnd = performance.now();

      // Single small edit after initial sync
      const tSyncStart = performance.now();
      docA.getText('content').insert(size, '// small edit');
      const deltaPayload = encodeDiffUpdate(docA, encodeStateVector(docB));
      Y.applyUpdate(docB, deltaPayload);
      const tSyncEnd = performance.now();

      expect(docB.getText('content').length).toBe(size + '// small edit'.length);
      expect(deltaPayload.byteLength).toBeLessThan(fullPayload.byteLength);
      expect(deltaPayload.byteLength).toBeLessThan(200);
      expect(tPersistEnd - tPersistStart).toBeLessThan(500);
      expect(tSyncEnd - tSyncStart).toBeLessThan(100);

      docA.destroy();
      docB.destroy();
    }
  });
});
