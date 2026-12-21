import * as Y from 'yjs';
import { FileId, ProjectId, SyncState, TenantId, getFileRoomName } from '@offlinemesh/shared-types';

export interface ReconnectPolicyOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
}

/**
 * Bounded exponential backoff with jitter (TRD §5.3).
 */
export function computeReconnectDelayMs(
  attempt: number,
  options: ReconnectPolicyOptions = {},
): number {
  const base = options.baseDelayMs ?? 500;
  const max = options.maxDelayMs ?? 30_000;
  const jitterRatio = options.jitterRatio ?? 0.2;
  const exp = Math.min(max, base * Math.pow(2, Math.max(0, attempt)));
  const jitter = exp * jitterRatio * (Math.random() * 2 - 1);
  return Math.max(100, Math.round(exp + jitter));
}

export interface ManagedDocEntry {
  roomName: string;
  doc: Y.Doc;
  refCount: number;
  localPersisted: boolean;
  serverAcked: boolean;
}

/**
 * Reference-counted lazy Y.Doc registry (TRD §3.1 & §4.3).
 * Keeps file Y.Docs separate from the project manifest Y.Doc.
 */
export class DocumentRegistry {
  private readonly entries = new Map<string, ManagedDocEntry>();

  acquireFileDoc(tenantId: TenantId, projectId: ProjectId, fileId: FileId): ManagedDocEntry {
    const roomName = getFileRoomName(tenantId, projectId, fileId);
    const existing = this.entries.get(roomName);
    if (existing) {
      existing.refCount += 1;
      return existing;
    }

    const entry: ManagedDocEntry = {
      roomName,
      doc: new Y.Doc({ guid: roomName }),
      refCount: 1,
      localPersisted: false,
      serverAcked: false,
    };
    this.entries.set(roomName, entry);
    return entry;
  }

  release(roomName: string): void {
    const existing = this.entries.get(roomName);
    if (!existing) return;
    existing.refCount -= 1;
    if (existing.refCount <= 0) {
      existing.doc.destroy();
      this.entries.delete(roomName);
    }
  }

  get(roomName: string): ManagedDocEntry | undefined {
    return this.entries.get(roomName);
  }

  size(): number {
    return this.entries.size;
  }
}

/**
 * Tracks client durability state (PRD §7 & TRD §5.2).
 * Never reports 'server_persisted' or 'fully_synced' until durable server ack is received.
 */
export function deriveSyncState(params: {
  isOnline: boolean;
  hasLocalError: boolean;
  hasUnresolvedConflicts: boolean;
  localPersisted: boolean;
  pendingUpdates: number;
  isSyncing: boolean;
}): SyncState {
  if (params.hasLocalError) return 'storage_warning';
  if (params.hasUnresolvedConflicts) return 'conflict_review';
  if (!params.isOnline) {
    return params.pendingUpdates > 0 ? 'offline_pending' : 'local_saved';
  }
  if (params.isSyncing) return 'syncing';
  if (params.pendingUpdates === 0 && params.localPersisted) return 'fully_synced';
  return 'local_saved';
}
