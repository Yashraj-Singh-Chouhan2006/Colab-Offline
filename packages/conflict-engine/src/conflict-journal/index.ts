import {
  ConflictClass,
  ConflictId,
  ConflictRecord,
  FileId,
  ProjectId,
  ResolutionStrategy,
  UserId,
} from '@offlinemesh/contracts';
import { DETECTOR_VERSION } from '../conflict-detection/index.js';
import { SnapshotBundle } from '../three-way-merge/index.js';

/**
 * In-memory conflict journal (TRD §3.1 & §6.2).
 * Preserves immutable references to base/local/remote/merged snapshots; never deletes source snapshots on resolution.
 */
export class ConflictJournal {
  private readonly records = new Map<ConflictId, ConflictRecord>();
  private readonly snapshots = new Map<string, string>();

  recordConflict(params: {
    projectId: ProjectId;
    fileId: FileId;
    conflictKind: ConflictClass;
    bundle: SnapshotBundle;
    affectedRangeStart?: number;
    affectedRangeEnd?: number;
    evidence?: string[];
  }): ConflictRecord {
    const conflictId = crypto.randomUUID();
    const baseContentRef = `snap:${conflictId}:base`;
    const localContentRef = `snap:${conflictId}:local`;
    const remoteContentRef = `snap:${conflictId}:remote`;
    const mergedContentRef = `snap:${conflictId}:merged`;

    this.snapshots.set(baseContentRef, params.bundle.baseContent);
    this.snapshots.set(localContentRef, params.bundle.localContent);
    this.snapshots.set(remoteContentRef, params.bundle.remoteContent);
    this.snapshots.set(mergedContentRef, params.bundle.mergedContent);

    const record: ConflictRecord = {
      conflictId,
      projectId: params.projectId,
      fileId: params.fileId,
      baseContentRef,
      localContentRef,
      remoteContentRef,
      mergedContentRef,
      affectedRangeStart: params.affectedRangeStart,
      affectedRangeEnd: params.affectedRangeEnd,
      conflictKind: params.conflictKind,
      detectorVersion: DETECTOR_VERSION,
      evidence: params.evidence,
      status: 'detected',
    };

    this.records.set(conflictId, record);
    return record;
  }

  /**
   * Resolves a conflict while retaining all original candidate snapshots (TRD §6.4).
   */
  resolveConflict(
    conflictId: ConflictId,
    strategy: ResolutionStrategy,
    actorId: UserId,
  ): ConflictRecord {
    const existing = this.records.get(conflictId);
    if (!existing) {
      throw new Error(`Conflict record not found: ${conflictId}`);
    }
    const resolved: ConflictRecord = {
      ...existing,
      status: 'resolved',
      resolutionStrategy: strategy,
      resolvedBy: actorId,
      resolvedAt: new Date().toISOString(),
    };
    this.records.set(conflictId, resolved);
    return resolved;
  }

  getRecord(conflictId: ConflictId): ConflictRecord | undefined {
    return this.records.get(conflictId);
  }

  getSnapshot(ref: string): string | undefined {
    return this.snapshots.get(ref);
  }

  listByProject(projectId: ProjectId): ConflictRecord[] {
    return Array.from(this.records.values()).filter((r) => r.projectId === projectId);
  }
}
