import { FileId } from '@offlinemesh/contracts';
import {
  ProjectFileSnapshot,
  SemanticIssue,
  analyzeProjectSemantics,
} from '@offlinemesh/semantic-analysis';
import { performThreeWayMerge } from '../three-way-merge/index.js';
import { CrossFileImpact, ThreeWayMergeInput } from './types.js';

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
export function buildProjectView(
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

export function buildCrossFileImpacts(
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
