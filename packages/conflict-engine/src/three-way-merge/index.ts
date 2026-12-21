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

/**
 * Computes changed line range relative to base text for simple overlap detection.
 */
export function computeChangedLineRange(baseText: string, candidateText: string): LineRange | null {
  if (baseText === candidateText) return null;
  const baseLines = baseText.split('\n');
  const candLines = candidateText.split('\n');

  let start = 0;
  while (start < baseLines.length && start < candLines.length && baseLines[start] === candLines[start]) {
    start += 1;
  }

  let baseEnd = baseLines.length - 1;
  let candEnd = candLines.length - 1;
  while (baseEnd >= start && candEnd >= start && baseLines[baseEnd] === candLines[candEnd]) {
    baseEnd -= 1;
    candEnd -= 1;
  }

  return {
    startLine: start + 1,
    endLine: Math.max(start + 1, candEnd + 1),
  };
}

export function rangesOverlap(a: LineRange | null, b: LineRange | null): boolean {
  if (!a || !b) return false;
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}
