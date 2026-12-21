import * as Y from 'yjs';
import {
  FileId,
  ProjectId,
  SyncState,
  TenantId,
  UserId,
  getFileRoomName,
} from '@offlinemesh/contracts';
import * as crdtEngine from '@offlinemesh/crdt-engine';
import {
  attachIndexedDBPersistence,
  IndexedDBAdapterHandle,
} from '@offlinemesh/offline-storage';

/**
 * Awareness interface compatible with y-protocols Awareness and y-codemirror.next.
 * Provided by Developer 2's `@offlinemesh/crdt-engine` `openCollaborativeFile()` API.
 */
export interface CollaborativeAwareness {
  clientID: number;
  getLocalState(): Record<string, unknown> | null;
  setLocalState(state: Record<string, unknown> | null): void;
  setLocalStateField(field: string, value: unknown): void;
  getStates(): Map<number, Record<string, unknown>>;
  on(event: 'change' | 'update', handler: (...args: unknown[]) => void): void;
  off(event: 'change' | 'update', handler: (...args: unknown[]) => void): void;
}

export interface CollaborativeUserIdentity {
  userId: UserId;
  name: string;
  color: string;
}

export interface OpenCollaborativeFileOptions {
  tenantId: TenantId;
  projectId: ProjectId;
  fileId: FileId;
  user?: CollaborativeUserIdentity;
  syncUrl?: string;
  authToken?: string;
  onLocalPersisted?: () => void;
  onLocalError?: (error: unknown) => void;
  onSyncStateChange?: (state: SyncState) => void;
  onConnectionChange?: (status: 'online' | 'offline' | 'reconnecting') => void;
}

/**
 * Return contract expected from Developer 2's `openCollaborativeFile()` API.
 * Never binds directly to mutable file paths; always keyed by immutable `fileId`.
 */
export interface CollaborativeFileHandle {
  roomName: string;
  fileId: FileId;
  doc: Y.Doc;
  yText: Y.Text;
  awareness: CollaborativeAwareness | null;
  /** True when served directly by `@offlinemesh/crdt-engine`'s `openCollaborativeFile`. */
  usingNativeCrdtApi: boolean;
  /** Releases document reference, local persistence handle, and network listeners. */
  destroy: () => Promise<void>;
}

export type OpenCollaborativeFileFn = (
  options: OpenCollaborativeFileOptions,
) => CollaborativeFileHandle | Promise<CollaborativeFileHandle>;

/**
 * Runtime contract check for Developer 2's `openCollaborativeFile()` export.
 */
function getNativeOpenCollaborativeFile(): OpenCollaborativeFileFn | null {
  const exportName = 'openCollaborativeFile';
  const moduleExports = crdtEngine as Record<string, unknown>;
  const candidate = moduleExports[exportName];
  return typeof candidate === 'function' ? (candidate as OpenCollaborativeFileFn) : null;
}

/**
 * Returns whether Developer 2's `@offlinemesh/crdt-engine` package currently
 * exports the unified `openCollaborativeFile()` API.
 */
export function isNativeOpenCollaborativeFileAvailable(): boolean {
  return getNativeOpenCollaborativeFile() !== null;
}

/**
 * Typed adapter boundary for opening a collaborative file document.
 *
 * Integration contract (Developer 2 — `@offlinemesh/crdt-engine`):
 * - When `openCollaborativeFile()` is exported from `@offlinemesh/crdt-engine`,
 *   this adapter calls it directly.
 * - Until that export lands in `packages/crdt-engine/`, this boundary delegates
 *   to the existing exported `DocumentRegistry` + `getFileText()` helpers and
 *   `@offlinemesh/offline-storage`'s `attachIndexedDBPersistence()` without
 *   re-implementing Yjs synchronization in `apps/web/`.
 */
export function createCollaborativeFileAdapter(
  registry: crdtEngine.DocumentRegistry,
  overrideOpenFn?: OpenCollaborativeFileFn,
): OpenCollaborativeFileFn {
  return (options: OpenCollaborativeFileOptions): CollaborativeFileHandle | Promise<CollaborativeFileHandle> => {
    const nativeOpen = overrideOpenFn ?? getNativeOpenCollaborativeFile();
    if (nativeOpen) {
      return nativeOpen(options);
    }

    const roomName = getFileRoomName(
      options.tenantId,
      options.projectId,
      options.fileId,
    );
    const entry = registry.acquireFileDoc(
      options.tenantId,
      options.projectId,
      options.fileId,
    );
    const yText = crdtEngine.getFileText(entry.doc);

    let persistence: IndexedDBAdapterHandle | null = null;
    try {
      persistence = attachIndexedDBPersistence({
        docName: entry.roomName,
        doc: entry.doc,
        onSynced: () => {
          entry.localPersisted = true;
          options.onLocalPersisted?.();
        },
        onError: (err) => {
          options.onLocalError?.(err);
        },
      });
    } catch (err) {
      options.onLocalError?.(err);
    }

    return {
      roomName,
      fileId: options.fileId,
      doc: entry.doc,
      yText,
      // Live WebSocket awareness is owned by Developer 2's openCollaborativeFile().
      awareness: null,
      usingNativeCrdtApi: false,
      destroy: async () => {
        if (persistence) {
          await persistence.destroy().catch(() => {
            // Ignore teardown errors during unmount
          });
        }
        registry.release(entry.roomName);
      },
    };
  };
}
