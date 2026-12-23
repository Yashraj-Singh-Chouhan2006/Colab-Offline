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

export type EditKind = 'insert' | 'delete' | 'replace';

export interface DiffHunk {
  kind: EditKind;
  /** 1-indexed start line in base (for insert, the line after which insertion occurs, or 1 if at start) */
  baseStartLine: number;
  /** 1-indexed inclusive end line in base (for pure insert, baseEndLine < baseStartLine) */
  baseEndLine: number;
  /** 0-indexed start line in base array */
  baseIndexStart: number;
  /** 0-indexed exclusive end line in base array */
  baseIndexEnd: number;
  /** 1-indexed start line in candidate */
  candidateStartLine: number;
  /** 1-indexed end line in candidate */
  candidateEndLine: number;
  baseLines: string[];
  candidateLines: string[];
}

export interface ThreeWayMergeHunkConflict {
  baseStartLine: number;
  baseEndLine: number;
  localHunk: DiffHunk;
  remoteHunk: DiffHunk;
  reason: string;
}

export interface ThreeWayMergeResult {
  hasTextConflict: boolean;
  mergedContent: string | null;
  localHunks: DiffHunk[];
  remoteHunks: DiffHunk[];
  overlappingConflicts: ThreeWayMergeHunkConflict[];
  nonOverlappingApplied: boolean;
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  return text.replace(/\r\n/g, '\n').split('\n');
}

function detectEol(text: string, fallback: string): string {
  if (text.includes('\r\n')) return '\r\n';
  if (text.includes('\n')) return '\n';
  return fallback;
}

function preferredEol(baseContent: string, localContent: string, remoteContent: string): string {
  const baseEol = detectEol(baseContent, '\n');
  if (localContent !== baseContent) return detectEol(localContent, baseEol);
  if (remoteContent !== baseContent) return detectEol(remoteContent, baseEol);
  return baseEol;
}

function applyEol(text: string, eol: string): string {
  return eol === '\n' ? text : text.replace(/\n/g, eol);
}

/**
 * Computes deterministic line-level diff hunks from `baseText` to `candidateText`
 * using a Myers/LCS dynamic-programming table with prefix/suffix trimming.
 */
export function computeLineDiffHunks(baseText: string, candidateText: string): DiffHunk[] {
  if (baseText === candidateText) return [];
  const normBase = baseText.replace(/\r\n/g, '\n');
  const normCand = candidateText.replace(/\r\n/g, '\n');
  if (normBase === normCand) {
    // Line-ending-only change: surface it as a replace hunk rather than
    // pretending nothing changed.
    const lines = splitLines(normBase);
    return [
      {
        kind: 'replace',
        baseStartLine: lines.length > 0 ? 1 : 0,
        baseEndLine: lines.length,
        baseIndexStart: 0,
        baseIndexEnd: lines.length,
        candidateStartLine: lines.length > 0 ? 1 : 0,
        candidateEndLine: lines.length,
        baseLines: lines,
        candidateLines: [...lines],
      },
    ];
  }

  const a = splitLines(normBase);
  const b = splitLines(normCand);

  // Trim common prefix and suffix for O(N) fast-path on large files
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }

  let aSuffix = a.length;
  let bSuffix = b.length;
  while (
    aSuffix > prefix &&
    bSuffix > prefix &&
    a[aSuffix - 1] === b[bSuffix - 1]
  ) {
    aSuffix -= 1;
    bSuffix -= 1;
  }

  const aMid = a.slice(prefix, aSuffix);
  const bMid = b.slice(prefix, bSuffix);

  const m = aMid.length;
  const n = bMid.length;

  // For very large middle regions (e.g. > 2000x2000), fall back to a single bounded hunk
  // to guarantee O(1) memory and fast latency.
  if (m * n > 4_000_000) {
    const kind: EditKind =
      m === 0 ? 'insert' : n === 0 ? 'delete' : 'replace';
    return [
      {
        kind,
        baseStartLine: prefix + 1,
        baseEndLine: m === 0 ? prefix : aSuffix,
        baseIndexStart: prefix,
        baseIndexEnd: aSuffix,
        candidateStartLine: prefix + 1,
        candidateEndLine: n === 0 ? prefix : bSuffix,
        baseLines: aMid,
        candidateLines: bMid,
      },
    ];
  }

  // Standard LCS DP table over trimmed middle
  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    for (let j = n - 1; j >= 0; j--) {
      if (aMid[i] === bMid[j]) {
        row[j] = nextRow[j + 1] + 1;
      } else {
        row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
      }
    }
  }

  // Reconstruct edit operations
  type Op = { type: 'equal' | 'delete' | 'insert'; aIdx: number; bIdx: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aMid[i] === bMid[j]) {
      ops.push({ type: 'equal', aIdx: i, bIdx: j });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'delete', aIdx: i, bIdx: j });
      i += 1;
    } else {
      ops.push({ type: 'insert', aIdx: i, bIdx: j });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'delete', aIdx: i, bIdx: j });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'insert', aIdx: i, bIdx: j });
    j += 1;
  }

  // Group contiguous non-equal operations into DiffHunks
  const hunks: DiffHunk[] = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].type === 'equal') {
      idx += 1;
      continue;
    }
    const startA = ops[idx].aIdx;
    const startB = ops[idx].bIdx;
    const delLines: string[] = [];
    const insLines: string[] = [];
    let endA = startA;
    let endB = startB;

    while (idx < ops.length && ops[idx].type !== 'equal') {
      const op = ops[idx];
      if (op.type === 'delete') {
        delLines.push(aMid[op.aIdx]);
        endA = op.aIdx + 1;
      } else {
        insLines.push(bMid[op.bIdx]);
        endB = op.bIdx + 1;
      }
      idx += 1;
    }

    const baseIndexStart = prefix + startA;
    const baseIndexEnd = prefix + endA;
    const candIndexStart = prefix + startB;
    const candIndexEnd = prefix + endB;

    const kind: EditKind =
      delLines.length === 0
        ? 'insert'
        : insLines.length === 0
          ? 'delete'
          : 'replace';

    hunks.push({
      kind,
      baseStartLine: baseIndexStart + 1,
      baseEndLine: delLines.length === 0 ? baseIndexStart : baseIndexEnd,
      baseIndexStart,
      baseIndexEnd,
      candidateStartLine: candIndexStart + 1,
      candidateEndLine: insLines.length === 0 ? candIndexStart : candIndexEnd,
      baseLines: delLines,
      candidateLines: insLines,
    });
  }

  return hunks;
}

/**
 * Checks if two diff hunks overlap in base-line coordinates.
 * Pure insertions at the exact same baseIndexStart are also treated as overlapping
 * unless they are identical.
 */
export function hunksOverlap(a: DiffHunk, b: DiffHunk): boolean {
  if (a.kind === 'insert' && b.kind === 'insert') {
    return a.baseIndexStart === b.baseIndexStart;
  }
  if (a.kind === 'insert') {
    // An insertion at the start or end boundary of a delete/replace [start, end)
    // can be applied before/after that hunk deterministically. Only an insertion
    // strictly inside a replaced/deleted base range is ambiguous.
    return a.baseIndexStart > b.baseIndexStart && a.baseIndexStart < b.baseIndexEnd;
  }
  if (b.kind === 'insert') {
    return b.baseIndexStart > a.baseIndexStart && b.baseIndexStart < a.baseIndexEnd;
  }
  return a.baseIndexStart < b.baseIndexEnd && b.baseIndexStart < a.baseIndexEnd;
}

function hunksEqual(a: DiffHunk, b: DiffHunk): boolean {
  if (
    a.kind !== b.kind ||
    a.baseIndexStart !== b.baseIndexStart ||
    a.baseIndexEnd !== b.baseIndexEnd ||
    a.candidateLines.length !== b.candidateLines.length
  ) {
    return false;
  }
  return a.candidateLines.every((line, idx) => line === b.candidateLines[idx]);
}

function isModuleDeclarationStart(trimmed: string): boolean {
  return (
    /^import\b/.test(trimmed) ||
    /^export\s+type\s*\{/.test(trimmed) ||
    /^export\s*\{/.test(trimmed) ||
    /^export\s*\*/.test(trimmed) ||
    /^export\b[^;]*\bfrom\b/.test(trimmed)
  );
}

/**
 * Counts leading blank lines and module import/re-export lines, including
 * simple multi-line brace blocks such as `import {\n  a,\n} from './a';`.
 */
function leadingModuleLineCount(lines: string[]): number {
  let idx = 0;
  let inBraceBlock = false;
  let sawModuleLine = false;
  while (idx < lines.length) {
    const trimmed = lines[idx].trim();
    if (inBraceBlock) {
      sawModuleLine = true;
      if (trimmed.includes('}')) inBraceBlock = false;
      idx += 1;
      continue;
    }
    if (trimmed === '') {
      idx += 1;
      continue;
    }
    if (!isModuleDeclarationStart(trimmed)) break;
    sawModuleLine = true;
    if ((trimmed.startsWith('import') || trimmed.startsWith('export')) && trimmed.includes('{') && !trimmed.includes('}')) {
      inBraceBlock = true;
    }
    idx += 1;
  }
  return sawModuleLine ? idx : 0;
}

function isImportOnlyInsert(hunk: DiffHunk): boolean {
  if (hunk.kind !== 'insert' || hunk.candidateLines.length === 0) return false;
  const count = leadingModuleLineCount(hunk.candidateLines);
  return count === hunk.candidateLines.length;
}

function splitLeadingImports(hunk: DiffHunk): { imports: string[]; rest: string[] } {
  const count = leadingModuleLineCount(hunk.candidateLines);
  return {
    imports: hunk.candidateLines.slice(0, count),
    rest: hunk.candidateLines.slice(count),
  };
}

/**
 * Performs deterministic three-way line-level merge on base/local/remote.
 * Never silently discards changes; returns mergedContent only when non-overlapping
 * or identical or safely composable import insertions.
 */
export function performThreeWayMerge(
  baseContent: string,
  localContent: string,
  remoteContent: string,
): ThreeWayMergeResult {
  // Fast paths compare the original text so line-ending-only edits are not
  // silently normalized away.
  if (localContent === remoteContent) {
    return {
      hasTextConflict: false,
      mergedContent: localContent,
      localHunks: computeLineDiffHunks(baseContent, localContent),
      remoteHunks: computeLineDiffHunks(baseContent, remoteContent),
      overlappingConflicts: [],
      nonOverlappingApplied: localContent !== baseContent,
    };
  }
  if (localContent === baseContent) {
    return {
      hasTextConflict: false,
      mergedContent: remoteContent,
      localHunks: [],
      remoteHunks: computeLineDiffHunks(baseContent, remoteContent),
      overlappingConflicts: [],
      nonOverlappingApplied: true,
    };
  }
  if (remoteContent === baseContent) {
    return {
      hasTextConflict: false,
      mergedContent: localContent,
      localHunks: computeLineDiffHunks(baseContent, localContent),
      remoteHunks: [],
      overlappingConflicts: [],
      nonOverlappingApplied: true,
    };
  }

  const normBase = baseContent.replace(/\r\n/g, '\n');
  const normLocal = localContent.replace(/\r\n/g, '\n');
  const normRemote = remoteContent.replace(/\r\n/g, '\n');
  const outputEol = preferredEol(baseContent, localContent, remoteContent);
  const baseLines = splitLines(normBase);
  const localHunks = computeLineDiffHunks(baseContent, localContent);
  const remoteHunks = computeLineDiffHunks(baseContent, remoteContent);

  const overlappingConflicts: ThreeWayMergeHunkConflict[] = [];
  const mergedHunks: Array<{ hunk: DiffHunk; source: 'local' | 'remote' }> = [];

  const matchedRemote = new Set<number>();

  for (const lHunk of localHunks) {
    let conflicted = false;
    for (let rIdx = 0; rIdx < remoteHunks.length; rIdx++) {
      const rHunk = remoteHunks[rIdx];
      if (!hunksOverlap(lHunk, rHunk)) continue;

      if (hunksEqual(lHunk, rHunk)) {
        matchedRemote.add(rIdx);
        continue;
      }

      // Allow non-identical pure import insertions at the same base line to compose deterministically
      if (isImportOnlyInsert(lHunk) && isImportOnlyInsert(rHunk) && lHunk.baseIndexStart === rHunk.baseIndexStart) {
        matchedRemote.add(rIdx);
        const combined = Array.from(
          new Set([...lHunk.candidateLines, ...rHunk.candidateLines]),
        );
        mergedHunks.push({
          hunk: {
            ...lHunk,
            candidateLines: combined,
          },
          source: 'local',
        });
        conflicted = true; // handled via combined hunk, skip pushing lHunk twice
        break;
      }

      // Allow a pure import insertion at baseIndexStart to compose with a replace hunk at the same baseIndexStart
      // when the replace hunk's leading lines are imports (common when import + first statement are adjacent).
      if (
        (isImportOnlyInsert(lHunk) || isImportOnlyInsert(rHunk)) &&
        lHunk.baseIndexStart === rHunk.baseIndexStart
      ) {
        const importHunk = isImportOnlyInsert(lHunk) ? lHunk : rHunk;
        const otherHunk = isImportOnlyInsert(lHunk) ? rHunk : lHunk;
        const { imports, rest } = splitLeadingImports(otherHunk);
        if (imports.length > 0) {
          matchedRemote.add(rIdx);
          const combinedImports = Array.from(
            new Set([...imports, ...importHunk.candidateLines]),
          );
          mergedHunks.push({
            hunk: {
              ...otherHunk,
              candidateLines: [...combinedImports, ...rest],
            },
            source: 'local',
          });
          conflicted = true;
          break;
        }
      }

      conflicted = true;
      matchedRemote.add(rIdx);
      overlappingConflicts.push({
        baseStartLine: Math.min(lHunk.baseStartLine, rHunk.baseStartLine),
        baseEndLine: Math.max(lHunk.baseEndLine, rHunk.baseEndLine),
        localHunk: lHunk,
        remoteHunk: rHunk,
        reason: `Overlapping ${lHunk.kind} (local lines ${lHunk.baseStartLine}-${Math.max(lHunk.baseStartLine, lHunk.baseEndLine)}) and ${rHunk.kind} (remote lines ${rHunk.baseStartLine}-${Math.max(rHunk.baseStartLine, rHunk.baseEndLine)})`,
      });
    }
    if (!conflicted) {
      mergedHunks.push({ hunk: lHunk, source: 'local' });
    }
  }

  for (let rIdx = 0; rIdx < remoteHunks.length; rIdx++) {
    if (!matchedRemote.has(rIdx)) {
      mergedHunks.push({ hunk: remoteHunks[rIdx], source: 'remote' });
    }
  }

  if (overlappingConflicts.length > 0) {
    return {
      hasTextConflict: true,
      mergedContent: null,
      localHunks,
      remoteHunks,
      overlappingConflicts,
      nonOverlappingApplied: false,
    };
  }

  // Apply non-overlapping hunks in ascending base order
  mergedHunks.sort((a, b) => {
    if (a.hunk.baseIndexStart !== b.hunk.baseIndexStart) {
      return a.hunk.baseIndexStart - b.hunk.baseIndexStart;
    }
    return a.hunk.baseIndexEnd - b.hunk.baseIndexEnd;
  });

  const resultLines: string[] = [];
  let cursor = 0;
  for (const { hunk } of mergedHunks) {
    while (cursor < hunk.baseIndexStart) {
      resultLines.push(baseLines[cursor]);
      cursor += 1;
    }
    for (const line of hunk.candidateLines) {
      resultLines.push(line);
    }
    cursor = hunk.baseIndexEnd;
  }
  while (cursor < baseLines.length) {
    resultLines.push(baseLines[cursor]);
    cursor += 1;
  }

  return {
    hasTextConflict: false,
    mergedContent: applyEol(resultLines.join('\n'), outputEol),
    localHunks,
    remoteHunks,
    overlappingConflicts: [],
    nonOverlappingApplied: mergedHunks.length > 0,
  };
}

/**
 * Computes changed line range relative to base text for simple overlap detection.
 * Kept for backwards compatibility.
 */
export function computeChangedLineRange(baseText: string, candidateText: string): LineRange | null {
  const hunks = computeLineDiffHunks(baseText, candidateText);
  if (hunks.length === 0) return null;
  const startLine = Math.min(...hunks.map((h) => h.baseStartLine));
  const endLine = Math.max(...hunks.map((h) => Math.max(h.baseStartLine, h.baseEndLine, h.candidateEndLine)));
  return { startLine, endLine };
}

export function rangesOverlap(a: LineRange | null, b: LineRange | null): boolean {
  if (!a || !b) return false;
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}
