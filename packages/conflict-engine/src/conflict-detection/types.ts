import {
  CheckpointId,
  ConflictClass,
  ConflictId,
  ConflictRecord,
  ConflictStatus,
  FileId,
  ProjectId,
} from '@offlinemesh/contracts';
import {
  ProjectFileSnapshot,
  SemanticConflictFinding,
  SemanticIssue,
} from '@offlinemesh/semantic-analysis';
import { DiffHunk } from '../three-way-merge/index.js';
import { ResolutionOption } from '../recovery/index.js';

export const DETECTOR_VERSION = '1.2.0';

export type ConflictSeverity = 'none' | 'info' | 'warning' | 'error' | 'critical';
export type RiskClassification = 'clean' | 'possible_semantic_risk' | 'confirmed_conflict';

export interface CrdtRevisionMetadata {
  baseCheckpointId?: CheckpointId;
  baseStateVector?: string;
  localStateVector?: string;
  remoteStateVector?: string;
  localActorId?: string;
  remoteActorId?: string;
  /**
   * Indicates how the three snapshots were obtained.
   * 'merged_only' signals that only a post-Yjs merged document was available,
   * in which case original branches cannot be reconstructed.
   */
  snapshotSource: 'preserved_revisions' | 'checkpoint_pair' | 'merged_only';
}

export interface ThreeWayMergeInput {
  projectId: ProjectId;
  fileId: FileId;
  filePath: string;
  language: string;
  baseContent: string;
  localContent: string;
  remoteContent: string;
  /**
   * Explicit file-deletion flags for this file on each branch. Text content
   * alone cannot distinguish "deleted" from "edited to empty"; callers that
   * delete a manifest entry must set the matching flag so delete-vs-edit,
   * agreed deletion, dependent-import breakage, and suggestedDeletion are
   * classified correctly.
   */
  localDeleted?: boolean;
  remoteDeleted?: boolean;
  projectContext?: {
    baseFiles?: ProjectFileSnapshot[];
    localFiles?: ProjectFileSnapshot[];
    remoteFiles?: ProjectFileSnapshot[];
  };
  revisionMetadata?: CrdtRevisionMetadata;
}

export interface AffectedCodeRange {
  source: 'local' | 'remote' | 'overlap' | 'semantic';
  startLine: number;
  endLine: number;
  kind: 'insert' | 'delete' | 'replace' | 'semantic';
  description: string;
}

export interface CrossFileImpact {
  sourceFileId: FileId;
  sourceFilePath: string;
  targetFileId?: FileId;
  symbolName?: string;
  line: number;
  kind: SemanticIssue['kind'];
  message: string;
  uncertain: boolean;
}

export interface ConflictReport {
  conflictId: ConflictId;
  projectId: ProjectId;
  fileId: FileId;
  filePath: string;
  language: string;
  hasConflict: boolean;
  /**
   * Distinguishes deterministic conflicts from heuristic possible semantic risks
   * that require human review but do not by themselves prove a broken merge.
   */
  riskClassification: RiskClassification;
  conflictKind: ConflictClass | 'none';
  severity: ConflictSeverity;
  resolutionStatus: ConflictStatus;
  baseContent: string;
  localContent: string;
  remoteContent: string;
  suggestedMergedContent?: string;
  /** True when the only safe resolution is accepting a file deletion (one branch deleted, other unchanged). */
  suggestedDeletion: boolean;
  canAutoMerge: boolean;
  localDiffs: DiffHunk[];
  remoteDiffs: DiffHunk[];
  affectedRanges: AffectedCodeRange[];
  affectedSymbols: string[];
  semanticFindings: SemanticConflictFinding[];
  crossFileImpacts: CrossFileImpact[];
  explanation: string;
  evidence: string[];
  resolutionOptions: ResolutionOption[];
  detectorVersion: string;
  uncertain: boolean;
  limitations: string[];
  revisionMetadata?: CrdtRevisionMetadata;
}

/**
 * Runtime view of a ConflictRecord enriched with the report metadata that the
 * frozen @offlinemesh/contracts ConflictRecord cannot carry as typed fields.
 * Extra fields are additive; the object remains a valid ConflictRecord for
 * ConflictPanel, persistence, and existing callers.
 */
export interface ConflictRecordView extends ConflictRecord {
  riskClassification: RiskClassification;
  hasConflict: boolean;
  uncertain: boolean;
  suggestedDeletion: boolean;
}
