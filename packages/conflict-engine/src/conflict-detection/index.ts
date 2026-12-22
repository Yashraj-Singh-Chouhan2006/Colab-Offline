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
  computeLineDiffHunks,
  performThreeWayMerge,
  rangesOverlap,
} from '../three-way-merge/index.js';
import { RECOVERY_OPTIONS, ResolutionOption } from '../recovery/index.js';

export const DETECTOR_VERSION = '1.1.0';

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
  forceUncertain = false,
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
        uncertain: issue.uncertain || forceUncertain,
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
      riskClassification: 'confirmed_conflict',
      conflictKind: 'text_overlap',
      severity: 'warning',
      resolutionStatus: 'detected',
      baseContent: input.baseContent,
      localContent: input.localContent,
      remoteContent: input.remoteContent,
      suggestedDeletion: false,
      canAutoMerge: false,
      localDiffs: [],
      remoteDiffs: [],
      affectedRanges: [],
      affectedSymbols: [],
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

  // Handle delete-vs-edit / agreed-deletion cases explicitly
  const localDeleted = Boolean(input.localDeleted);
  const remoteDeleted = Boolean(input.remoteDeleted);
  const localEdited = input.localContent !== input.baseContent;
  const remoteEdited = input.remoteContent !== input.baseContent;

  const isCrossFileBreakage = (impacts: CrossFileImpact[]) =>
    impacts.some(
      (c) =>
        !c.uncertain &&
        (c.kind === 'broken_import' ||
          c.kind === 'missing_export' ||
          c.kind === 'signature_mismatch'),
    );

  if (localDeleted && remoteDeleted) {
    const deletedDiffs = computeLineDiffHunks(input.baseContent, '');
    const crossFileImpacts = buildCrossFileImpacts(input, null);
    const crossFileBreakage = isCrossFileBreakage(crossFileImpacts);
    return {
      conflictId,
      projectId: input.projectId,
      fileId: input.fileId,
      filePath: input.filePath,
      language: input.language,
      hasConflict: crossFileBreakage,
      riskClassification: crossFileBreakage ? 'confirmed_conflict' : 'clean',
      conflictKind: crossFileBreakage ? 'semantic_cross_file' : 'none',
      severity: crossFileBreakage ? 'error' : 'none',
      resolutionStatus: crossFileBreakage ? 'detected' : 'resolved',
      baseContent: input.baseContent,
      localContent: input.localContent,
      remoteContent: input.remoteContent,
      suggestedDeletion: !crossFileBreakage,
      canAutoMerge: !crossFileBreakage,
      localDiffs: deletedDiffs,
      remoteDiffs: deletedDiffs,
      affectedRanges: deletedDiffs.map((h) => ({
        source: 'overlap',
        startLine: h.baseStartLine,
        endLine: Math.max(h.baseStartLine, h.baseEndLine),
        kind: h.kind,
        description: `Both branches deleted "${input.filePath}".`,
      })),
      affectedSymbols: [],
      semanticFindings: [],
      crossFileImpacts,
      explanation: crossFileBreakage
        ? `Both branches deleted "${input.filePath}", but other project files still reference it or its exports.`
        : `Both local and remote deleted "${input.filePath}"; the deletion is consistent and does not discard unique work.`,
      evidence: [
        'localDeleted=true',
        'remoteDeleted=true',
        ...crossFileImpacts.map((c) => c.message),
      ],
      resolutionOptions: RECOVERY_OPTIONS,
      detectorVersion: DETECTOR_VERSION,
      uncertain: false,
      limitations,
      revisionMetadata: input.revisionMetadata,
    };
  }

  if (
    (localDeleted && !remoteDeleted && !remoteEdited) ||
    (remoteDeleted && !localDeleted && !localEdited)
  ) {
    const deletedBranch = localDeleted ? 'local' : 'remote';
    const keptBranch = localDeleted ? 'remote' : 'local';
    const deletedDiffs = computeLineDiffHunks(input.baseContent, '');
    const crossFileImpacts = buildCrossFileImpacts(input, null);
    const crossFileBreakage = isCrossFileBreakage(crossFileImpacts);
    return {
      conflictId,
      projectId: input.projectId,
      fileId: input.fileId,
      filePath: input.filePath,
      language: input.language,
      hasConflict: crossFileBreakage,
      riskClassification: crossFileBreakage ? 'confirmed_conflict' : 'clean',
      conflictKind: crossFileBreakage ? 'semantic_cross_file' : 'none',
      severity: crossFileBreakage ? 'error' : 'none',
      resolutionStatus: crossFileBreakage ? 'detected' : 'resolved',
      baseContent: input.baseContent,
      localContent: input.localContent,
      remoteContent: input.remoteContent,
      suggestedDeletion: !crossFileBreakage,
      canAutoMerge: !crossFileBreakage,
      localDiffs: localDeleted ? deletedDiffs : [],
      remoteDiffs: remoteDeleted ? deletedDiffs : [],
      affectedRanges: deletedDiffs.map((h) => ({
        source: deletedBranch,
        startLine: h.baseStartLine,
        endLine: Math.max(h.baseStartLine, h.baseEndLine),
        kind: h.kind,
        description: `${deletedBranch} deleted lines ${h.baseStartLine}-${Math.max(h.baseStartLine, h.baseEndLine)}; ${keptBranch} left the file unchanged.`,
      })),
      affectedSymbols: [],
      semanticFindings: [],
      crossFileImpacts,
      explanation: crossFileBreakage
        ? `"${input.filePath}" was deleted in ${deletedBranch} while unchanged in ${keptBranch}, but remaining project files still depend on it.`
        : `"${input.filePath}" was deleted in ${deletedBranch} and left unchanged in ${keptBranch}; the deletion can be accepted without conflicting edits.`,
      evidence: [
        `${deletedBranch}Deleted=true`,
        `${keptBranch}Modified=false`,
        ...crossFileImpacts.map((c) => c.message),
      ],
      resolutionOptions: RECOVERY_OPTIONS,
      detectorVersion: DETECTOR_VERSION,
      uncertain: false,
      limitations,
      revisionMetadata: input.revisionMetadata,
    };
  }

  if ((localDeleted && remoteEdited) || (remoteDeleted && localEdited)) {
    const deletedBranch = localDeleted ? 'local' : 'remote';
    const editedBranch = localDeleted ? 'remote' : 'local';
    const diffs = localDeleted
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
      riskClassification: 'confirmed_conflict',
      conflictKind: 'delete_vs_edit',
      severity: 'critical',
      resolutionStatus: 'detected',
      baseContent: input.baseContent,
      localContent: input.localContent,
      remoteContent: input.remoteContent,
      suggestedDeletion: false,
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
      affectedSymbols: [],
      semanticFindings: [
        {
          kind: 'delete_vs_modify',
          severity: 'error',
          message: `File "${input.filePath}" was deleted in ${deletedBranch} while modified in ${editedBranch}.`,
          affectedLines: diffs.map((h) => h.baseStartLine),
          uncertain: false,
          confirmed: true,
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
  if (input.projectContext) {
    limitations.push(
      'Cross-file impact analysis uses local snapshots for non-target files when present (otherwise remote snapshots); it does not three-way merge other files.',
    );
  }
  limitations.push(
    'Semantic findings are static TypeScript Compiler API heuristics without full project type-checking; they identify risks and do not guarantee runtime correctness.',
  );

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
        confirmed: true,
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

  // Cross-file dependency & symbol impact analysis. When no merged candidate exists,
  // impacts computed from the local fallback are explicitly marked uncertain.
  const crossFileImpacts = buildCrossFileImpacts(
    input,
    mergeResult.mergedContent ?? input.localContent,
    mergeResult.mergedContent === null,
  );

  // Determine overall conflict classification & safety
  const hasBlockingSemanticError = semanticFindings.some(
    (f) => f.severity === 'error' && !f.uncertain,
  );
  const hasSemanticRisk = semanticFindings.some(
    (f) => !f.confirmed && f.severity === 'warning',
  );
  const hasCrossFileBreakage = crossFileImpacts.some(
    (c) => !c.uncertain && (c.kind === 'broken_import' || c.kind === 'missing_export' || c.kind === 'signature_mismatch'),
  );
  const uncertain =
    !supported ||
    semanticFindings.some((f) => f.uncertain) ||
    crossFileImpacts.some((c) => c.uncertain);

  const hasConflict =
    mergeResult.hasTextConflict ||
    hasBlockingSemanticError ||
    hasCrossFileBreakage ||
    mergedHasSyntaxErrors;

  const riskClassification: RiskClassification = hasConflict
    ? 'confirmed_conflict'
    : hasSemanticRisk
      ? 'possible_semantic_risk'
      : 'clean';

  const canProvideTextMerge =
    !mergeResult.hasTextConflict &&
    mergeResult.mergedContent !== null &&
    !hasBlockingSemanticError &&
    !hasCrossFileBreakage &&
    !mergedHasSyntaxErrors;

  const canAutoMerge = canProvideTextMerge && !hasSemanticRisk;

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
  } else if (hasSemanticRisk) {
    severity = 'warning';
  } else if (conflictKind === 'non_overlap_same_file') {
    severity = 'info';
  }

  // Collect affected symbols from semantic findings, cross-file impacts, and AST diffs.
  const affectedSymbolSet = new Set<string>();
  for (const f of semanticFindings) {
    if (f.symbolName) affectedSymbolSet.add(f.symbolName);
  }
  for (const c of crossFileImpacts) {
    if (c.symbolName) affectedSymbolSet.add(c.symbolName);
  }
  for (const diff of [semanticThreeWay.localDiff, semanticThreeWay.remoteDiff]) {
    for (const d of diff.changedDeclarations) affectedSymbolSet.add(d.name);
    for (const d of diff.addedDeclarations) affectedSymbolSet.add(d.name);
    for (const d of diff.removedDeclarations) affectedSymbolSet.add(d.name);
    for (const r of diff.renamedSymbols) {
      affectedSymbolSet.add(r.oldName);
      affectedSymbolSet.add(r.newName);
    }
  }
  const affectedSymbols = Array.from(affectedSymbolSet).sort();

  const evidence: string[] = [];
  for (const ov of mergeResult.overlappingConflicts) evidence.push(ov.reason);
  for (const sf of semanticFindings) evidence.push(sf.message);
  for (const cf of crossFileImpacts) evidence.push(cf.message);

  let explanation: string;
  if (!hasConflict && hasSemanticRisk) {
    const riskMessages = semanticFindings
      .filter((f) => !f.confirmed && f.severity === 'warning')
      .map((f) => f.message);
    explanation = `No confirmed conflict in "${input.filePath}", but possible semantic risk(s) require review: ${riskMessages.join(' ')} The text merge is provided only as a draft and is not auto-applied.`;
  } else if (!hasConflict) {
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
    riskClassification,
    conflictKind,
    severity,
    resolutionStatus: hasConflict ? 'detected' : hasSemanticRisk ? 'under_review' : 'resolved',
    baseContent: input.baseContent,
    localContent: input.localContent,
    remoteContent: input.remoteContent,
    suggestedMergedContent: canProvideTextMerge
      ? (mergeResult.mergedContent ?? undefined)
      : undefined,
    suggestedDeletion: false,
    canAutoMerge,
    localDiffs: mergeResult.localHunks,
    remoteDiffs: mergeResult.remoteHunks,
    affectedRanges,
    affectedSymbols,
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
