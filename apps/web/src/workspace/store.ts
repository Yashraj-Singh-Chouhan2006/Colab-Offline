import * as Y from 'yjs';
import { FileId, FileRecord, ProjectId, UserId } from '@offlinemesh/contracts';
import {
  LocalAwareness,
  WorkspaceManifest,
  createFileDoc,
  getCollaborativeFileDocName,
  getFileText,
  normalizeProjectPath,
} from '@offlinemesh/crdt-engine';
import {
  IndexedDBAdapterHandle,
  attachIndexedDBPersistence,
} from '@offlinemesh/offline-storage';

export const DEMO_TENANT_ID = 'demo-tenant';
export const DEMO_PROJECT_ID: ProjectId = 'demo-project';
export const DEMO_USER_ID: UserId = 'demo-user';

const PEER_COLORS = ['#60a5fa', '#f472b6', '#34d399', '#fbbf24', '#a78bfa', '#fb923c', '#22d3ee'];

/**
 * Per-tab identity. `sessionStorage` is scoped to the tab, so two tabs (or two
 * devices in the demo) do not both appear as the same "You" peer. Duplicated
 * tabs copy sessionStorage, so the mesh also keeps names unique on connect.
 */
function createLocalUser(): WorkspaceUser {
  try {
    const storedName = window.sessionStorage.getItem('offlinemesh.userName');
    const storedColor = window.sessionStorage.getItem('offlinemesh.userColor');
    if (storedName && storedColor) {
      return { id: DEMO_USER_ID, name: storedName, color: storedColor };
    }
    const suffix = String(Math.floor(100 + Math.random() * 900));
    const name = storedName ?? `Guest ${suffix}`;
    const color = storedColor ?? PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)]!;
    window.sessionStorage.setItem('offlinemesh.userName', name);
    window.sessionStorage.setItem('offlinemesh.userColor', color);
    return { id: DEMO_USER_ID, name, color };
  } catch {
    return { id: DEMO_USER_ID, name: 'Guest', color: PEER_COLORS[0]! };
  }
}

export const DEMO_USER = {
  id: DEMO_USER_ID,
  name: 'Guest',
  color: '#60a5fa',
} as const;

export interface WorkspaceUser {
  id: string;
  name: string;
  color: string;
}

export interface WorkspaceFileSession {
  fileId: FileId;
  path: string;
  docName: string;
  doc: Y.Doc;
  text: Y.Text;
  awareness: LocalAwareness;
  persistence: IndexedDBAdapterHandle;
  typingTimer: ReturnType<typeof setTimeout> | null;
}

export interface WorkspaceSnapshot {
  files: FileRecord[];
  version: number;
}

const SEED_ORIGIN = 'offlinemesh:seed';

/**
 * Files seeded by older OfflineMesh builds. They are removed once on upgrade
 * so the IDE starts with a clean workspace; new installs never seed them.
 */
export const LEGACY_DEMO_PATHS = [
  'src/App.tsx',
  'src/api.ts',
  'src/index.js',
  'src/main.py',
  'src/hash.c',
  'src/engine.cpp',
  'src/Main.java',
  'src/app.rb',
  'lib/widget.dart',
  'src/Main.kt',
];
function isPersistenceOrigin(origin: unknown): boolean {
  if (typeof origin === 'string') {
    return /indexeddb|persistence|local-checkpoint/i.test(origin);
  }
  if (origin && typeof origin === 'object') {
    const name = (origin as { constructor?: { name?: string } }).constructor?.name ?? '';
    return /Indexeddb|Persistence/i.test(name);
  }
  return false;
}

/**
 * Browser-side workspace facade.
 *
 * Owns the project manifest and one Y.Doc per source file, attaches IndexedDB
 * persistence, and exposes lightweight presence/typing state. The same instance
 * is shared by the app so React StrictMode cannot create duplicate sessions.
 */
export class WorkspaceStore {
  public readonly manifest: WorkspaceManifest;
  public readonly user: WorkspaceUser;
  public readonly remoteOrigin = { source: 'offlinemesh-remote' } as const;

  private readonly sessions = new Map<FileId, WorkspaceFileSession>();
  private readonly listeners = new Set<() => void>();
  private readonly manifestPersistence: IndexedDBAdapterHandle;
  private readonly filesObserver: () => void;
  private readonly ready: Promise<void>;
  private snapshot: WorkspaceSnapshot;
  private disposed = false;

  constructor() {
    this.user = createLocalUser();
    this.manifest = new WorkspaceManifest(DEMO_PROJECT_ID);

    this.manifestPersistence = attachIndexedDBPersistence({
      docName: `offlinemesh:manifest:${DEMO_PROJECT_ID}`,
      doc: this.manifest.doc,
      onError: () => {
        // The editor remains usable in memory when IndexedDB is unavailable.
      },
    });

    this.filesObserver = () => this.emit();
    this.manifest.files.observe(this.filesObserver);
    this.snapshot = {
      files: this.manifest.listActiveFiles(),
      version: 0,
    };

    // New installs start with an empty workspace (no demo files). On upgrade,
    // remove files that an older build had seeded from the manifest once.
    this.ready = this.manifestPersistence.whenSynced
      .catch(() => false)
      .then(() => {
        if (this.disposed) return;
        this.removeLegacyDemoFiles();
        this.emit();
      });
  }

  private removeLegacyDemoFiles(): void {
    if (this.manifest.meta.get('legacyDemoCleaned') === true) return;
    const legacy = new Set(LEGACY_DEMO_PATHS);
    const stale = this.manifest.listActiveFiles().filter((file) => legacy.has(file.path));
    try {
      this.manifest.doc.transact(() => {
        for (const file of stale) {
          try {
            this.manifest.deleteFile(file.fileId, DEMO_USER_ID);
          } catch {
            // Already tombstoned.
          }
        }
        this.manifest.meta.set('legacyDemoCleaned', true);
      }, SEED_ORIGIN);
    } catch {
      // Keep the workspace usable even if migration cannot run.
    }
  }

  /** Resolves once IndexedDB manifest hydration + legacy cleanup finished. */
  whenReady(): Promise<void> {
    return this.ready;
  }

  /** Resolves once a file's Y.Doc has hydrated from IndexedDB (and starter content settled). */
  async whenSessionSynced(fileId: FileId): Promise<WorkspaceFileSession | undefined> {
    const session = this.getSession(fileId);
    if (!session) return undefined;
    try {
      await session.persistence.whenSynced;
    } catch {
      // Editing works in memory even if persistence failed to hydrate.
    }
    await Promise.resolve();
    return session;
  }

  getSnapshot = (): WorkspaceSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getManifestDoc(): Y.Doc {
    return this.manifest.doc;
  }

  listFiles(): FileRecord[] {
    return this.manifest.listActiveFiles();
  }

  getFile(fileId: FileId): FileRecord | undefined {
    return this.manifest.files.get(fileId);
  }

  getSession(fileId: FileId): WorkspaceFileSession | undefined {
    const file = this.manifest.files.get(fileId);
    if (!file || file.status !== 'active') return undefined;
    return this.ensureSession(file);
  }

  getSessions(): WorkspaceFileSession[] {
    return this.listFiles()
      .map((file) => this.getSession(file.fileId))
      .filter((session): session is WorkspaceFileSession => session !== undefined);
  }

  setActiveFile(fileId: FileId): void {
    for (const session of this.sessions.values()) {
      session.awareness.setLocalStateField('activeFileId', fileId);
    }
  }

  setUserName(rawName: string): void {
    const name = rawName.trim().slice(0, 32);
    if (!name || name === this.user.name) return;
    this.user.name = name;
    try {
      window.sessionStorage.setItem('offlinemesh.userName', name);
    } catch {
      // Name changes still apply in memory when storage is blocked.
    }
    for (const session of this.sessions.values()) {
      session.awareness.setLocalStateField('user', { ...this.user });
    }
    this.emit();
  }

  createFile(path: string): FileRecord {
    const normalized = normalizeProjectPath(path);
    this.assertPathAvailable(normalized);
    const fileId = crypto.randomUUID();
    const record = this.manifest.createFile({
      fileId,
      path: normalized,
      actorId: DEMO_USER_ID,
    });
    this.ensureSession(record);
    this.emit();
    return record;
  }

  /** Replaces a file's text without marking the local user as typing. */
  setFileContent(fileId: FileId, content: string): void {
    const session = this.getSession(fileId);
    if (!session) return;
    if (session.text.toString() === content) return;
    session.doc.transact(() => {
      session.text.delete(0, session.text.length);
      session.text.insert(0, content);
    }, SEED_ORIGIN);
    this.emit();
  }

  renameFile(fileId: FileId, newPath: string): FileRecord | undefined {
    try {
      const normalized = normalizeProjectPath(newPath);
      this.assertPathAvailable(normalized, fileId);
      const record = this.manifest.renameFile(fileId, normalized, DEMO_USER_ID);
      const session = this.sessions.get(fileId);
      if (session) session.path = record.path;
      this.emit();
      return record;
    } catch {
      return undefined;
    }
  }

  private assertPathAvailable(path: string, exceptFileId?: FileId): void {
    const clash = this.listFiles().find(
      (file) => file.path === path && file.fileId !== exceptFileId,
    );
    if (clash) {
      throw new Error(`A file already exists at "${path}".`);
    }
  }

  deleteFile(fileId: FileId): void {
    try {
      this.manifest.deleteFile(fileId, DEMO_USER_ID);
    } catch {
      return;
    }
    const session = this.sessions.get(fileId);
    if (session) {
      if (session.typingTimer) clearTimeout(session.typingTimer);
      session.awareness.destroy();
      void session.persistence.destroy();
      session.doc.destroy();
      this.sessions.delete(fileId);
    }
    this.emit();
  }

  /**
   * Switches the active workspace file set (used by Open Folder / New Project).
   * Preserves CRDT sessions for files that remain, and loads any new files from disk.
   */
  replaceWorkspaceFiles(diskFiles: Array<{ path: string; content: string }>): FileRecord[] {
    const existing = this.listFiles();
    for (const file of existing) {
      this.deleteFile(file.fileId);
    }
    const created: FileRecord[] = [];
    for (const df of diskFiles) {
      try {
        const rec = this.createFile(df.path);
        if (df.content) {
          this.setFileContent(rec.fileId, df.content);
        }
        created.push(rec);
      } catch {
        // Ignore invalid paths from disk scan.
      }
    }
    this.emit();
    return created;
  }

  /**
   * Marks the local user as actively typing for the given file. Remote peers
   * receive this through the awareness bridge and render the animated dots.
   */
  markTyping(fileId: FileId): void {
    const session = this.sessions.get(fileId);
    if (!session || this.disposed) return;
    session.awareness.setLocalStateField('typing', true);
    session.awareness.setLocalStateField('typingAt', Date.now());
    if (session.typingTimer) clearTimeout(session.typingTimer);
    session.typingTimer = setTimeout(() => {
      session.typingTimer = null;
      if (this.disposed) return;
      session.awareness.setLocalStateField('typing', false);
    }, 1400);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.manifest.files.unobserve(this.filesObserver);
    this.listeners.clear();
    for (const session of this.sessions.values()) {
      if (session.typingTimer) clearTimeout(session.typingTimer);
      session.awareness.destroy();
      void session.persistence.destroy();
      session.doc.destroy();
    }
    this.sessions.clear();
    void this.manifestPersistence.destroy();
    this.manifest.doc.destroy();
  }

  private ensureSession(file: FileRecord): WorkspaceFileSession {
    const existing = this.sessions.get(file.fileId);
    if (existing) return existing;

    const docName = getCollaborativeFileDocName(DEMO_PROJECT_ID, file.fileId);
    const doc = createFileDoc(file.fileId, docName);
    const text = getFileText(doc);
    const awareness = new LocalAwareness(doc.clientID);

    awareness.setLocalState({
      user: { ...this.user },
      typing: false,
      typingAt: 0,
    });

    const persistence = attachIndexedDBPersistence({
      docName,
      doc,
      onError: () => {
        // Keep editing in memory; the sync badge reports the degraded state.
      },
    });

    const session: WorkspaceFileSession = {
      fileId: file.fileId,
      path: file.path,
      docName,
      doc,
      text,
      awareness,
      persistence,
      typingTimer: null,
    };
    this.sessions.set(file.fileId, session);

    const updateHandler = (_update: Uint8Array, origin: unknown): void => {
      if (this.disposed) return;
      if (origin === SEED_ORIGIN || origin === this.remoteOrigin) return;
      if (isPersistenceOrigin(origin)) return;
      this.markTyping(file.fileId);
    };
    doc.on('update', updateHandler);

    return session;
  }

  private emit(): void {
    this.snapshot = {
      files: this.manifest.listActiveFiles(),
      version: this.snapshot.version + 1,
    };
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch {
        // A subscriber error must never break local editing.
      }
    });
  }
}

export const workspaceStore = new WorkspaceStore();
