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
  ParsedFileAnalysis,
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
  hunksOverlap,
  performThreeWayMerge,
} from '../three-way-merge/index.js';
import { RECOVERY_OPTIONS, ResolutionOption } from '../recovery/index.js';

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
 * Deterministic 128-bit FNV-style fingerprint formatted as a valid UUID so
 * identical inputs always yield the same conflictId and the value is compatible
 * with the UUID conflict_id column in the persistence schema.
 */
function deterministicConflictId(input: ThreeWayMergeInput): ConflictId {
  const contextParts: string[] = [];
  const addContext = (label: string, files?: ProjectFileSnapshot[]) => {
    if (!files) return;
    for (const f of [...files].sort((a, b) => a.filePath.localeCompare(b.filePath))) {
      contextParts.push(`${label}:${f.fileId}:${f.filePath}:${f.content}`);
    }
  };
  addContext('base', input.projectContext?.baseFiles);
  addContext('local', input.projectContext?.localFiles);
  addContext('remote', input.projectContext?.remoteFiles);

  const payload = [
    DETECTOR_VERSION,
    input.projectId,
    input.fileId,
    input.filePath,
    input.language,
    input.baseContent,
    input.localContent,
    input.remoteContent,
    String(Boolean(input.localDeleted)),
    String(Boolean(input.remoteDeleted)),
    ...contextParts,
  ].join('\u0000');

  const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  const lanes = seeds.map((seed) => {
    let hash = seed;
    for (let i = 0; i < payload.length; i++) {
      hash ^= payload.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  });
  const hex = lanes.join('');
  // Set RFC 4122 version (5) and variant (8) nibbles.
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return uuid;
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
  const localHunks = computeLineDiffHunks(baseText, localText);
  const remoteHunks = computeLineDiffHunks(baseText, remoteText);
  const overlap = localHunks.some((lh) => remoteHunks.some((rh) => hunksOverlap(lh, rh)));

  return {
    conflictKind: overlap ? 'text_overlap' : 'non_overlap_same_file',
    overlap,
    localRange,
    remoteRange,
  };
}

function normalizeProjectPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function stripSourceExtension(filePath: string): string {
  return normalizeProjectPath(filePath).replace(/\.(ts|tsx|js|jsx|mjs|cjs)$/i, '');
}

function resolvesImportToTarget(fromFilePath: string, specifier: string, targetPath: string): boolean {
  if (!specifier.startsWith('.')) return false;
  const fromParts = normalizeProjectPath(fromFilePath).split('/');
  fromParts.pop();
  const combined = [...fromParts];
  for (const part of normalizeProjectPath(specifier).split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') {
      if (combined.length > 0) combined.pop();
    } else {
      combined.push(part);
    }
  }
  return stripSourceExtension(combined.join('/')) === stripSourceExtension(targetPath);
}

function issueSignature(issue: SemanticIssue): string {
  return [issue.kind, issue.fileId, issue.targetFileId ?? '', issue.symbolName ?? '', issue.message].join('|');
}

/**
 * Builds a project view for analysis. When base snapshots exist, non-target
 * files are three-way merged with the same text layer so local snapshots do
 * not silently hide remote updates.
 */
function buildProjectView(
  input: ThreeWayMergeInput,
  candidateContent: string | null,
  targetDeleted: boolean,
): ProjectFileSnapshot[] {
  const baseFiles = input.projectContext?.baseFiles ?? [];
  const localFiles = input.projectContext?.localFiles ?? [];
  const remoteFiles = input.projectContext?.remoteFiles ?? [];
  const baseById = new Map(baseFiles.map((f) => [f.fileId, f]));
  const localById = new Map(localFiles.map((f) => [f.fileId, f]));
  const remoteById = new Map(remoteFiles.map((f) => [f.fileId, f]));
  const ids = new Set<FileId>([
    ...baseFiles.map((f) => f.fileId),
    ...localFiles.map((f) => f.fileId),
    ...remoteFiles.map((f) => f.fileId),
    input.fileId,
  ]);

  const view: ProjectFileSnapshot[] = [];
  for (const id of ids) {
    const base = baseById.get(id);
    const local = localById.get(id);
    const remote = remoteById.get(id);
    const sample = local ?? remote ?? base;
    if (!sample) continue;

    if (id === input.fileId) {
      if (targetDeleted) continue;
      if (candidateContent !== null) {
        view.push({
          fileId: input.fileId,
          filePath: input.filePath,
          language: input.language,
          content: candidateContent,
        });
      } else {
        view.push({ ...sample, fileId: input.fileId, filePath: input.filePath, language: input.language });
      }
      continue;
    }

    if (base && local && remote) {
      const merged = performThreeWayMerge(base.content, local.content, remote.content);
      const content =
        !merged.hasTextConflict && merged.mergedContent !== null ? merged.mergedContent : local.content;
      view.push({ ...sample, content });
    } else if (local && remote) {
      view.push({ ...sample, content: local.content });
    } else {
      view.push({ ...sample });
    }
  }
  return view;
}

function buildCrossFileImpacts(
  input: ThreeWayMergeInput,
  candidateContent: string | null,
  forceUncertain = false,
): CrossFileImpact[] {
  const impacts: CrossFileImpact[] = [];
  if (!input.projectContext) return impacts;

  const { baseFiles, localFiles, remoteFiles } = input.projectContext;
  if (!localFiles && !remoteFiles && !baseFiles) return impacts;

  const targetDeleted = Boolean(input.localDeleted || input.remoteDeleted);
  const candidateFiles = buildProjectView(input, candidateContent, targetDeleted);
  const index = analyzeProjectSemantics(candidateFiles);

  // Compare against the base project snapshot so pre-existing issues are not
  // reclassified as merge conflicts caused by the current edit.
  const hasBaseProject = Boolean(baseFiles && baseFiles.length > 0);
  const baseIssueKeys = new Set<string>();
  const baseMap = new Map<FileId, ProjectFileSnapshot>();
  if (baseFiles && baseFiles.length > 0) {
    for (const f of baseFiles) baseMap.set(f.fileId, f);
  } else {
    // Without explicit base snapshots, compare the target's own issues against
    // its base revision using remote non-target files (or local for
    // local-only files) for import/export resolution. Dependent-file issues
    // are not suppressed in this mode because their base content is unknown.
    const localById = new Map((localFiles ?? []).map((f) => [f.fileId, f]));
    const remoteById = new Map((remoteFiles ?? []).map((f) => [f.fileId, f]));
    for (const id of new Set<FileId>([...localById.keys(), ...remoteById.keys()])) {
      if (id === input.fileId) continue;
      const snapshot = remoteById.get(id) ?? localById.get(id);
      if (snapshot) baseMap.set(id, snapshot);
    }
  }
  baseMap.set(input.fileId, {
    fileId: input.fileId,
    filePath: input.filePath,
    language: input.language,
    content: input.baseContent,
  });
  const baseIndex = analyzeProjectSemantics(Array.from(baseMap.values()));
  for (const issue of baseIndex.issues) baseIssueKeys.add(issueSignature(issue));

  for (const issue of index.issues) {
    if (issue.kind === 'syntax_error') continue;
    const unresolvedDeletedDependency =
      targetDeleted &&
      issue.kind === 'broken_import' &&
      Boolean(issue.moduleSpecifier) &&
      resolvesImportToTarget(issue.filePath, issue.moduleSpecifier!, input.filePath);
    const involvesTarget =
      issue.fileId === input.fileId ||
      issue.targetFileId === input.fileId ||
      unresolvedDeletedDependency;
    if (!involvesTarget) continue;
    // Dependent-file issues are only safely comparable to base when full base
    // project snapshots were supplied.
    if ((hasBaseProject || issue.fileId === input.fileId) && baseIssueKeys.has(issueSignature(issue))) {
      continue;
    }
    impacts.push({
      sourceFileId: issue.fileId,
      sourceFilePath: issue.filePath,
      targetFileId: issue.targetFileId ?? (unresolvedDeletedDependency ? input.fileId : undefined),
      symbolName: issue.symbolName,
      line: issue.line,
      kind: issue.kind,
      message: issue.message,
      uncertain: issue.uncertain || forceUncertain,
    });
  }

  return impacts;
}

function baseDeclarationSymbols(input: ThreeWayMergeInput): string[] {
  if (!isSupportedLanguage(input.language, input.filePath)) return [];
  const parsed = parseSourceFile({
    fileId: input.fileId,
    filePath: input.filePath,
    language: input.language,
    content: input.baseContent,
  });
  const names = new Set<string>();
  for (const decl of parsed.declarations) names.add(decl.name);
  for (const decl of parsed.declarations) {
    for (const member of decl.members ?? []) names.add(`${decl.name}.${member.name}`);
  }
  return Array.from(names).sort();
}

function declarationFingerprint(decl: ParsedFileAnalysis['declarations'][number]): string {
  return [
    decl.kind,
    decl.name,
    decl.signature,
    decl.contentHash ?? decl.startLine,
  ].join('|');
}

/**
 * Detects declarations that appear more times in the text-merged output than
 * in any single branch. The common case is both branches adding the same
 * declaration at different positions: the line merge keeps both copies, which
 * may be a TS error or silently duplicated code.
 */
function detectMergedDuplicateDeclarations(params: {
  base: ParsedFileAnalysis;
  local: ParsedFileAnalysis;
  remote: ParsedFileAnalysis;
  merged: ParsedFileAnalysis;
}): SemanticConflictFinding[] {
  const { base, local, remote, merged } = params;
  const findings: SemanticConflictFinding[] = [];
  if (!merged.supported) return findings;

  const countKeys = (decls: ParsedFileAnalysis['declarations']) => {
    const counts = new Map<string, number>();
    for (const d of decls) {
      const key = declarationFingerprint(d);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const baseCounts = countKeys(base.declarations);
  const localCounts = countKeys(local.declarations);
  const remoteCounts = countKeys(remote.declarations);
  const mergedCounts = countKeys(merged.declarations);

  for (const [key, mergedCount] of mergedCounts) {
    const baseCount = baseCounts.get(key) ?? 0;
    const maxBranchCount = Math.max(
      baseCount,
      localCounts.get(key) ?? 0,
      remoteCounts.get(key) ?? 0,
    );
    if (mergedCount < 2) continue;
    if (mergedCount <= baseCount || mergedCount <= maxBranchCount) continue;
    const dupDecls = merged.declarations.filter((d) => declarationFingerprint(d) === key);
    const sample = dupDecls[0];
    if (!sample) continue;
    findings.push({
      kind: 'concurrent_declaration_edit',
      severity: 'error',
      symbolName: sample.name,
      message: `Merged result contains ${mergedCount} copies of ${sample.kind} "${sample.name}" (each branch has at most ${maxBranchCount}); both branches added the same declaration at different positions. Remove the duplicate before applying.`,
      affectedLines: Array.from(new Set(dupDecls.map((d) => d.startLine))),
      uncertain: false,
      confirmed: true,
    });
  }
  return findings;
}

function appendStandardLimitations(limitations: string[], input: ThreeWayMergeInput): void {
  if (!isSupportedLanguage(input.language, input.filePath)) {
    limitations.push(
      `Language "${input.language}" is not supported for AST/semantic analysis; only line-level three-way merge was performed.`,
    );
  }
  if (input.projectContext) {
    limitations.push(
      'Cross-file impact analysis three-way merges other files when base/local/remote snapshots exist (falling back to local snapshots without conflicts); it does not perform semantic conflict recovery on those other files.',
    );
  }
  limitations.push(
    'Semantic findings are static TypeScript Compiler API heuristics without full project type-checking; they identify risks and do not guarantee runtime correctness.',
  );
}

/**
 * Deterministic code-aware three-way merge & conflict analyzer.
 * Preserves base, local, and remote revisions verbatim and never mutates any Y.Doc.
 */
export function analyzeThreeWayMerge(input: ThreeWayMergeInput): ConflictReport {
  const conflictId = deterministicConflictId(input);
  const limitations: string[] = [];
  appendStandardLimitations(limitations, input);

  // Guard against missing true branch snapshots (Phase 5 technical limitation)
  if (input.revisionMetadata?.snapshotSource === 'merged_only') {
    return {
      conflictId,
      projectId: input.projectId,
      fileId: input.fileId,
      filePath: input.filePath,
      language: input.language,
      hasConflict: false,
      riskClassification: 'possible_semantic_risk',
      conflictKind: 'none',
      severity: 'warning',
      resolutionStatus: 'under_review',
      baseContent: input.baseContent,
      localContent: input.localContent,
      remoteContent: input.remoteContent,
      suggestedDeletion: false,
      canAutoMerge: false,
      localDiffs: [],
      remoteDiffs: [],
      affectedRanges: [],
      affectedSymbols: [],
      semanticFindings: [
        {
          kind: 'uncertain_construct',
          severity: 'warning',
          message:
            'Only a post-CRDT merged snapshot was provided; branch-level conflicts cannot be confirmed without preserved base/local/remote revisions.',
          affectedLines: [],
          uncertain: true,
          confirmed: false,
        },
      ],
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
      affectedSymbols: baseDeclarationSymbols(input),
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
      affectedSymbols: baseDeclarationSymbols(input),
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
      affectedSymbols: baseDeclarationSymbols(input),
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
    for (const duplicate of detectMergedDuplicateDeclarations({
      base: baseAst,
      local: localAst,
      remote: remoteAst,
      merged: mergedAst,
    })) {
      semanticFindings.push(duplicate);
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

/**
 * Converts a ConflictReport into a canonical @offlinemesh/contracts ConflictRecord
 * for persistence in ConflictJournal and consumption by Developer 1's ConflictPanel.
 *
 * Contract limitation: ConflictClass has no `'none'` member, so clean/possible-risk
 * reports with conflictKind `'none'` fall back to `'non_overlap_same_file'` in the
 * frozen field; the true classification is preserved in the additive
 * `riskClassification` / `hasConflict` fields and as evidence entries.
 */
export function toConflictRecord(report: ConflictReport): ConflictRecordView {
  const startLines = report.affectedRanges
    .map((r) => r.startLine)
    .filter((n) => Number.isFinite(n));
  const endLines = report.affectedRanges
    .map((r) => r.endLine)
    .filter((n) => Number.isFinite(n));
  const affectedRangeStart = startLines.length > 0 ? Math.min(...startLines) : undefined;
  const affectedRangeEnd = endLines.length > 0 ? Math.max(...endLines) : undefined;

  const evidence: string[] = [];
  const seenEvidence = new Set<string>();
  const addEvidence = (entry: string) => {
    if (seenEvidence.has(entry)) return;
    seenEvidence.add(entry);
    evidence.push(entry);
  };
  addEvidence(`hasConflict=${report.hasConflict}`);
  addEvidence(`riskClassification=${report.riskClassification}`);
  addEvidence(`uncertain=${report.uncertain}`);
  if (report.suggestedDeletion) addEvidence('suggestedDeletion=true');
  if (report.conflictKind === 'none') addEvidence('reportConflictKind=none');
  for (const entry of report.evidence) addEvidence(entry);

  return {
    conflictId: report.conflictId,
    projectId: report.projectId,
    fileId: report.fileId,
    baseCheckpointId: report.revisionMetadata?.baseCheckpointId,
    baseStateVector: report.revisionMetadata?.baseStateVector,
    baseContentRef: `snap:${report.conflictId}:base`,
    localContentRef: `snap:${report.conflictId}:local`,
    remoteContentRef: `snap:${report.conflictId}:remote`,
    // Preserve an empty-string merged result (e.g. empty file) rather than
    // dropping the reference via a truthiness check.
    mergedContentRef:
      report.suggestedMergedContent !== undefined
        ? `snap:${report.conflictId}:merged`
        : undefined,
    affectedRangeStart,
    affectedRangeEnd,
    conflictKind: report.conflictKind === 'none' ? 'non_overlap_same_file' : report.conflictKind,
    detectorVersion: report.detectorVersion,
    confidence: report.uncertain ? 0.5 : 1.0,
    evidence,
    status: report.resolutionStatus,
    riskClassification: report.riskClassification,
    hasConflict: report.hasConflict,
    uncertain: report.uncertain,
    suggestedDeletion: report.suggestedDeletion,
  };
}
