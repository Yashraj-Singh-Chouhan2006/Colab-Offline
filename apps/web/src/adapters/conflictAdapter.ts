import {
  ConflictClass,
  ConflictId,
  ConflictRecord,
  FileId,
  ProjectId,
  ResolutionStrategy,
  UserId,
} from '@offlinemesh/contracts';

/**
 * Frontend-facing representation of Developer 4's `ConflictReport` contract.
 * Reuses canonical types from `@offlinemesh/contracts` — never redefines them.
 *
 * Integration contract (Developer 4 — `@offlinemesh/conflict-engine`):
 * Once `ConflictReport` is exported from `@offlinemesh/conflict-engine`, this
 * type can be directly re-exported / aliased to Developer 4's package type.
 */
export interface ConflictReport {
  conflictId: ConflictId;
  projectId: ProjectId;
  fileId: FileId;
  filePath?: string;
  conflictKind: ConflictClass;
  detectorVersion: string;
  status: ConflictRecord['status'];
  severity: 'low' | 'medium' | 'high' | 'critical';
  summary: string;
  confidence?: number;
  evidence: string[];
  affectedRangeStart?: number;
  affectedRangeEnd?: number;
  baseContent: string | null;
  localContent: string | null;
  remoteContent: string | null;
  mergedContent: string | null;
  resolutionStrategy?: ResolutionStrategy;
  resolvedBy?: UserId;
  resolvedAt?: string;
  record: ConflictRecord;
}

/**
 * Typed adapter boundary for consuming conflicts from `@offlinemesh/conflict-engine`.
 * The frontend does NOT implement any conflict detection algorithm.
 */
export interface ConflictEngineAdapter {
  listReports(projectId: ProjectId): Promise<ConflictReport[]> | ConflictReport[];
  resolveConflict(
    conflictId: ConflictId,
    strategy: ResolutionStrategy,
    actorId: UserId,
  ): Promise<ConflictRecord> | ConflictRecord;
  dismissConflict?(
    conflictId: ConflictId,
    actorId: UserId,
  ): Promise<ConflictRecord> | ConflictRecord;
}

export interface ConflictStats {
  total: number;
  open: number;
  resolved: number;
  byKind: Partial<Record<ConflictClass, number>>;
}

function inferSeverity(kind: ConflictClass): ConflictReport['severity'] {
  switch (kind) {
    case 'delete_vs_edit':
    case 'refactor_transaction':
      return 'critical';
    case 'text_overlap':
    case 'semantic_cross_file':
      return 'high';
    case 'manifest_path':
      return 'medium';
    case 'non_overlap_same_file':
      return 'low';
  }
}

export function getConflictKindLabel(kind: ConflictClass): string {
  switch (kind) {
    case 'text_overlap':
      return 'Overlapping Edit';
    case 'non_overlap_same_file':
      return 'Concurrent Same File';
    case 'semantic_cross_file':
      return 'Cross-File Semantic';
    case 'manifest_path':
      return 'Path Collision';
    case 'delete_vs_edit':
      return 'Delete vs Edit';
    case 'refactor_transaction':
      return 'Refactor Transaction';
  }
}

/**
 * Adapts a canonical `ConflictRecord` + snapshot lookup into a UI-ready `ConflictReport`.
 * Pure presentation mapping — performs no conflict detection.
 */
export function toConflictReport(
  record: ConflictRecord,
  getSnapshot: (ref: string) => string | undefined,
  filePath?: string,
): ConflictReport {
  const lineRange =
    record.affectedRangeStart !== undefined
      ? record.affectedRangeEnd !== undefined && record.affectedRangeEnd !== record.affectedRangeStart
        ? `lines ${record.affectedRangeStart}–${record.affectedRangeEnd}`
        : `line ${record.affectedRangeStart}`
      : null;

  return {
    conflictId: record.conflictId,
    projectId: record.projectId,
    fileId: record.fileId,
    filePath,
    conflictKind: record.conflictKind,
    detectorVersion: record.detectorVersion,
    status: record.status,
    severity: inferSeverity(record.conflictKind),
    summary: lineRange
      ? `${getConflictKindLabel(record.conflictKind)} at ${lineRange}`
      : getConflictKindLabel(record.conflictKind),
    confidence: record.confidence,
    evidence: record.evidence ?? [],
    affectedRangeStart: record.affectedRangeStart,
    affectedRangeEnd: record.affectedRangeEnd,
    baseContent: getSnapshot(record.baseContentRef) ?? null,
    localContent: getSnapshot(record.localContentRef) ?? null,
    remoteContent: getSnapshot(record.remoteContentRef) ?? null,
    mergedContent: record.mergedContentRef ? (getSnapshot(record.mergedContentRef) ?? null) : null,
    resolutionStrategy: record.resolutionStrategy,
    resolvedBy: record.resolvedBy,
    resolvedAt: record.resolvedAt,
    record,
  };
}

export function filterOpenConflicts(reports: ConflictReport[]): ConflictReport[] {
  return reports.filter((r) => r.status !== 'resolved' && r.status !== 'dismissed');
}

export function computeConflictStats(reports: ConflictReport[]): ConflictStats {
  const byKind: Partial<Record<ConflictClass, number>> = {};
  let open = 0;
  let resolved = 0;

  for (const r of reports) {
    byKind[r.conflictKind] = (byKind[r.conflictKind] ?? 0) + 1;
    if (r.status === 'resolved' || r.status === 'dismissed') {
      resolved += 1;
    } else {
      open += 1;
    }
  }

  return { total: reports.length, open, resolved, byKind };
}
