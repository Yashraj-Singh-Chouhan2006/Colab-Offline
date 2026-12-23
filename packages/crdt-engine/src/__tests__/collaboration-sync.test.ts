import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  CollaborativeFileStatus,
  HocuspocusProviderConfig,
  HocuspocusProviderFactory,
  HocuspocusProviderLike,
  LocalAwareness,
  LocalPersistenceFactory,
  getActiveCollaborativeSessionCount,
  openCollaborativeFile,
  openProjectManifest,
} from '../index.js';

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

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

interface ConnectedProviderRecord {
  config: HocuspocusProviderConfig;
  provider: HocuspocusProviderLike;
  connectCount: number;
  destroyCount: number;
}

function createConnectedProviderFactory() {
  const providers: ConnectedProviderRecord[] = [];

  const factory: HocuspocusProviderFactory = (config) => {
    let destroyed = false;
    let isSynced = false;

    const record: ConnectedProviderRecord = {
      config,
      provider: null as unknown as HocuspocusProviderLike,
      connectCount: 0,
      destroyCount: 0,
    };

    const provider: HocuspocusProviderLike = {
      get isSynced() {
        return isSynced;
      },
      awareness: null,
      connect: () => {
        record.connectCount += 1;
        if (destroyed) return;
        config.onStatus?.({ status: 'connected' });
        config.onConnect?.();
        if (config.token) {
          config.onAuthenticated?.();
        }
        isSynced = true;
        config.onSynced?.({ state: true });
      },
      disconnect: () => {
        isSynced = false;
        config.onDisconnect?.();
      },
      destroy: () => {
        destroyed = true;
        record.destroyCount += 1;
      },
    };
    record.provider = provider;
    providers.push(record);

    // Simulate a real provider that starts connecting on construction.
    queueMicrotask(() => {
      if (!destroyed) {
        provider.connect?.();
      }
    });

    return provider;
  };

  return { factory, providers };
}

describe('@offlinemesh/crdt-engine collaboration integration', () => {
  it('does not increment pendingUpdates or clear serverAcked for remote/persistence origins', async () => {
    const persistence = createMemoryPersistenceStore();

    // Seed persisted local state; restoring it must not count as a local edit.
    const seed = new Y.Doc();
    seed.getText('content').insert(0, 'restored');
    persistence.store.set(
      'offlinemesh:project:proj-remote:file:file-remote',
      Y.encodeStateAsUpdate(seed),
    );
    seed.destroy();

    const { factory, providers } = createConnectedProviderFactory();
    const statuses: CollaborativeFileStatus[] = [];
    const handle = openCollaborativeFile({
      projectId: 'proj-remote',
      fileId: 'file-remote',
      wsUrl: 'ws://localhost:4001',
      token: 'jwt-token',
      persistenceFactory: persistence.factory,
      providerFactory: factory,
      onStatus: (status) => statuses.push(status),
    });

    await handle.whenLocalLoaded;
    await flushMicrotasks();

    expect(handle.text.toString()).toBe('restored');
    expect(handle.getStatus().pendingUpdates).toBe(0);
    expect(handle.getStatus().connectionStatus).toBe('connected');
    expect(handle.getStatus().isSynced).toBe(true);

    handle.markServerAcknowledged({ durable: true, ackedAt: '2026-01-01T00:00:00.000Z' });
    expect(handle.getStatus().serverAcked).toBe(true);
    expect(handle.getStatus().pendingUpdates).toBe(0);
    expect(handle.getStatus().syncState).toBe('fully_synced');

    const remoteDoc = new Y.Doc();
    remoteDoc.getText('content').insert(0, 'remote content');

    // Remote update applied with the active provider instance as origin.
    Y.applyUpdate(handle.doc, Y.encodeStateAsUpdate(remoteDoc), providers[0]!.provider);
    expect(handle.getStatus().pendingUpdates).toBe(0);
    expect(handle.getStatus().serverAcked).toBe(true);
    expect(handle.getStatus().syncState).toBe('fully_synced');

    // Persistence-origin updates must also be ignored.
    remoteDoc.getText('content').insert(0, 'indexeddb ');
    Y.applyUpdate(handle.doc, Y.encodeStateAsUpdate(remoteDoc), 'y-indexeddb');
    expect(handle.getStatus().pendingUpdates).toBe(0);
    expect(handle.getStatus().serverAcked).toBe(true);

    remoteDoc.getText('content').insert(0, 'persisted ');
    Y.applyUpdate(handle.doc, Y.encodeStateAsUpdate(remoteDoc), 'offlinemesh:local-persistence');
    expect(handle.getStatus().pendingUpdates).toBe(0);
    expect(handle.getStatus().serverAcked).toBe(true);
    expect(handle.getStatus().syncState).toBe('fully_synced');
    expect(handle.text.toString()).toContain('remote content');

    // A genuine local edit increments pendingUpdates and resets serverAcked.
    handle.text.insert(handle.text.length, '!');
    expect(handle.getStatus().pendingUpdates).toBe(1);
    expect(handle.getStatus().serverAcked).toBe(false);
    expect(handle.getStatus().lastStateHash).toBeUndefined();
    expect(handle.getStatus().syncState).not.toBe('fully_synced');

    // One more remote update while pending must not change pending counters.
    remoteDoc.getText('content').insert(0, 'again ');
    Y.applyUpdate(handle.doc, Y.encodeStateAsUpdate(remoteDoc), 'remote-sync');
    expect(handle.getStatus().pendingUpdates).toBe(1);
    expect(handle.getStatus().serverAcked).toBe(false);

    // Status listeners should have observed the honest non-fully-synced state.
    expect(statuses.some((s) => s.syncState === 'fully_synced')).toBe(true);

    remoteDoc.destroy();
    await handle.destroy();
  });

  it('bridges awareness two-way with exact remote deltas and cleans up listeners', async () => {
    const persistence = createMemoryPersistenceStore();
    const remoteAwareness = new LocalAwareness(9001);

    const providerFactory: HocuspocusProviderFactory = (config) => {
      let destroyed = false;
      const provider: HocuspocusProviderLike = {
        isSynced: false,
        awareness: remoteAwareness,
        connect: () => {
          if (destroyed) return;
          config.onStatus?.({ status: 'connected' });
          config.onConnect?.();
          config.onAuthenticated?.();
          config.onSynced?.({ state: true });
        },
        destroy: () => {
          destroyed = true;
        },
      };
      queueMicrotask(() => {
        if (!destroyed) provider.connect?.();
      });
      return provider;
    };

    const handle = openCollaborativeFile({
      projectId: 'proj-awareness',
      fileId: 'file-awareness',
      wsUrl: 'ws://localhost:4001',
      token: 'jwt-token',
      user: { name: 'Alice', color: '#ff0000' },
      persistenceFactory: persistence.factory,
      providerFactory,
    });

    await handle.whenLocalLoaded;
    await flushMicrotasks();

    // Local state and local changes are forwarded to the provider awareness.
    expect(remoteAwareness.getLocalState()).toMatchObject({
      user: { name: 'Alice', color: '#ff0000' },
    });
    handle.awareness.setLocalStateField('cursor', { anchor: 1, head: 2 });
    expect(remoteAwareness.getLocalState()).toMatchObject({
      cursor: { anchor: 1, head: 2 },
    });

    const deltas: unknown[] = [];
    handle.awareness.on('change', (...args: unknown[]) => {
      deltas.push(args[0]);
    });

    // Remote peer added.
    const peerInitial = {
      user: { name: 'Bob', color: '#0000ff' },
      cursor: { anchor: 5, head: 7 },
    };
    remoteAwareness.applyRemoteStates(new Map([[1234, peerInitial]]));
    expect(handle.awareness.getStates().get(1234)).toMatchObject(peerInitial);
    expect(deltas[deltas.length - 1]).toEqual({ added: [1234], updated: [], removed: [] });

    // Remote peer updated.
    const peerUpdated = {
      user: { name: 'Bob', color: '#0000ff' },
      cursor: { anchor: 0, head: 0 },
      typing: true,
    };
    remoteAwareness.applyRemoteStates(new Map([[1234, peerUpdated]]));
    expect(handle.awareness.getStates().get(1234)).toMatchObject(peerUpdated);
    expect(deltas[deltas.length - 1]).toEqual({ added: [], updated: [1234], removed: [] });

    // Remote peer removed -> cursor/presence cleared in CodeMirror-facing awareness.
    remoteAwareness.applyRemoteStates(new Map());
    expect(handle.awareness.getStates().has(1234)).toBe(false);
    expect(deltas[deltas.length - 1]).toEqual({ added: [], updated: [], removed: [1234] });

    // Local state remains intact after remote removal.
    expect(handle.awareness.getLocalState()).toMatchObject({
      user: { name: 'Alice', color: '#ff0000' },
      cursor: { anchor: 1, head: 2 },
    });

    const offSpy = vi.spyOn(remoteAwareness, 'off');
    await handle.destroy();
    expect(offSpy).toHaveBeenCalledWith('change', expect.any(Function));
    expect(offSpy).toHaveBeenCalledWith('update', expect.any(Function));
  });

  it('supports documentName override and DurablePersistAck with stateHash metadata', async () => {
    const persistence = createMemoryPersistenceStore();
    const { factory, providers } = createConnectedProviderFactory();
    const documentName = 'tenant/tenant-1/projects/proj-doc/files/file-doc';
    const handle = openCollaborativeFile({
      projectId: 'proj-doc',
      fileId: 'file-doc',
      documentName,
      wsUrl: 'ws://localhost:4001',
      token: 'jwt-token',
      persistenceFactory: persistence.factory,
      providerFactory: factory,
    });

    await handle.whenLocalLoaded;
    await flushMicrotasks();

    expect(handle.documentName).toBe(documentName);
    expect(handle.getStatus().documentName).toBe(documentName);
    expect(providers[0]!.config.name).toBe(documentName);

    handle.text.insert(0, 'local work');
    expect(handle.getStatus().syncState).not.toBe('fully_synced');

    const persistedAt = '2026-02-03T04:05:06.000Z';
    handle.markServerAcknowledged({
      documentName,
      stateHash: 'sha256:abcdef',
      persistedAt,
    });
    expect(handle.getStatus().pendingUpdates).toBe(0);
    expect(handle.getStatus().serverAcked).toBe(true);
    expect(handle.getStatus().lastStateHash).toBe('sha256:abcdef');
    expect(handle.getStatus().lastServerAckAt).toBe(persistedAt);
    expect(handle.getStatus().syncState).toBe('fully_synced');

    // A mismatched documentName ack is not allowed to mark this file synchronized.
    handle.text.insert(0, 'more ');
    handle.markServerAcknowledged({
      documentName: 'offlinemesh:project:other:file:other',
      stateHash: 'sha256:stale',
      persistedAt,
    });
    expect(handle.getStatus().pendingUpdates).toBe(1);
    expect(handle.getStatus().serverAcked).toBe(false);
    // Local edit invalidates the previously acknowledged state hash.
    expect(handle.getStatus().lastStateHash).toBeUndefined();

    // Legacy Partial<ServerAcknowledgement> remains supported.
    handle.markServerAcknowledged({
      durable: true,
      revisionId: 'rev-legacy',
      ackedAt: '2026-02-04T00:00:00.000Z',
    });
    expect(handle.getStatus().pendingUpdates).toBe(0);
    expect(handle.getStatus().serverAcked).toBe(true);
    expect(handle.getStatus().lastServerAckAt).toBe('2026-02-04T00:00:00.000Z');
    expect(handle.getStatus().syncState).toBe('fully_synced');

    await handle.destroy();
  });

  it('upgrades an offline-open session with late wsUrl/token without duplicating the Y.Doc', async () => {
    const persistence = createMemoryPersistenceStore();
    const { factory, providers } = createConnectedProviderFactory();

    const first = openCollaborativeFile({
      projectId: 'proj-late',
      fileId: 'file-late',
      persistenceFactory: persistence.factory,
    });
    await first.whenLocalLoaded;
    await flushMicrotasks();
    expect(first.getStatus().connectionStatus).toBe('disconnected');
    expect(providers).toHaveLength(0);

    const second = openCollaborativeFile({
      projectId: 'proj-late',
      fileId: 'file-late',
      wsUrl: 'ws://localhost:4001',
      token: 'jwt-late',
      persistenceFactory: persistence.factory,
      providerFactory: factory,
    });

    expect(second.doc).toBe(first.doc);
    expect(second.text).toBe(first.text);
    expect(getActiveCollaborativeSessionCount()).toBe(1);

    await flushMicrotasks();

    expect(providers).toHaveLength(1);
    expect(providers[0]!.config.url).toBe('ws://localhost:4001');
    expect(providers[0]!.config.token).toBe('jwt-late');
    expect(providers[0]!.config.name).toBe('offlinemesh:project:proj-late:file:file-late');
    expect(second.getStatus().connectionStatus).toBe('connected');
    expect(second.getStatus().isSynced).toBe(true);

    second.text.insert(0, 'shared doc');
    expect(first.text.toString()).toBe('shared doc');

    await first.destroy();
    expect(getActiveCollaborativeSessionCount()).toBe(1);
    await second.destroy();
    expect(getActiveCollaborativeSessionCount()).toBe(0);
  });

  it('pauses retries on authenticationFailed and reconnects cleanly after updateToken', async () => {
    const persistence = createMemoryPersistenceStore();
    let capturedConfig: HocuspocusProviderConfig | null = null;
    let providerInstance: HocuspocusProviderLike | null = null;
    let connectCalls = 0;
    const readConfig = (): HocuspocusProviderConfig | null => capturedConfig;
    const readProvider = (): HocuspocusProviderLike | null => providerInstance;

    const providerFactory: HocuspocusProviderFactory = (config) => {
      capturedConfig = config;
      let destroyed = false;
      let isSynced = false;

      const provider: HocuspocusProviderLike = {
        get isSynced() {
          return isSynced;
        },
        awareness: null,
        configuration: { token: config.token },
        setToken: (token) => {
          if (provider.configuration) {
            provider.configuration.token = token;
          }
        },
        connect: () => {
          if (destroyed) return;
          connectCalls += 1;
          const token = provider.configuration?.token;
          if (token !== 'good-token') {
            config.onAuthenticationFailed?.({ reason: 'token expired' });
            config.onDisconnect?.();
            return;
          }
          config.onStatus?.({ status: 'connected' });
          config.onConnect?.();
          config.onAuthenticated?.();
          isSynced = true;
          config.onSynced?.({ state: true });
        },
        destroy: () => {
          destroyed = true;
        },
      };
      providerInstance = provider;
      queueMicrotask(() => {
        if (!destroyed) provider.connect?.();
      });
      return provider;
    };

    const handle = openCollaborativeFile({
      projectId: 'proj-auth',
      fileId: 'file-auth',
      wsUrl: 'ws://localhost:4001',
      token: 'bad-token',
      persistenceFactory: persistence.factory,
      providerFactory,
      reconnectPolicy: { baseDelayMs: 5, maxDelayMs: 10, jitterRatio: 0 },
    });

    await handle.whenLocalLoaded;
    await flushMicrotasks();

    expect(handle.getStatus().authenticationError).toBe('token expired');
    expect(handle.getStatus().authenticated).toBe(false);
    expect(handle.getStatus().connectionStatus).toBe('disconnected');

    const callsAfterFailure = connectCalls;
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Retries must be paused after an explicit authentication failure.
    expect(connectCalls).toBe(callsAfterFailure);

    handle.updateToken('good-token');
    expect(handle.getStatus().authenticationError).toBeUndefined();
    expect(handle.getStatus().reconnectAttempt).toBe(0);
    expect(readConfig()?.token).toBe('good-token');
    expect(readProvider()?.configuration?.token).toBe('good-token');

    await flushMicrotasks();
    expect(connectCalls).toBe(callsAfterFailure + 1);
    expect(handle.getStatus().authenticationError).toBeUndefined();
    expect(handle.getStatus().authenticated).toBe(true);
    expect(handle.getStatus().connectionStatus).toBe('connected');
    expect(handle.getStatus().isSynced).toBe(true);

    await handle.destroy();
  });

  it('auto-acknowledges durable persistence from stateless server messages', async () => {
    const persistence = createMemoryPersistenceStore();
    const { factory, providers } = createConnectedProviderFactory();

    const handle = openCollaborativeFile({
      projectId: 'proj-stateless',
      fileId: 'file-stateless',
      wsUrl: 'ws://localhost:4001',
      token: 'jwt',
      persistenceFactory: persistence.factory,
      providerFactory: factory,
    });

    await handle.whenLocalLoaded;
    await flushMicrotasks();

    handle.text.insert(0, 'local edit');
    expect(handle.getStatus().pendingUpdates).toBe(1);
    expect(handle.getStatus().syncState).toBe('offline_pending');

    providers[0]!.config.onStateless?.({
      payload: JSON.stringify({
        documentName: handle.documentName,
        stateHash: 'sha256-xyz',
        persistedAt: '2026-12-22T09:00:00.000Z',
      }),
    });

    expect(handle.getStatus().pendingUpdates).toBe(0);
    expect(handle.getStatus().serverAcked).toBe(true);
    expect(handle.getStatus().lastStateHash).toBe('sha256-xyz');
    expect(handle.getStatus().syncState).toBe('fully_synced');

    await handle.destroy();
  });

  it('opens and persists a project manifest with openProjectManifest()', async () => {
    const persistence = createMemoryPersistenceStore();
    const m1 = openProjectManifest({
      projectId: 'proj-manifest-1',
      persistenceFactory: persistence.factory,
    });

    await m1.whenLocalLoaded;
    m1.manifest.createFile({
      fileId: 'f-env',
      path: '.env',
      actorId: 'dev-2',
    });
    await m1.destroy();

    const m2 = openProjectManifest({
      projectId: 'proj-manifest-1',
      persistenceFactory: persistence.factory,
    });
    await m2.whenLocalLoaded;
    expect(m2.manifest.listActiveFiles().map((f) => f.path)).toEqual(['.env']);
    await m2.destroy();
    expect(getActiveCollaborativeSessionCount()).toBe(0);
  });
});
