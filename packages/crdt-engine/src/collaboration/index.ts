import * as Y from 'yjs';
import { FileId, ProjectId, SyncState } from '@offlinemesh/contracts';
import {
  RevisionSnapshot,
  captureRevisionSnapshot,
  createFileDoc,
  getCollaborativeFileDocName,
  getFileText,
} from '../document/index.js';
import {
  CollaborativeAwareness,
  ConnectionStatus,
  LocalAwareness,
  ReconnectPolicyOptions,
  ReconnectScheduler,
  deriveSyncState,
} from '../synchronization/index.js';

export type TokenProvider = string | (() => string | Promise<string>);

export interface HocuspocusProviderConfig {
  url: string;
  name: string;
  document: Y.Doc;
  token?: TokenProvider;
  onStatus?: (data: { status: ConnectionStatus }) => void;
  onConnect?: () => void;
  onDisconnect?: (data?: { event?: unknown }) => void;
  onSynced?: (data: { state: boolean }) => void;
  onAuthenticated?: () => void;
  onAuthenticationFailed?: (data: { reason?: string }) => void;
  onAwarenessUpdate?: (data: { states: unknown }) => void;
}

/**
 * Subset of `@hocuspocus/provider` v2.15 `HocuspocusProvider` API used by OfflineMesh.
 */
export interface HocuspocusProviderLike {
  readonly isSynced: boolean;
  readonly awareness: CollaborativeAwareness | null;
  connect?: () => void;
  disconnect?: () => void;
  setAwarenessField?: (field: string, value: unknown) => void;
  destroy: () => void;
}

export type HocuspocusProviderFactory = (
  config: HocuspocusProviderConfig,
) => HocuspocusProviderLike | Promise<HocuspocusProviderLike>;

export interface LocalPersistenceHandle {
  whenSynced: Promise<boolean>;
  flush?: () => Promise<boolean>;
  destroy: () => Promise<void>;
}

export interface LocalPersistenceFactoryOptions {
  docName: string;
  doc: Y.Doc;
  onSynced: () => void;
  onError: (error: unknown, isQuotaError: boolean) => void;
}

export type LocalPersistenceFactory = (
  options: LocalPersistenceFactoryOptions,
) => LocalPersistenceHandle;

export interface ServerAcknowledgement {
  revisionId?: string;
  ackedAt: string;
  durable: boolean;
}

export interface CollaborativeFileStatus {
  documentName: string;
  projectId: ProjectId;
  fileId: FileId;
  connectionStatus: ConnectionStatus;
  syncState: SyncState;
  localLoaded: boolean;
  localPersisted: boolean;
  localError: boolean;
  quotaError: boolean;
  localErrorMessage?: string;
  authenticated: boolean;
  authenticationError?: string;
  isSynced: boolean;
  serverAcked: boolean;
  pendingUpdates: number;
  reconnectAttempt: number;
  lastServerAckAt?: string;
  lastSyncedAt?: string;
}

export interface CollaborativeUserPresence {
  id?: string;
  name: string;
  color: string;
}

export interface OpenCollaborativeFileOptions {
  projectId: ProjectId;
  fileId: FileId;
  wsUrl?: string;
  token?: TokenProvider;
  onStatus?: (status: CollaborativeFileStatus) => void;
  /** Optional user presence metadata published through Awareness. */
  user?: CollaborativeUserPresence;
  /** Optional reconnection backoff configuration. */
  reconnectPolicy?: ReconnectPolicyOptions;
  /** Optional revision snapshot hook for Developer 4 (Conflict Engine & Recovery). */
  onRevisionSnapshot?: (snapshot: RevisionSnapshot) => void;
  /**
   * Optional persistence adapter factory (e.g. `@offlinemesh/offline-storage`'s
   * `attachIndexedDBPersistence`). When omitted, safely loads `y-indexeddb` dynamically
   * if IndexedDB is available.
   */
  persistenceFactory?: LocalPersistenceFactory;
  /**
   * Optional Hocuspocus Provider factory. When omitted and `wsUrl` is provided,
   * dynamically imports `@hocuspocus/provider` when installed in the workspace.
   */
  providerFactory?: HocuspocusProviderFactory;
}

export interface CollaborativeFileHandle {
  readonly documentName: string;
  readonly doc: Y.Doc;
  readonly text: Y.Text;
  readonly awareness: CollaborativeAwareness;
  /** Resolves once local state restoration has completed (or safely failed). */
  readonly whenLocalLoaded: Promise<boolean>;
  getStatus: () => CollaborativeFileStatus;
  /** Captures an immutable revision snapshot for conflict analysis / checkpoints. */
  captureSnapshot: () => RevisionSnapshot;
  /**
   * Records an explicit durable backend acknowledgement.
   * Only calling this (with `durable: true`) allows `syncState` to become `fully_synced`.
   */
  markServerAcknowledged: (ack?: Partial<ServerAcknowledgement>) => void;
  destroy: () => Promise<void>;
}

const LOCAL_PERSISTENCE_ORIGIN = 'offlinemesh:local-persistence';

interface InternalSession {
  documentName: string;
  doc: Y.Doc;
  text: Y.Text;
  awareness: LocalAwareness;
  refCount: number;
  destroyed: boolean;
  status: CollaborativeFileStatus;
  listeners: Set<(status: CollaborativeFileStatus) => void>;
  snapshotListeners: Set<(snapshot: RevisionSnapshot) => void>;
  persistence: LocalPersistenceHandle | null;
  provider: HocuspocusProviderLike | null;
  providerAwarenessUnsub: (() => void) | null;
  reconnectScheduler: ReconnectScheduler;
  whenLocalLoaded: Promise<boolean>;
  updateHandler: (update: Uint8Array, origin: unknown) => void;
  destroyPromise: Promise<void> | null;
  wsUrl?: string;
  token?: TokenProvider;
  user?: CollaborativeUserPresence;
  providerFactory?: HocuspocusProviderFactory;
}

const activeSessions = new Map<string, InternalSession>();

/**
 * Dynamically imports `@hocuspocus/provider` when installed in the workspace.
 * Never fakes a connection when the package is unavailable.
 */
async function defaultHocuspocusProviderFactory(
  config: HocuspocusProviderConfig,
): Promise<HocuspocusProviderLike> {
  const pkgName = '@hocuspocus/provider';
  const mod = (await import(/* @vite-ignore */ pkgName)) as {
    HocuspocusProvider?: new (cfg: HocuspocusProviderConfig) => HocuspocusProviderLike;
  };
  if (typeof mod.HocuspocusProvider !== 'function') {
    throw new Error('Installed @hocuspocus/provider does not export HocuspocusProvider');
  }
  return new mod.HocuspocusProvider(config);
}

/**
 * Safely creates a `y-indexeddb` persistence handle when IndexedDB exists.
 * Avoids throwing or causing unhandled rejections in non-browser runtimes.
 */
function createDefaultLocalPersistence(
  options: LocalPersistenceFactoryOptions,
): LocalPersistenceHandle {
  const hasIdb =
    typeof globalThis !== 'undefined' &&
    'indexedDB' in globalThis &&
    globalThis.indexedDB != null;

  if (!hasIdb) {
    options.onError(new Error(`IndexedDB unavailable for "${options.docName}"`), false);
    return {
      whenSynced: Promise.resolve(false),
      destroy: async () => {},
    };
  }

  let inner: {
    on: (ev: string, fn: () => void) => void;
    off: (ev: string, fn: () => void) => void;
    destroy: () => Promise<void>;
    _db?: Promise<unknown>;
  } | null = null;
  let destroyed = false;
  let synced = false;
  let resolveSynced: (ok: boolean) => void = () => {};

  const whenSynced = new Promise<boolean>((resolve) => {
    resolveSynced = resolve;
  });

  const handleSynced = (): void => {
    if (destroyed) return;
    synced = true;
    options.onSynced();
    resolveSynced(true);
  };

  void (async () => {
    try {
      const idbPkg = 'y-indexeddb';
      const mod = (await import(/* @vite-ignore */ idbPkg)) as {
        IndexeddbPersistence?: new (name: string, doc: Y.Doc) => NonNullable<typeof inner>;
      };
      if (destroyed) {
        resolveSynced(false);
        return;
      }
      if (typeof mod.IndexeddbPersistence !== 'function') {
        options.onError(new Error('Installed y-indexeddb does not export IndexeddbPersistence'), false);
        resolveSynced(false);
        return;
      }
      inner = new mod.IndexeddbPersistence(options.docName, options.doc);
      inner.on('synced', handleSynced);
      if (inner._db && typeof inner._db.catch === 'function') {
        inner._db.catch((err: unknown) => {
          if (destroyed) return;
          const isQuota = isQuotaError(err);
          options.onError(err, isQuota);
          resolveSynced(false);
        });
      }
    } catch (err) {
      if (!destroyed) {
        options.onError(err, isQuotaError(err));
      }
      resolveSynced(false);
    }
  })();

  return {
    whenSynced,
    destroy: async () => {
      if (destroyed) return;
      destroyed = true;
      if (inner) {
        inner.off('synced', handleSynced);
        try {
          await inner.destroy();
        } catch {
          // Ignore teardown error during unload.
        }
      }
      resolveSynced(synced);
    },
  };
}

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
  if (candidate.name === 'QuotaExceededError' || candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
    return true;
  }
  if (candidate.code === 22 || candidate.code === 1014) {
    return true;
  }
  return typeof candidate.message === 'string' && /quota/i.test(candidate.message);
}

function recomputeAndEmitStatus(session: InternalSession): void {
  const s = session.status;
  s.syncState = deriveSyncState({
    isOnline: s.connectionStatus === 'connected',
    hasLocalError: s.localError,
    hasUnresolvedConflicts: false,
    localPersisted: s.localPersisted,
    pendingUpdates: s.pendingUpdates,
    isSyncing: s.connectionStatus === 'connecting' || (s.connectionStatus === 'connected' && !s.isSynced),
    serverAcked: s.serverAcked,
  });

  const snapshot = { ...s };
  session.listeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Never let subscriber errors break sync lifecycle.
    }
  });
}

function bridgeProviderAwareness(
  session: InternalSession,
  remoteAwareness: CollaborativeAwareness,
): void {
  if (session.providerAwarenessUnsub) {
    session.providerAwarenessUnsub();
    session.providerAwarenessUnsub = null;
  }

  const syncFromRemote = (): void => {
    const localState = remoteAwareness.getLocalState();
    if (localState) {
      session.awareness.setLocalState(localState);
    }
  };

  const handler = (): void => {
    syncFromRemote();
  };

  remoteAwareness.on('change', handler);
  session.providerAwarenessUnsub = () => {
    remoteAwareness.off('change', handler);
  };
}

function startRemoteSync(session: InternalSession): void {
  if (session.destroyed || !session.wsUrl) return;
  if (session.provider) return;

  const factory = session.providerFactory ?? defaultHocuspocusProviderFactory;
  session.status.connectionStatus = 'connecting';
  recomputeAndEmitStatus(session);

  void Promise.resolve()
    .then(() =>
      factory({
        url: session.wsUrl as string,
        name: session.documentName,
        document: session.doc,
        token: session.token,
        onStatus: ({ status }) => {
          if (session.destroyed) return;
          session.status.connectionStatus = status;
          recomputeAndEmitStatus(session);
        },
        onConnect: () => {
          if (session.destroyed) return;
          session.status.connectionStatus = 'connected';
          session.status.reconnectAttempt = 0;
          session.reconnectScheduler.reset();
          recomputeAndEmitStatus(session);
        },
        onAuthenticated: () => {
          if (session.destroyed) return;
          session.status.authenticated = true;
          session.status.authenticationError = undefined;
          recomputeAndEmitStatus(session);
        },
        onAuthenticationFailed: ({ reason }) => {
          if (session.destroyed) return;
          session.status.authenticated = false;
          session.status.authenticationError = reason ?? 'Authentication failed';
          session.status.connectionStatus = 'disconnected';
          recomputeAndEmitStatus(session);
        },
        onSynced: ({ state }) => {
          if (session.destroyed) return;
          session.status.isSynced = state;
          if (state) {
            session.status.lastSyncedAt = new Date().toISOString();
            // Do NOT set serverAcked = true purely on client sync event;
            // durable persistence requires explicit server ack.
          }
          recomputeAndEmitStatus(session);
        },
        onDisconnect: () => {
          if (session.destroyed) return;
          session.status.connectionStatus = 'disconnected';
          session.status.isSynced = false;
          recomputeAndEmitStatus(session);
          scheduleReconnect(session);
        },
      }),
    )
    .then((provider) => {
      if (session.destroyed) {
        provider.destroy();
        return;
      }
      session.provider = provider;
      if (provider.awareness) {
        bridgeProviderAwareness(session, provider.awareness);
      }
      if (session.user && provider.setAwarenessField) {
        provider.setAwarenessField('user', session.user);
      }
    })
    .catch(() => {
      if (session.destroyed) return;
      session.status.connectionStatus = 'disconnected';
      session.status.isSynced = false;
      recomputeAndEmitStatus(session);
      scheduleReconnect(session);
    });
}

function scheduleReconnect(session: InternalSession): void {
  if (session.destroyed || !session.wsUrl) return;
  if (session.reconnectScheduler.hasPendingRetry()) return;
  if (session.status.authenticationError) {
    // Do not spin-retry on explicit auth rejection until caller provides fresh token.
    return;
  }

  const delay = session.reconnectScheduler.schedule(() => {
    if (session.destroyed) return;
    if (session.provider && typeof session.provider.connect === 'function') {
      session.status.connectionStatus = 'connecting';
      recomputeAndEmitStatus(session);
      try {
        session.provider.connect();
      } catch {
        scheduleReconnect(session);
      }
    } else {
      startRemoteSync(session);
    }
  });

  if (delay !== null) {
    session.status.reconnectAttempt = session.reconnectScheduler.getAttempt();
    recomputeAndEmitStatus(session);
  }
}

async function teardownSession(session: InternalSession): Promise<void> {
  if (session.destroyPromise) return session.destroyPromise;
  session.destroyed = true;
  session.reconnectScheduler.cancel();
  session.doc.off('update', session.updateHandler);

  session.destroyPromise = (async () => {
    if (session.providerAwarenessUnsub) {
      session.providerAwarenessUnsub();
      session.providerAwarenessUnsub = null;
    }

    if (session.provider) {
      try {
        session.provider.destroy();
      } catch {
        // Ignore provider teardown error.
      }
      session.provider = null;
    }

    if (session.persistence) {
      try {
        if (session.persistence.flush) {
          await session.persistence.flush();
        }
        await session.persistence.destroy();
      } catch {
        // Preserve error-free teardown.
      }
      session.persistence = null;
    }

    session.awareness.destroy();
    session.listeners.clear();
    session.snapshotListeners.clear();
    activeSessions.delete(session.documentName);
    session.doc.destroy();
  })();

  return session.destroyPromise;
}

/**
 * Public Developer 2 API for opening a single offline-first collaborative source file.
 *
 * Guarantees:
 * - Document name is `offlinemesh:project:{projectId}:file:{fileId}` (never file paths).
 * - Deduplicates initialization when called multiple times for the same file.
 * - Restores local IndexedDB state before initiating remote Hocuspocus sync.
 * - Preserves unsynchronized local edits across disconnects and persistence failures.
 * - Never reports `fully_synced` until durable server acknowledgement is recorded.
 */
export function openCollaborativeFile(
  options: OpenCollaborativeFileOptions,
): CollaborativeFileHandle {
  const documentName = getCollaborativeFileDocName(options.projectId, options.fileId);

  let session = activeSessions.get(documentName);
  if (!session) {
    const doc = createFileDoc(options.fileId, documentName);
    const text = getFileText(doc);
    const awareness = new LocalAwareness(doc.clientID);

    const status: CollaborativeFileStatus = {
      documentName,
      projectId: options.projectId,
      fileId: options.fileId,
      connectionStatus: 'disconnected',
      syncState: 'local_saved',
      localLoaded: false,
      localPersisted: false,
      localError: false,
      quotaError: false,
      authenticated: false,
      isSynced: false,
      serverAcked: false,
      pendingUpdates: 0,
      reconnectAttempt: 0,
    };

    const reconnectScheduler = new ReconnectScheduler(options.reconnectPolicy);

    const updateHandler = (_update: Uint8Array, origin: unknown): void => {
      if (session?.destroyed) return;
      if (origin === LOCAL_PERSISTENCE_ORIGIN) return;
      if (!session) return;
      session.status.pendingUpdates += 1;
      session.status.serverAcked = false;
      recomputeAndEmitStatus(session);

      if (session.snapshotListeners.size > 0) {
        const snapshot = captureRevisionSnapshot({
          documentName,
          projectId: options.projectId,
          fileId: options.fileId,
          doc,
        });
        session.snapshotListeners.forEach((cb) => {
          try {
            cb(snapshot);
          } catch {
            // Never let snapshot observer failures interrupt editing.
          }
        });
      }
    };

    session = {
      documentName,
      doc,
      text,
      awareness,
      refCount: 0,
      destroyed: false,
      status,
      listeners: new Set(),
      snapshotListeners: new Set(),
      persistence: null,
      provider: null,
      providerAwarenessUnsub: null,
      reconnectScheduler,
      whenLocalLoaded: Promise.resolve(false),
      updateHandler,
      destroyPromise: null,
      wsUrl: options.wsUrl,
      token: options.token,
      user: options.user,
      providerFactory: options.providerFactory,
    };

    doc.on('update', updateHandler);
    activeSessions.set(documentName, session);

    if (options.user) {
      awareness.setLocalStateField('user', options.user);
    }

    const persistenceFactory = options.persistenceFactory ?? createDefaultLocalPersistence;
    const currentSession = session;

    const persistence = persistenceFactory({
      docName: documentName,
      doc,
      onSynced: () => {
        if (currentSession.destroyed) return;
        currentSession.status.localLoaded = true;
        currentSession.status.localPersisted = true;
        currentSession.status.localError = false;
        currentSession.status.quotaError = false;
        currentSession.status.localErrorMessage = undefined;
        recomputeAndEmitStatus(currentSession);
      },
      onError: (err, isQuota) => {
        if (currentSession.destroyed) return;
        currentSession.status.localLoaded = true;
        currentSession.status.localError = true;
        currentSession.status.quotaError = isQuota;
        currentSession.status.localErrorMessage =
          err instanceof Error ? err.message : String(err);
        recomputeAndEmitStatus(currentSession);
      },
    });
    session.persistence = persistence;

    // Restore local persistence FIRST before starting remote synchronization.
    session.whenLocalLoaded = persistence.whenSynced
      .catch(() => false)
      .then((ok) => {
        if (currentSession.destroyed) return false;
        if (!currentSession.status.localLoaded) {
          currentSession.status.localLoaded = true;
          if (ok) {
            currentSession.status.localPersisted = true;
          }
          recomputeAndEmitStatus(currentSession);
        }
        startRemoteSync(currentSession);
        return ok;
      });
  }

  session.refCount += 1;

  const statusListener = options.onStatus;
  if (statusListener) {
    session.listeners.add(statusListener);
    statusListener({ ...session.status });
  }

  const snapshotListener = options.onRevisionSnapshot;
  if (snapshotListener) {
    session.snapshotListeners.add(snapshotListener);
  }

  // Track single release per returned handle so calling destroy() twice is safe.
  let released = false;
  const boundSession = session;

  return {
    documentName: boundSession.documentName,
    doc: boundSession.doc,
    text: boundSession.text,
    awareness: boundSession.awareness,
    whenLocalLoaded: boundSession.whenLocalLoaded,
    getStatus: () => ({ ...boundSession.status }),
    captureSnapshot: () =>
      captureRevisionSnapshot({
        documentName: boundSession.documentName,
        projectId: options.projectId,
        fileId: options.fileId,
        doc: boundSession.doc,
      }),
    markServerAcknowledged: (ack) => {
      if (boundSession.destroyed) return;
      const durable = ack?.durable ?? true;
      if (!durable) return;
      boundSession.status.pendingUpdates = 0;
      boundSession.status.serverAcked = true;
      boundSession.status.lastServerAckAt = ack?.ackedAt ?? new Date().toISOString();
      recomputeAndEmitStatus(boundSession);
    },
    destroy: async () => {
      if (released) return;
      released = true;
      if (statusListener) {
        boundSession.listeners.delete(statusListener);
      }
      if (snapshotListener) {
        boundSession.snapshotListeners.delete(snapshotListener);
      }
      boundSession.refCount -= 1;
      if (boundSession.refCount <= 0) {
        await teardownSession(boundSession);
      }
    },
  };
}

/**
 * Returns the number of currently open collaborative file sessions.
 * Useful for diagnostics and leak checks in tests.
 */
export function getActiveCollaborativeSessionCount(): number {
  return activeSessions.size;
}
