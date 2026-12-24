/**
 * Offline change proposals ("review capsules").
 *
 * When a peer edits a file while disconnected and later reconnects, its
 * changes are not merged straight into the shared Y.Doc if the other peer has
 * also edited the same file. Instead the reconnecting peer sends this proposal
 * payload and the online peer sees an inline capsule offering to approve
 * (merge the code into the file) or reject (keep the online version).
 */

export interface ProposalAuthor {
  id: string;
  name: string;
  color: string;
}

export interface ProposalSummary {
  addedLines: number;
  removedLines: number;
  /** 1-based line in the proposed file where the first added line lands. */
  insertionLine: number | null;
  totalChangedLines: number;
}

export interface ChangeProposal {
  id: string;
  docName: string;
  filePath: string;
  author: ProposalAuthor;
  baseText: string;
  proposedText: string;
  createdAt: number;
  summary: ProposalSummary;
}

export type DiffLine =
  | { kind: 'context'; text: string; oldLine: number; newLine: number }
  | { kind: 'added'; text: string; newLine: number }
  | { kind: 'removed'; text: string; oldLine: number };

export type PreviewLine = DiffLine | { kind: 'gap'; hidden: number };

export function splitTextLines(text: string): string[] {
  if (text === '') return [];
  return text.replace(/\r\n/g, '\n').split('\n');
}

/**
 * Line-level LCS diff between the peer's shared base text and its offline
 * edited text. Common prefix/suffix are stripped before the LCS table so
 * normal edits stay fast; very large rewrites fall back to block replace.
 */
export function computeLineDiff(baseText: string, proposedText: string): DiffLine[] {
  const a = splitTextLines(baseText);
  const b = splitTextLines(proposedText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const result: DiffLine[] = [];
  for (let i = 0; i < start; i++) {
    result.push({ kind: 'context', text: a[i]!, oldLine: i + 1, newLine: i + 1 });
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const n = midA.length;
  const m = midB.length;

  if (n * m > 400_000) {
    // Huge rewrite: fall back to a simple replace block rather than a big table.
    for (let i = 0; i < n; i++) {
      result.push({ kind: 'removed', text: midA[i]!, oldLine: start + i + 1 });
    }
    for (let j = 0; j < m; j++) {
      result.push({ kind: 'added', text: midB[j]!, newLine: start + j + 1 });
    }
  } else if (n > 0 || m > 0) {
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i]![j] =
          midA[i] === midB[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        result.push({
          kind: 'context',
          text: midA[i]!,
          oldLine: start + i + 1,
          newLine: start + j + 1,
        });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        result.push({ kind: 'removed', text: midA[i]!, oldLine: start + i + 1 });
        i++;
      } else {
        result.push({ kind: 'added', text: midB[j]!, newLine: start + j + 1 });
        j++;
      }
    }
    while (i < n) {
      result.push({ kind: 'removed', text: midA[i]!, oldLine: start + i + 1 });
      i++;
    }
    while (j < m) {
      result.push({ kind: 'added', text: midB[j]!, newLine: start + j + 1 });
      j++;
    }
  }

  // Remaining common tail.
  for (let k = 0; endA + 1 + k < a.length; k++) {
    result.push({
      kind: 'context',
      text: a[endA + 1 + k]!,
      oldLine: endA + 2 + k,
      newLine: endB + 2 + k,
    });
  }
  return result;
}

export function summarizeDiff(diff: DiffLine[]): ProposalSummary {
  let addedLines = 0;
  let removedLines = 0;
  let insertionLine: number | null = null;
  for (const line of diff) {
    if (line.kind === 'added') {
      addedLines++;
      if (insertionLine === null) insertionLine = line.newLine;
    } else if (line.kind === 'removed') {
      removedLines++;
    }
  }
  return {
    addedLines,
    removedLines,
    insertionLine,
    totalChangedLines: addedLines + removedLines,
  };
}

export function buildProposalSummary(baseText: string, proposedText: string): ProposalSummary {
  return summarizeDiff(computeLineDiff(baseText, proposedText));
}

/** Collapses unchanged stretches, keeping `context` lines around each change. */
export function buildPreviewLines(
  baseText: string,
  proposedText: string,
  context = 2,
): PreviewLine[] {
  const diff = computeLineDiff(baseText, proposedText);
  const keep = new Array<boolean>(diff.length).fill(false);
  diff.forEach((line, index) => {
    if (line.kind === 'context') return;
    const from = Math.max(0, index - context);
    const to = Math.min(diff.length - 1, index + context);
    for (let i = from; i <= to; i++) keep[i] = true;
  });

  const out: PreviewLine[] = [];
  let hidden = 0;
  diff.forEach((line, index) => {
    if (keep[index]) {
      if (hidden > 0) {
        out.push({ kind: 'gap', hidden });
        hidden = 0;
      }
      out.push(line);
    } else {
      hidden++;
    }
  });
  if (hidden > 0) out.push({ kind: 'gap', hidden });
  return out;
}

export function describeProposal(proposal: ChangeProposal): string {
  const { addedLines, removedLines } = proposal.summary;
  const parts: string[] = [];
  if (addedLines > 0) parts.push(`+${addedLines} ${addedLines === 1 ? 'line' : 'lines'}`);
  if (removedLines > 0) parts.push(`-${removedLines} ${removedLines === 1 ? 'line' : 'lines'}`);
  return parts.join(' / ') || 'no line changes';
}
