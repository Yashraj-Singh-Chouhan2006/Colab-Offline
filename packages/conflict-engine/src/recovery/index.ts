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

function formatRecoverableCopyPath(filePath: string, suffix: string): string {
  const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const dir = lastSlash >= 0 ? filePath.slice(0, lastSlash + 1) : '';
  const fileName = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx > 0) {
    return `${dir}${fileName.slice(0, dotIdx)}.${suffix}${fileName.slice(dotIdx)}`;
  }
  return `${dir}${fileName}.${suffix}`;
}

/**
 * Builds a recoverable-copy path such as `src/file.remote-copy.ts`. When
 * `existingPaths` contains that path (or the caller already holds a copy),
 * deterministically picks `remote-copy-2`, `remote-copy-3`, ... instead of
 * silently overwriting an existing file.
 */
export function buildRecoverableCopyPath(
  filePath: string,
  suffix = 'remote-copy',
  existingPaths?: Iterable<string>,
): string {
  const existing = existingPaths ? new Set(existingPaths) : undefined;
  const first = formatRecoverableCopyPath(filePath, suffix);
  if (!existing || !existing.has(first)) return first;
  let counter = 2;
  while (existing.has(formatRecoverableCopyPath(filePath, `${suffix}-${counter}`))) {
    counter += 1;
  }
  return formatRecoverableCopyPath(filePath, `${suffix}-${counter}`);
}

const VALID_RESOLUTION_STRATEGIES: ReadonlySet<ResolutionStrategy> = new Set([
  'keep_local',
  'keep_remote',
  'manual_merge',
  'keep_both',
]);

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
  /** Paths already present in the workspace, used to avoid keep_both copy collisions. */
  existingPaths?: Iterable<string>;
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
    existingPaths,
  } = params;

  if (!VALID_RESOLUTION_STRATEGIES.has(strategy)) {
    throw new Error(
      `Unsupported resolution strategy: ${String(strategy)}. Expected keep_local, keep_remote, manual_merge, or keep_both.`,
    );
  }
  if (manualMergedContent !== undefined && typeof manualMergedContent !== 'string') {
    throw new Error('manualMergedContent must be a string when provided.');
  }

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
        filePath: buildRecoverableCopyPath(filePath, 'remote-copy', existingPaths),
        content: remoteContent,
      };
      break;
    default:
      throw new Error(`Unsupported resolution strategy: ${String(strategy)}`);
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
