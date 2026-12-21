import * as Y from 'yjs';
import { FileId, ProjectId, TenantId, getFileRoomName } from '@offlinemesh/contracts';
import { createFileDoc } from '../document/index.js';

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
      doc: createFileDoc(fileId, roomName),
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
