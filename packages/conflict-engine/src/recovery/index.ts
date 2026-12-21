import {
  ConflictId,
  FileId,
  ResolutionStrategy,
  UserId,
} from '@offlinemesh/contracts';

export interface ResolutionOption {
  strategy: ResolutionStrategy;
  label: string;
  preservesCandidates: true;
}

export const RECOVERY_OPTIONS: ResolutionOption[] = [
  { strategy: 'keep_local', label: 'Keep Local', preservesCandidates: true },
  { strategy: 'keep_remote', label: 'Keep Remote', preservesCandidates: true },
  { strategy: 'manual_merge', label: 'Manual Merge', preservesCandidates: true },
  { strategy: 'keep_both', label: 'Keep Both', preservesCandidates: true },
];

export interface RecoverableCopy {
  filePath: string;
  content: string;
}

export interface RecoveryResult {
  conflictId: ConflictId;
  fileId: FileId;
  filePath: string;
  strategy: ResolutionStrategy;
  resolvedContent: string;
  recoverableCopy?: RecoverableCopy;
  preservedRevisions: {
    baseContent: string;
    localContent: string;
    remoteContent: string;
  };
  resolvedBy: UserId;
  resolvedAt: string;
}

export function buildRecoverableCopyPath(filePath: string, suffix = 'remote-copy'): string {
  const lastSlash = filePath.lastIndexOf('/');
  const dir = lastSlash >= 0 ? filePath.slice(0, lastSlash + 1) : '';
  const fileName = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx > 0) {
    return `${dir}${fileName.slice(0, dotIdx)}.${suffix}${fileName.slice(dotIdx)}`;
  }
  return `${dir}${fileName}.${suffix}`;
}

/**
 * Applies a non-destructive conflict resolution strategy while preserving
 * all original base, local, and remote revisions.
 */
export function applyResolutionStrategy(params: {
  conflictId: ConflictId;
  fileId: FileId;
  filePath: string;
  baseContent: string;
  localContent: string;
  remoteContent: string;
  strategy: ResolutionStrategy;
  actorId: UserId;
  manualMergedContent?: string;
}): RecoveryResult {
  const {
    conflictId,
    fileId,
    filePath,
    baseContent,
    localContent,
    remoteContent,
    strategy,
    actorId,
    manualMergedContent,
  } = params;

  let resolvedContent: string;
  let recoverableCopy: RecoverableCopy | undefined;

  switch (strategy) {
    case 'keep_local':
      resolvedContent = localContent;
      break;
    case 'keep_remote':
      resolvedContent = remoteContent;
      break;
    case 'manual_merge':
      if (manualMergedContent === undefined) {
        throw new Error('manual_merge strategy requires manualMergedContent.');
      }
      resolvedContent = manualMergedContent;
      break;
    case 'keep_both':
      resolvedContent = localContent;
      recoverableCopy = {
        filePath: buildRecoverableCopyPath(filePath),
        content: remoteContent,
      };
      break;
  }

  return {
    conflictId,
    fileId,
    filePath,
    strategy,
    resolvedContent,
    recoverableCopy,
    preservedRevisions: {
      baseContent,
      localContent,
      remoteContent,
    },
    resolvedBy: actorId,
    resolvedAt: new Date().toISOString(),
  };
}
