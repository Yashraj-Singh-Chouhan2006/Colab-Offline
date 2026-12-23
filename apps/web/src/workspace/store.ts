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

interface StarterFile {
  fileId: FileId;
  path: string;
  content: string;
}

const DEMO_FILES: StarterFile[] = [
  {
    fileId: 'file-app',
    path: 'src/App.tsx',
    content: `import React from 'react';

type Status = 'offline' | 'syncing' | 'synced';

export const App: React.FC = () => {
  const [status] = React.useState<Status>('offline');

  return (
    <main className="shell">
      <h1>OfflineMesh</h1>
      <p>Edit together, even when the network disappears.</p>
      <span data-status={status}>{status}</span>
    </main>
  );
};
`,
  },
  {
    fileId: 'file-api',
    path: 'src/api.ts',
    content: `export interface Workspace {
  projectId: string;
  files: string[];
}

export async function fetchWorkspace(projectId: string): Promise<Workspace> {
  const response = await fetch('/api/v1/projects/' + projectId);
  if (!response.ok) {
    throw new Error('Workspace request failed: ' + response.status);
  }
  return response.json() as Promise<Workspace>;
}
`,
  },
  {
    fileId: 'file-index-js',
    path: 'src/index.js',
    content: `import { createRoot } from 'react-dom/client';

function boot() {
  const root = createRoot(document.getElementById('root'));
  root.render(<h1>Hello from OfflineMesh</h1>);
}

boot();
`,
  },
  {
    fileId: 'file-python',
    path: 'src/main.py',
    content: `from dataclasses import dataclass


@dataclass
class Peer:
    name: str
    color: str


def greet(peer: Peer) -> str:
    return f"Hello, {peer.name}! Ready to collaborate offline?"


if __name__ == "__main__":
    print(greet(Peer(name="Tejas", color="#60a5fa")))
`,
  },
  {
    fileId: 'file-c',
    path: 'src/hash.c',
    content: `#include <stdint.h>
#include <stdio.h>

uint32_t fnv1a(const char *text) {
  uint32_t hash = 2166136261u;
  while (*text) {
    hash ^= (uint8_t)*text++;
    hash *= 16777619u;
  }
  return hash;
}

int main(void) {
  printf("%u\\n", fnv1a("offlinemesh"));
  return 0;
}
`,
  },
  {
    fileId: 'file-cpp',
    path: 'src/engine.cpp',
    content: `#include <iostream>
#include <string>
#include <vector>

class SyncEngine {
 public:
  void addPeer(const std::string &peer) { peers_.push_back(peer); }

  std::size_t peerCount() const { return peers_.size(); }

 private:
  std::vector<std::string> peers_;
};

int main() {
  SyncEngine engine;
  engine.addPeer("laptop");
  engine.addPeer("tablet");
  std::cout << "Connected peers: " << engine.peerCount() << std::endl;
  return 0;
}
`,
  },
  {
    fileId: 'file-java',
    path: 'src/Main.java',
    content: `import java.util.List;

public class Main {
    record Peer(String name, String color) {}

    public static void main(String[] args) {
        List<Peer> peers = List.of(
            new Peer("Aarav", "#f472b6"),
            new Peer("Mira", "#34d399")
        );

        peers.forEach(peer -> System.out.println(
            peer.name() + " joined with " + peer.color()
        ));
    }
}
`,
  },
  {
    fileId: 'file-ruby',
    path: 'src/app.rb',
    content: `class Collaboration
  attr_reader :peers

  def initialize
    @peers = []
  end

  def join(name)
    peers << name
    puts "#{name} joined the workspace"
  end
end

session = Collaboration.new
session.join("Aarav")
session.join("Mira")
`,
  },
  {
    fileId: 'file-dart',
    path: 'lib/widget.dart',
    content: `import 'package:flutter/material.dart';

void main() => runApp(const OfflineMeshApp());

class OfflineMeshApp extends StatelessWidget {
  const OfflineMeshApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'OfflineMesh',
      home: Scaffold(
        appBar: AppBar(title: const Text('OfflineMesh')),
        body: const Center(child: Text('Ready to build offline')),
      ),
    );
  }
}
`,
  },
  {
    fileId: 'file-kotlin',
    path: 'src/Main.kt',
    content: `data class Peer(val name: String, val color: String)

fun main() {
    val peers = listOf(
        Peer("Aarav", "#f472b6"),
        Peer("Mira", "#34d399"),
    )

    peers.forEach { peer ->
        println("\${peer.name} is editing with \${peer.color}")
    }
}
`,
  },
];

function getStarterContent(path: string): string {
  return DEMO_FILES.find((file) => file.path === path)?.content ?? '';
}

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

    // Seed the demo project only after IndexedDB hydration, and only once.
    // Seeding before hydration would resurrect files the user deleted locally.
    this.ready = this.manifestPersistence.whenSynced
      .catch(() => false)
      .then(() => {
        if (this.disposed) return;
        if (this.manifest.meta.get('seeded') !== true && this.manifest.files.size === 0) {
          this.manifest.doc.transact(() => {
            for (const file of DEMO_FILES) {
              this.manifest.createFile({
                fileId: file.fileId,
                path: file.path,
                actorId: DEMO_USER_ID,
              });
            }
            this.manifest.meta.set('seeded', true);
          }, SEED_ORIGIN);
        } else if (this.manifest.meta.get('seeded') !== true) {
          this.manifest.meta.set('seeded', true);
        }
        this.emit();
      });
  }

  /** Resolves once IndexedDB manifest hydration + first-time demo seeding finished. */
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
    this.ensureSession(record, '');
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

  private ensureSession(file: FileRecord, starterOverride?: string): WorkspaceFileSession {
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

    // Seed only after IndexedDB hydration so a reload cannot duplicate content.
    void persistence.whenSynced
      .catch(() => false)
      .then(() => {
        if (this.disposed) return;
        const meta = doc.getMap<unknown>('meta');
        if (meta.get('initialized') === true) return;

        const starter = starterOverride ?? getStarterContent(file.path);
        doc.transact(() => {
          if (text.length === 0 && starter.length > 0) {
            text.insert(0, starter);
          }
          meta.set('initialized', true);
        }, SEED_ORIGIN);
      });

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
