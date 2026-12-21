import {
  ConflictClass,
  ConflictId,
  ConflictRecord,
  FileId,
  ProjectId,
  ResolutionStrategy,
  UserId,
} from '@offlinemesh/contracts';
import {
  ConflictReport,
  DETECTOR_VERSION,
  toConflictRecord,
} from '../conflict-detection/index.js';
import { RecoveryResult, applyResolutionStrategy } from '../recovery/index.js';
import { SnapshotBundle } from '../three-way-merge/index.js';

/**
 * In-memory conflict journal (TRD §3.1 & §6.2).
 * Preserves immutable references to base/local/remote/merged snapshots;
 * never deletes source snapshots on resolution.
 */
export class ConflictJournal {
  private readonly records = new Map<ConflictId, ConflictRecord>();
  private readonly snapshots = new Map<string, string>();
  private readonly reports = new Map<ConflictId, ConflictReport>();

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
   * Records a full ConflictReport from analyzeThreeWayMerge, preserving all snapshots
   * and returning a ConflictRecord compatible with Developer 1's ConflictPanel.
   */
  recordFromReport(report: ConflictReport): ConflictRecord {
    const record = toConflictRecord(report);
    this.snapshots.set(record.baseContentRef, report.baseContent);
    this.snapshots.set(record.localContentRef, report.localContent);
    this.snapshots.set(record.remoteContentRef, report.remoteContent);
    if (record.mergedContentRef && report.suggestedMergedContent !== undefined) {
      this.snapshots.set(record.mergedContentRef, report.suggestedMergedContent);
    }
    this.records.set(record.conflictId, record);
    this.reports.set(record.conflictId, report);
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

  /**
   * Resolves a recorded conflict and returns the full RecoveryResult
   * (including recoverable copy for keep_both) while preserving all original revisions.
   */
  recoverConflict(params: {
    conflictId: ConflictId;
    strategy: ResolutionStrategy;
    actorId: UserId;
    manualMergedContent?: string;
    filePath?: string;
  }): { record: ConflictRecord; recovery: RecoveryResult } {
    const existing = this.records.get(params.conflictId);
    if (!existing) {
      throw new Error(`Conflict record not found: ${params.conflictId}`);
    }

    const baseContent = this.snapshots.get(existing.baseContentRef) ?? '';
    const localContent = this.snapshots.get(existing.localContentRef) ?? '';
    const remoteContent = this.snapshots.get(existing.remoteContentRef) ?? '';
    const report = this.reports.get(params.conflictId);
    const filePath = params.filePath ?? report?.filePath ?? existing.fileId;

    const recovery = applyResolutionStrategy({
      conflictId: params.conflictId,
      fileId: existing.fileId,
      filePath,
      baseContent,
      localContent,
      remoteContent,
      strategy: params.strategy,
      actorId: params.actorId,
      manualMergedContent: params.manualMergedContent,
    });

    const resolvedRef = `snap:${params.conflictId}:resolved`;
    this.snapshots.set(resolvedRef, recovery.resolvedContent);

    const record: ConflictRecord = {
      ...existing,
      mergedContentRef: resolvedRef,
      status: 'resolved',
      resolutionStrategy: params.strategy,
      resolvedBy: params.actorId,
      resolvedAt: recovery.resolvedAt,
    };
    this.records.set(params.conflictId, record);

    return { record, recovery };
  }

  getRecord(conflictId: ConflictId): ConflictRecord | undefined {
    return this.records.get(conflictId);
  }

  getReport(conflictId: ConflictId): ConflictReport | undefined {
    return this.reports.get(conflictId);
  }

  getSnapshot(ref: string): string | undefined {
    return this.snapshots.get(ref);
  }

  listByProject(projectId: ProjectId): ConflictRecord[] {
    return Array.from(this.records.values()).filter((r) => r.projectId === projectId);
  }
}
