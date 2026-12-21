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
  analyzeProjectSemantics,
  analyzeThreeWaySemantics,
  isSupportedLanguage,
  parseSourceFile,
} from '@offlinemesh/semantic-analysis';
import {
  DiffHunk,
  LineRange,
  computeChangedLineRange,
  performThreeWayMerge,
  rangesOverlap,
} from '../three-way-merge/index.js';
import { RECOVERY_OPTIONS, ResolutionOption } from '../recovery/index.js';

export const DETECTOR_VERSION = '1.0.0';

export type ConflictSeverity = 'none' | 'info' | 'warning' | 'error' | 'critical';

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
  conflictKind: ConflictClass | 'none';
  severity: ConflictSeverity;
  resolutionStatus: ConflictStatus;
  baseContent: string;
  localContent: string;
  remoteContent: string;
  suggestedMergedContent?: string;
  canAutoMerge: boolean;
  localDiffs: DiffHunk[];
  remoteDiffs: DiffHunk[];
  affectedRanges: AffectedCodeRange[];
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
 * Deterministic FNV-1a 64-bit-like hex hash so identical inputs always yield the same conflictId.
 */
function deterministicConflictId(input: ThreeWayMergeInput): ConflictId {
  const payload = [
    input.projectId,
    input.fileId,
    input.filePath,
    input.language,
    input.baseContent,
    input.localContent,
    input.remoteContent,
    String(Boolean(input.localDeleted)),
    String(Boolean(input.remoteDeleted)),
  ].join('\u0000');

  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    const ch = payload.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `conflict-${hex1}${hex2}`;
}

/**
 * Classifies concurrent edits on the same file against a common base (TRD §6.1 & §6.3).
 * Kept for backwards compatibility with existing callers/tests.
 */
export function classifyFileEditConflict(
  baseText: string,
  localText: string,
  remoteText: string,
): {
  conflictKind: ConflictClass;
  overlap: boolean;
  localRange: LineRange | null;
  remoteRange: LineRange | null;
} {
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

function buildCrossFileImpacts(
  input: ThreeWayMergeInput,
  candidateContent: string | null,
): CrossFileImpact[] {
  const impacts: CrossFileImpact[] = [];
  if (!input.projectContext) return impacts;

  const { localFiles, remoteFiles } = input.projectContext;
  if (!localFiles && !remoteFiles) return impacts;

  // Build merged project view substituting candidateContent (or local/remote) for the target file
  const fileMap = new Map<FileId, ProjectFileSnapshot>();
  for (const f of remoteFiles ?? []) fileMap.set(f.fileId, f);
  for (const f of localFiles ?? []) fileMap.set(f.fileId, f);

  if (input.localDeleted || input.remoteDeleted) {
    // If file is deleted in one branch, check if other files in remote/local still import it
    fileMap.delete(input.fileId);
  } else if (candidateContent !== null) {
    fileMap.set(input.fileId, {
      fileId: input.fileId,
      filePath: input.filePath,
      language: input.language,
      content: candidateContent,
    });
  }

  const index = analyzeProjectSemantics(Array.from(fileMap.values()));
  for (const issue of index.issues) {
    const involvesTarget =
      issue.fileId === input.fileId || issue.targetFileId === input.fileId;
    if (involvesTarget && issue.kind !== 'syntax_error') {
      impacts.push({
        sourceFileId: issue.fileId,
        sourceFilePath: issue.filePath,
        targetFileId: issue.targetFileId,
        symbolName: issue.symbolName,
        line: issue.line,
        kind: issue.kind,
        message: issue.message,
        uncertain: issue.uncertain,
      });
    }
  }

  return impacts;
}

/**
 * Deterministic code-aware three-way merge & conflict analyzer.
 * Preserves base, local, and remote revisions verbatim and never mutates any Y.Doc.
 */
export function analyzeThreeWayMerge(input: ThreeWayMergeInput): ConflictReport {
  const conflictId = deterministicConflictId(input);
  const limitations: string[] = [];

  // Guard against missing true branch snapshots (Phase 5 technical limitation)
  if (input.revisionMetadata?.snapshotSource === 'merged_only') {
    return {
      conflictId,
      projectId: input.projectId,
      fileId: input.fileId,
      filePath: input.filePath,
      language: input.language,
      hasConflict: true,
      conflictKind: 'text_overlap',
      severity: 'warning',
      resolutionStatus: 'detected',
      baseContent: input.baseContent,
      localContent: input.localContent,
      remoteContent: input.remoteContent,
      canAutoMerge: false,
      localDiffs: [],
      remoteDiffs: [],
      affectedRanges: [],
      semanticFindings: [],
      crossFileImpacts: [],
      explanation:
        'Only a post-CRDT merged snapshot was provided; original local and remote offline branches cannot be reconstructed from a merged Y.Text alone.',
      evidence: ['revisionMetadata.snapshotSource === "merged_only"'],
      resolutionOptions: RECOVERY_OPTIONS,
      detectorVersion: DETECTOR_VERSION,
      uncertain: true,
      limitations: [
        'Yjs merges concurrent operations before analysis; preserved base/local/remote checkpoints are required for exact three-way analysis.',
      ],
      revisionMetadata: input.revisionMetadata,
    };
  }

  // Handle delete-vs-edit conflicts explicitly
  const localEdited = input.localContent !== input.baseContent;
  const remoteEdited = input.remoteContent !== input.baseContent;
  if ((input.localDeleted && remoteEdited) || (input.remoteDeleted && localEdited)) {
    const deletedBranch = input.localDeleted ? 'local' : 'remote';
    const editedBranch = input.localDeleted ? 'remote' : 'local';
    const diffs = input.localDeleted
      ? performThreeWayMerge(input.baseContent, input.baseContent, input.remoteContent).remoteHunks
      : performThreeWayMerge(input.baseContent, input.localContent, input.baseContent).localHunks;

    const crossFileImpacts = buildCrossFileImpacts(input, null);

    return {
      conflictId,
      projectId: input.projectId,
      fileId: input.fileId,
      filePath: input.filePath,
      language: input.language,
      hasConflict: true,
      conflictKind: 'delete_vs_edit',
      severity: 'critical',
      resolutionStatus: 'detected',
      baseContent: input.baseContent,
      localContent: input.localContent,
      remoteContent: input.remoteContent,
      canAutoMerge: false,
      localDiffs: input.localDeleted ? [] : diffs,
      remoteDiffs: input.remoteDeleted ? [] : diffs,
      affectedRanges: diffs.map((h) => ({
        source: editedBranch,
        startLine: h.baseStartLine,
        endLine: Math.max(h.baseStartLine, h.baseEndLine),
        kind: h.kind,
        description: `${editedBranch} ${h.kind} at lines ${h.baseStartLine}-${Math.max(h.baseStartLine, h.baseEndLine)} while ${deletedBranch} deleted the file.`,
      })),
      semanticFindings: [
        {
          kind: 'delete_vs_modify',
          severity: 'error',
          message: `File "${input.filePath}" was deleted in ${deletedBranch} while modified in ${editedBranch}.`,
          affectedLines: diffs.map((h) => h.baseStartLine),
          uncertain: false,
        },
      ],
      crossFileImpacts,
      explanation: `Concurrent deletion vs modification: ${deletedBranch} deleted "${input.filePath}" while ${editedBranch} modified it. Manual recovery is required to avoid silent data loss.`,
      evidence: [
        `${deletedBranch}Deleted=true`,
        `${editedBranch}Modified=${diffs.length} hunk(s)`,
        ...crossFileImpacts.map((c) => c.message),
      ],
      resolutionOptions: RECOVERY_OPTIONS,
      detectorVersion: DETECTOR_VERSION,
      uncertain: false,
      limitations,
      revisionMetadata: input.revisionMetadata,
    };
  }

  // Phase 1: Three-way line-level diff & merge
  const mergeResult = performThreeWayMerge(
    input.baseContent,
    input.localContent,
    input.remoteContent,
  );

  const affectedRanges: AffectedCodeRange[] = [];
  for (const h of mergeResult.localHunks) {
    affectedRanges.push({
      source: 'local',
      startLine: h.baseStartLine,
      endLine: Math.max(h.baseStartLine, h.baseEndLine),
      kind: h.kind,
      description: `Local ${h.kind} (base lines ${h.baseStartLine}-${Math.max(h.baseStartLine, h.baseEndLine)})`,
    });
  }
  for (const h of mergeResult.remoteHunks) {
    affectedRanges.push({
      source: 'remote',
      startLine: h.baseStartLine,
      endLine: Math.max(h.baseStartLine, h.baseEndLine),
      kind: h.kind,
      description: `Remote ${h.kind} (base lines ${h.baseStartLine}-${Math.max(h.baseStartLine, h.baseEndLine)})`,
    });
  }
  for (const ov of mergeResult.overlappingConflicts) {
    affectedRanges.push({
      source: 'overlap',
      startLine: ov.baseStartLine,
      endLine: Math.max(ov.baseStartLine, ov.baseEndLine),
      kind: ov.localHunk.kind,
      description: ov.reason,
    });
  }

  // Phase 2: Code-aware semantic analysis (JS/TS via TypeScript Compiler API)
  const supported = isSupportedLanguage(input.language, input.filePath);
  if (!supported) {
    limitations.push(
      `Language "${input.language}" is not supported for AST/semantic analysis; only line-level three-way merge was performed.`,
    );
  }

  const baseAst = parseSourceFile({
    fileId: input.fileId,
    filePath: input.filePath,
    language: input.language,
    content: input.baseContent,
  });
  const localAst = parseSourceFile({
    fileId: input.fileId,
    filePath: input.filePath,
    language: input.language,
    content: input.localContent,
  });
  const remoteAst = parseSourceFile({
    fileId: input.fileId,
    filePath: input.filePath,
    language: input.language,
    content: input.remoteContent,
  });

  const semanticThreeWay = analyzeThreeWaySemantics({
    base: baseAst,
    local: localAst,
    remote: remoteAst,
  });

  const semanticFindings = [...semanticThreeWay.findings];

  // Validate syntax of candidate merged result when text merge succeeded
  let mergedHasSyntaxErrors = false;
  if (!mergeResult.hasTextConflict && mergeResult.mergedContent !== null && supported) {
    const mergedAst = parseSourceFile({
      fileId: input.fileId,
      filePath: input.filePath,
      language: input.language,
      content: mergeResult.mergedContent,
    });
    for (const diag of mergedAst.diagnostics) {
      mergedHasSyntaxErrors = true;
      semanticFindings.push({
        kind: 'syntax_error',
        severity: 'error',
        message: `Merged result has syntax error at line ${diag.line}: ${diag.message}`,
        affectedLines: [diag.line],
        uncertain: false,
      });
    }
  }

  for (const f of semanticFindings) {
    for (const line of f.affectedLines) {
      affectedRanges.push({
        source: 'semantic',
        startLine: line,
        endLine: line,
        kind: 'semantic',
        description: f.message,
      });
    }
  }

  // Cross-file dependency & symbol impact analysis
  const crossFileImpacts = buildCrossFileImpacts(
    input,
    mergeResult.mergedContent ?? input.localContent,
  );

  // Determine overall conflict classification & safety
  const hasBlockingSemanticError = semanticFindings.some(
    (f) => f.severity === 'error' && !f.uncertain,
  );
  const hasCrossFileBreakage = crossFileImpacts.some(
    (c) => !c.uncertain && (c.kind === 'broken_import' || c.kind === 'missing_export' || c.kind === 'signature_mismatch'),
  );
  const uncertain = !supported || semanticFindings.some((f) => f.uncertain);

  const hasConflict =
    mergeResult.hasTextConflict ||
    hasBlockingSemanticError ||
    hasCrossFileBreakage ||
    mergedHasSyntaxErrors;

  const canAutoMerge =
    !hasConflict &&
    mergeResult.mergedContent !== null &&
    !mergedHasSyntaxErrors;

  let conflictKind: ConflictClass | 'none' = 'none';
  if (mergeResult.hasTextConflict) {
    conflictKind = 'text_overlap';
  } else if (hasCrossFileBreakage) {
    conflictKind = 'semantic_cross_file';
  } else if (hasBlockingSemanticError) {
    conflictKind = 'semantic_cross_file';
  } else if (mergeResult.localHunks.length > 0 && mergeResult.remoteHunks.length > 0) {
    conflictKind = 'non_overlap_same_file';
  }

  let severity: ConflictSeverity = 'none';
  if (mergeResult.hasTextConflict || hasBlockingSemanticError || hasCrossFileBreakage) {
    severity = 'error';
  } else if (semanticFindings.some((f) => f.severity === 'warning')) {
    severity = 'warning';
  } else if (conflictKind === 'non_overlap_same_file') {
    severity = 'info';
  }

  const evidence: string[] = [];
  for (const ov of mergeResult.overlappingConflicts) evidence.push(ov.reason);
  for (const sf of semanticFindings) evidence.push(sf.message);
  for (const cf of crossFileImpacts) evidence.push(cf.message);

  let explanation: string;
  if (!hasConflict) {
    if (mergeResult.localHunks.length === 0 && mergeResult.remoteHunks.length === 0) {
      explanation = 'No changes detected between base, local, and remote revisions.';
    } else if (conflictKind === 'non_overlap_same_file') {
      explanation =
        'Local and remote modified non-overlapping regions; three-way merge succeeded with no detected semantic or syntax conflicts.';
    } else {
      explanation = 'Only one branch modified the file or both branches made identical changes.';
    }
  } else {
    const parts: string[] = [];
    if (mergeResult.hasTextConflict) {
      parts.push(`${mergeResult.overlappingConflicts.length} overlapping text region(s)`);
    }
    if (hasBlockingSemanticError) {
      parts.push('semantic/syntax conflict(s)');
    }
    if (hasCrossFileBreakage) {
      parts.push(`${crossFileImpacts.length} cross-file symbol/import breakage(s)`);
    }
    explanation = `Conflict detected in "${input.filePath}": ${parts.join(', ')}. Original base, local, and remote revisions are preserved for explicit recovery.`;
  }

  return {
    conflictId,
    projectId: input.projectId,
    fileId: input.fileId,
    filePath: input.filePath,
    language: input.language,
    hasConflict,
    conflictKind,
    severity,
    resolutionStatus: hasConflict ? 'detected' : 'resolved',
    baseContent: input.baseContent,
    localContent: input.localContent,
    remoteContent: input.remoteContent,
    suggestedMergedContent: canAutoMerge ? (mergeResult.mergedContent ?? undefined) : undefined,
    canAutoMerge,
    localDiffs: mergeResult.localHunks,
    remoteDiffs: mergeResult.remoteHunks,
    affectedRanges,
    semanticFindings,
    crossFileImpacts,
    explanation,
    evidence,
    resolutionOptions: RECOVERY_OPTIONS,
    detectorVersion: DETECTOR_VERSION,
    uncertain,
    limitations,
    revisionMetadata: input.revisionMetadata,
  };
}

/**
 * Converts a ConflictReport into a canonical @offlinemesh/contracts ConflictRecord
 * for persistence in ConflictJournal and consumption by Developer 1's ConflictPanel.
 */
export function toConflictRecord(report: ConflictReport): ConflictRecord {
  const firstRange = report.affectedRanges[0];
  return {
    conflictId: report.conflictId,
    projectId: report.projectId,
    fileId: report.fileId,
    baseCheckpointId: report.revisionMetadata?.baseCheckpointId,
    baseStateVector: report.revisionMetadata?.baseStateVector,
    baseContentRef: `snap:${report.conflictId}:base`,
    localContentRef: `snap:${report.conflictId}:local`,
    remoteContentRef: `snap:${report.conflictId}:remote`,
    mergedContentRef: report.suggestedMergedContent
      ? `snap:${report.conflictId}:merged`
      : undefined,
    affectedRangeStart: firstRange?.startLine,
    affectedRangeEnd: firstRange?.endLine,
    conflictKind: report.conflictKind === 'none' ? 'non_overlap_same_file' : report.conflictKind,
    detectorVersion: report.detectorVersion,
    confidence: report.uncertain ? 0.5 : 1.0,
    evidence: report.evidence,
    status: report.resolutionStatus,
  };
}
