import {
  ConflictClass,
  ConflictId,
  ConflictRecord,
  FileId,
  ProjectId,
  ResolutionStrategy,
  UserId,
} from '@offlinemesh/shared-types';

export const DETECTOR_VERSION = '0.1.0-mvp';

export interface SnapshotBundle {
  baseContent: string;
  localContent: string;
  remoteContent: string;
  mergedContent: string;
}

export interface LineRange {
  startLine: number;
  endLine: number;
}

/**
 * Computes changed line range relative to base text for simple overlap detection.
 */
export function computeChangedLineRange(baseText: string, candidateText: string): LineRange | null {
  if (baseText === candidateText) return null;
  const baseLines = baseText.split('\n');
  const candLines = candidateText.split('\n');

  let start = 0;
  while (start < baseLines.length && start < candLines.length && baseLines[start] === candLines[start]) {
    start += 1;
  }

  let baseEnd = baseLines.length - 1;
  let candEnd = candLines.length - 1;
  while (baseEnd >= start && candEnd >= start && baseLines[baseEnd] === candLines[candEnd]) {
    baseEnd -= 1;
    candEnd -= 1;
  }

  return {
    startLine: start + 1,
    endLine: Math.max(start + 1, candEnd + 1),
  };
}

export function rangesOverlap(a: LineRange | null, b: LineRange | null): boolean {
  if (!a || !b) return false;
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}

/**
 * Classifies concurrent edits on the same file against a common base (TRD §6.1 & §6.3).
 */
export function classifyFileEditConflict(
  baseText: string,
  localText: string,
  remoteText: string,
): { conflictKind: ConflictClass; overlap: boolean; localRange: LineRange | null; remoteRange: LineRange | null } {
  const localRange = computeChangedLineRange(baseText, localText);
  const remoteRange = computeChangedLineRange(baseText, remoteText);
  const overlap = rangesOverlap(localRange, remoteRange);

  return {
    conflictKind: overlap ? 'text_overlap' : 'non_overlap_same_file',
    overlap,
    localRange,
    remoteRange,
  };
}

/**
 * In-memory conflict journal skeleton (TRD §3.1 & §6.2).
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
