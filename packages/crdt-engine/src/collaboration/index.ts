import * as Y from 'yjs';
import { DurablePersistAck, FileId, ProjectId, SyncState } from '@offlinemesh/contracts';
import {
  RevisionSnapshot,
  captureRevisionSnapshot,
  createFileDoc,
  getCollaborativeFileDocName,
  getFileText,
} from '../document/index.js';
import { WorkspaceManifest } from '../manifest/index.js';
import {
  CollaborativeAwareness,
  ConnectionStatus,
  LocalAwareness,
  ReconnectPolicyOptions,
  ReconnectScheduler,
  areAwarenessStatesEqual,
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
  onStateless?: (data: { payload: string }) => void;
}

/**
 * Subset of `@hocuspocus/provider` v2.15 `HocuspocusProvider` API used by OfflineMesh.
 */
export interface HocuspocusProviderLike {
  readonly isSynced: boolean;
  readonly awareness: CollaborativeAwareness | null;
  /** Mutable provider configuration exposed by `@hocuspocus/provider` (and test doubles). */
  configuration?: { token?: TokenProvider; [key: string]: unknown };
  connect?: () => void;
  disconnect?: () => void;
  setToken?: (token: TokenProvider) => void;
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
  lastStateHash?: string;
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
  /**
   * Optional authoritative document name from `FileSessionResponse` (Contract Freeze v1.1).
   * Falls back to `getCollaborativeFileDocName(projectId, fileId)` when omitted.
   */
  documentName?: string;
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
   * Accepts either a Contract Freeze v1.1 `DurablePersistAck` or the legacy
   * `Partial<ServerAcknowledgement>`. Only a durable acknowledgement allows
   * `syncState` to become `fully_synced`.
   */
  markServerAcknowledged: (ack?: Partial<ServerAcknowledgement> | DurablePersistAck) => void;
  /**
   * Replaces the provider token (for example after a JWT refresh), clears any
   * `authenticationError`, resets reconnect backoff, and triggers reconnection.
   */
  updateToken: (newToken: TokenProvider) => void;
  destroy: () => Promise<void>;
}

const LOCAL_PERSISTENCE_ORIGIN = 'offlinemesh:local-persistence';

/**
 * Transaction origins that never represent a genuine local user edit:
 * local persistence restoration and remote sync providers.
 */
const NON_LOCAL_ORIGIN_PATTERNS: RegExp[] = [
  /^y-indexeddb/i,
  /indexeddb/i,
  /persistence/i,
  /local-checkpoint-restore/i,
  /remote/i,
  /server/i,
  /provider/i,
  /hocuspocus/i,
];

function isNonLocalUpdateOrigin(session: InternalSession, origin: unknown): boolean {
  if (origin === null || origin === undefined) return false;
  if (origin === LOCAL_PERSISTENCE_ORIGIN) return true;
  if (origin === session.provider || origin === session.persistence) return true;
  if (session.nonLocalOrigins.has(origin)) return true;

  if (typeof origin === 'string') {
    if (origin.length === 0) return false;
    return NON_LOCAL_ORIGIN_PATTERNS.some((pattern) => pattern.test(origin));
  }

  if (typeof origin === 'object') {
    const ctorName =
      (origin as { constructor?: { name?: string } }).constructor?.name ?? '';
    if (/IndexeddbPersistence|HocuspocusProvider|Provider|Persistence/i.test(ctorName)) {
      return true;
    }
    // Structural detection for provider / persistence handles (e.g. test doubles)
    // that may apply remote/persistence updates before being registered above.
    const candidate = origin as Record<string, unknown>;
    if ('isSynced' in candidate || 'awareness' in candidate || 'whenSynced' in candidate) {
      return true;
    }
  }

  return false;
}

function isDurablePersistAck(ack: unknown): ack is DurablePersistAck {
  if (!ack || typeof ack !== 'object') return false;
  const candidate = ack as Partial<DurablePersistAck>;
  return (
    typeof candidate.documentName === 'string' ||
    typeof candidate.stateHash === 'string' ||
    typeof candidate.persistedAt === 'string'
  );
}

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
  providerConfig: HocuspocusProviderConfig | null;
  providerInitializing: boolean;
  providerAwarenessUnsub: (() => void) | null;
  nonLocalOrigins: Set<unknown>;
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

  const localClientId = session.awareness.clientID;
  const remoteClientId = (remoteAwareness as { clientID?: unknown }).clientID;

  const mirrorRemoteStates = (): void => {
    try {
      const states = remoteAwareness.getStates();
      const remoteStates = new Map<number, Record<string, unknown>>();
      const localState = session.awareness.getLocalState();
      states.forEach((state, clientId) => {
        if (clientId === localClientId) return;
        // When a provider Awareness uses a different client ID, avoid echoing the
        // local state we just forwarded to it back as a remote peer. Genuinely
        // distinct remote presence at that ID is still mirrored.
        if (
          typeof remoteClientId === 'number' &&
          clientId === remoteClientId &&
          localState !== null &&
          areAwarenessStatesEqual(state, localState)
        ) {
          return;
        }
        if (state && typeof state === 'object') {
          remoteStates.set(clientId, state);
        }
      });
      session.awareness.applyRemoteStates(remoteStates);
    } catch {
      // Never let awareness mirroring failures break editing.
    }
  };

  const forwardLocalState = (...args: unknown[]): void => {
    // Ignore mirrored remote states to avoid echoing them back to the provider.
    if (args[1] === 'remote') return;
    try {
      const localState = session.awareness.getLocalState();
      remoteAwareness.setLocalState(localState);
    } catch {
      // Never let awareness forwarding failures break editing.
    }
  };

  const remoteChangeHandler = (): void => {
    mirrorRemoteStates();
  };
  const remoteUpdateHandler = (): void => {
    mirrorRemoteStates();
  };

  remoteAwareness.on('change', remoteChangeHandler);
  remoteAwareness.on('update', remoteUpdateHandler);
  session.awareness.on('change', forwardLocalState);

  // Seed the provider with the current local presence (user metadata, cursor, etc.)
  const initialLocalState = session.awareness.getLocalState();
  if (initialLocalState !== null) {
    try {
      remoteAwareness.setLocalState(initialLocalState);
    } catch {
      // Ignore provider awareness write failures.
    }
  }
  // Mirror any remote states already known to the provider.
  mirrorRemoteStates();

  session.providerAwarenessUnsub = () => {
    remoteAwareness.off('change', remoteChangeHandler);
    remoteAwareness.off('update', remoteUpdateHandler);
    session.awareness.off('change', forwardLocalState);
  };
}

function detachProviderAwareness(session: InternalSession): void {
  if (session.providerAwarenessUnsub) {
    session.providerAwarenessUnsub();
    session.providerAwarenessUnsub = null;
  }
}

function applyTokenToProvider(session: InternalSession, token: TokenProvider): void {
  if (session.providerConfig) {
    session.providerConfig.token = token;
  }
  const provider = session.provider;
  if (!provider) return;
  if (typeof provider.setToken === 'function') {
    try {
      provider.setToken(token);
    } catch {
      // Fall through to direct configuration update.
    }
  }
  if (provider.configuration && typeof provider.configuration === 'object') {
    try {
      provider.configuration.token = token;
    } catch {
      // Configuration may be frozen in some provider builds.
    }
  }
}

function startRemoteSync(session: InternalSession): void {
  if (session.destroyed || !session.wsUrl) return;
  if (session.provider || session.providerInitializing) return;

  const factory = session.providerFactory ?? defaultHocuspocusProviderFactory;
  session.providerInitializing = true;
  session.status.connectionStatus = 'connecting';
  recomputeAndEmitStatus(session);

  const config: HocuspocusProviderConfig = {
    url: session.wsUrl,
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
      session.status.isSynced = false;
      // Pause automatic retries until the caller supplies a fresh token.
      session.reconnectScheduler.reset();
      session.status.reconnectAttempt = 0;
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
    onStateless: ({ payload }) => {
      if (session.destroyed || typeof payload !== 'string') return;
      try {
        const parsed = JSON.parse(payload) as unknown;
        if (
          isDurablePersistAck(parsed) &&
          parsed.documentName === session.documentName &&
          typeof parsed.stateHash === 'string' &&
          parsed.stateHash.length > 0
        ) {
          session.status.pendingUpdates = 0;
          session.status.serverAcked = true;
          session.status.lastStateHash = parsed.stateHash;
          session.status.lastServerAckAt = parsed.persistedAt ?? new Date().toISOString();
          recomputeAndEmitStatus(session);
        }
      } catch {
        // Ignore non-JSON or unrelated stateless messages.
      }
    },
  };
  session.providerConfig = config;

  void Promise.resolve()
    .then(() => factory(config))
    .then((provider) => {
      session.providerInitializing = false;
      if (session.destroyed) {
        try {
          provider.destroy();
        } catch {
          // Ignore teardown error after session destruction.
        }
        return;
      }
      session.provider = provider;
      session.nonLocalOrigins.add(provider);
      if (provider.awareness) {
        bridgeProviderAwareness(session, provider.awareness);
      }
      if (session.user && provider.setAwarenessField) {
        provider.setAwarenessField('user', session.user);
      }
    })
    .catch(() => {
      session.providerInitializing = false;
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

function reconnectWithToken(session: InternalSession, newToken: TokenProvider): void {
  if (session.destroyed) return;
  session.token = newToken;
  applyTokenToProvider(session, newToken);
  session.status.authenticationError = undefined;
  session.status.authenticated = false;
  session.status.reconnectAttempt = 0;
  session.reconnectScheduler.reset();
  recomputeAndEmitStatus(session);

  if (!session.wsUrl) return;

  if (session.provider && typeof session.provider.connect === 'function') {
    session.status.connectionStatus = 'connecting';
    recomputeAndEmitStatus(session);
    try {
      session.provider.connect();
    } catch {
      scheduleReconnect(session);
    }
    return;
  }

  if (session.provider) {
    detachProviderAwareness(session);
    try {
      session.provider.destroy();
    } catch {
      // Ignore provider teardown error before re-creating it.
    }
    session.provider = null;
    session.providerConfig = null;
    startRemoteSync(session);
    return;
  }

  if (session.status.localLoaded) {
    startRemoteSync(session);
  } else {
    void session.whenLocalLoaded.then(() => {
      if (!session.destroyed) startRemoteSync(session);
    });
  }
}

async function teardownSession(session: InternalSession): Promise<void> {
  if (session.destroyPromise) return session.destroyPromise;
  session.destroyed = true;
  session.reconnectScheduler.cancel();
  session.doc.off('update', session.updateHandler);

  session.destroyPromise = (async () => {
    detachProviderAwareness(session);

    if (session.provider) {
      try {
        session.provider.destroy();
      } catch {
        // Ignore provider teardown error.
      }
      session.provider = null;
    }
    session.providerConfig = null;
    session.nonLocalOrigins.clear();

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
  const documentName =
    typeof options.documentName === 'string' && options.documentName.trim().length > 0
      ? options.documentName
      : getCollaborativeFileDocName(options.projectId, options.fileId);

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
      if (!session) return;

      const isGenuineLocalEdit = !isNonLocalUpdateOrigin(session, origin);
      if (isGenuineLocalEdit) {
        session.status.pendingUpdates += 1;
        session.status.serverAcked = false;
        session.status.lastStateHash = undefined;
        recomputeAndEmitStatus(session);
      }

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
      providerConfig: null,
      providerInitializing: false,
      providerAwarenessUnsub: null,
      nonLocalOrigins: new Set<unknown>([LOCAL_PERSISTENCE_ORIGIN, 'y-indexeddb']),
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
    session.nonLocalOrigins.add(persistence);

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

  // Support late remote configuration upgrade: first open offline, then a later
  // open for the same file supplies `wsUrl`/`token` (e.g. after fetching a
  // FileSessionResponse). Attach the config and start remote sync without
  // creating a duplicate Y.Doc or provider.
  let remoteConfigChanged = false;
  if (options.wsUrl && session.wsUrl !== options.wsUrl) {
    session.wsUrl = options.wsUrl;
    remoteConfigChanged = true;
  }
  if (options.token !== undefined && session.token !== options.token) {
    session.token = options.token;
    remoteConfigChanged = true;
  }
  if (
    options.providerFactory &&
    !session.providerFactory &&
    !session.provider &&
    !session.providerInitializing
  ) {
    session.providerFactory = options.providerFactory;
  }
  if (options.user) {
    session.user = options.user;
    if (session.awareness.getLocalState() === null) {
      session.awareness.setLocalStateField('user', options.user);
    }
  }

  if (remoteConfigChanged && session.wsUrl && !session.provider && !session.providerInitializing) {
    const targetSession = session;
    const startWhenReady = (): void => {
      if (targetSession.destroyed) return;
      startRemoteSync(targetSession);
    };
    if (targetSession.status.localLoaded) {
      startWhenReady();
    } else {
      void targetSession.whenLocalLoaded.then(startWhenReady);
    }
  }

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
      if (!ack) {
        boundSession.status.pendingUpdates = 0;
        boundSession.status.serverAcked = true;
        boundSession.status.lastStateHash = undefined;
        boundSession.status.lastServerAckAt = new Date().toISOString();
        recomputeAndEmitStatus(boundSession);
        return;
      }

      if (isDurablePersistAck(ack)) {
        // Contract Freeze v1.1 DurablePersistAck (server persistence watermark).
        if (ack.documentName && ack.documentName !== boundSession.documentName) {
          return;
        }
        boundSession.status.pendingUpdates = 0;
        boundSession.status.serverAcked = true;
        boundSession.status.lastStateHash = ack.stateHash;
        boundSession.status.lastServerAckAt = ack.persistedAt ?? new Date().toISOString();
        recomputeAndEmitStatus(boundSession);
        return;
      }

      // Backward-compatible Partial<ServerAcknowledgement>.
      const legacyAck = ack as Partial<ServerAcknowledgement>;
      const durable = legacyAck.durable ?? true;
      if (!durable) return;
      boundSession.status.pendingUpdates = 0;
      boundSession.status.serverAcked = true;
      boundSession.status.lastStateHash = undefined;
      boundSession.status.lastServerAckAt = legacyAck.ackedAt ?? new Date().toISOString();
      recomputeAndEmitStatus(boundSession);
    },
    updateToken: (newToken) => {
      if (boundSession.destroyed) return;
      reconnectWithToken(boundSession, newToken);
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

export interface OpenProjectManifestOptions {
  projectId: ProjectId;
  documentName?: string;
  wsUrl?: string;
  token?: TokenProvider;
  onStatus?: (status: CollaborativeFileStatus) => void;
  reconnectPolicy?: ReconnectPolicyOptions;
  persistenceFactory?: LocalPersistenceFactory;
  providerFactory?: HocuspocusProviderFactory;
}

export interface ProjectManifestHandle {
  readonly documentName: string;
  readonly manifest: WorkspaceManifest;
  readonly doc: Y.Doc;
  readonly whenLocalLoaded: Promise<boolean>;
  getStatus: () => CollaborativeFileStatus;
  markServerAcknowledged: (ack?: Partial<ServerAcknowledgement> | DurablePersistAck) => void;
  updateToken: (newToken: TokenProvider) => void;
  destroy: () => Promise<void>;
}

/**
 * Opens an offline-first, Hocuspocus-synchronized `WorkspaceManifest` for a project.
 * Reuses the exact same local-persistence-first, reconnect, and ack lifecycle as
 * `openCollaborativeFile()`, keyed by `offlinemesh:project:{projectId}:manifest`.
 */
export function openProjectManifest(
  options: OpenProjectManifestOptions,
): ProjectManifestHandle {
  const documentName =
    typeof options.documentName === 'string' && options.documentName.trim().length > 0
      ? options.documentName
      : `offlinemesh:project:${options.projectId}:manifest`;

  const handle = openCollaborativeFile({
    projectId: options.projectId,
    fileId: '__manifest__',
    documentName,
    wsUrl: options.wsUrl,
    token: options.token,
    onStatus: options.onStatus,
    reconnectPolicy: options.reconnectPolicy,
    persistenceFactory: options.persistenceFactory,
    providerFactory: options.providerFactory,
  });

  const manifest = new WorkspaceManifest(options.projectId, handle.doc);

  return {
    documentName: handle.documentName,
    manifest,
    doc: handle.doc,
    whenLocalLoaded: handle.whenLocalLoaded,
    getStatus: handle.getStatus,
    markServerAcknowledged: handle.markServerAcknowledged,
    updateToken: handle.updateToken,
    destroy: handle.destroy,
  };
}
