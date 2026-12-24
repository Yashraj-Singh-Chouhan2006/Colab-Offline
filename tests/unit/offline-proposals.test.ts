import { describe, expect, it } from 'vitest';
import {
  buildPreviewLines,
  buildProposalSummary,
  computeLineDiff,
} from '../../apps/web/src/collaboration/offline-proposals';

describe('offline change proposals (review capsule diff)', () => {
  it('reports added lines and the insertion line for an offline append', () => {
    const base = 'function greet() {\n  return "hi";\n}\n';
    const proposed = 'function greet() {\n  return "hi";\n}\n\nfunction bye() {\n  return "bye";\n}\n';
    const summary = buildProposalSummary(base, proposed);
    expect(summary.addedLines).toBe(4);
    expect(summary.removedLines).toBe(0);
    expect(summary.insertionLine).toBe(5);
    expect(summary.totalChangedLines).toBe(4);
  });

  it('detects edits at the top of a file while keeping the shared tail', () => {
    const base = 'const a = 1;\nconst b = 2;\nconsole.log(a + b);\n';
    const proposed = 'const a = 10;\nconst c = 3;\nconst b = 2;\nconsole.log(a + b + c);\n';
    const diff = computeLineDiff(base, proposed);
    const added = diff.filter((line) => line.kind === 'added').map((line) => line.text);
    const removed = diff.filter((line) => line.kind === 'removed').map((line) => line.text);
    expect(added).toContain('const a = 10;');
    expect(added).toContain('const c = 3;');
    expect(removed).toContain('const a = 1;');
    expect(removed).toContain('console.log(a + b);');
    const kept = diff.filter((line) => line.kind === 'context').map((line) => line.text);
    expect(kept).toContain('const b = 2;');
    const summary = buildProposalSummary(base, proposed);
    expect(summary.addedLines).toBeGreaterThan(0);
    expect(summary.removedLines).toBeGreaterThan(0);
    expect(summary.insertionLine).toBe(1);
  });

  it('returns context-only diff when both sides are identical', () => {
    const text = 'one\ntwo\nthree';
    const summary = buildProposalSummary(text, text);
    expect(summary.addedLines).toBe(0);
    expect(summary.removedLines).toBe(0);
    expect(summary.insertionLine).toBeNull();
    const diff = computeLineDiff(text, text);
    expect(diff.every((line) => line.kind === 'context')).toBe(true);
  });

  it('handles empty base text (new/never-synced file)', () => {
    const summary = buildProposalSummary('', 'print("hello")\nprint("world")');
    expect(summary.addedLines).toBe(2);
    expect(summary.removedLines).toBe(0);
    expect(summary.insertionLine).toBe(1);
  });

  it('collapses long unchanged stretches in the preview', () => {
    const baseLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const proposedLines = [...baseLines];
    proposedLines.splice(14, 0, '// inserted by offline peer');
    const preview = buildPreviewLines(baseLines.join('\n'), proposedLines.join('\n'), 2);
    expect(preview.some((line) => line.kind === 'added' && line.text === '// inserted by offline peer')).toBe(
      true,
    );
    const firstGap = preview.find((line) => line.kind === 'gap');
    expect(firstGap).toBeDefined();
    expect(preview.length).toBeLessThan(20);
  });

  it('normalizes CRLF line endings while diffing', () => {
    const summary = buildProposalSummary('a\r\nb\r\n', 'a\r\nb\r\nc\r\n');
    expect(summary.addedLines).toBe(1);
    expect(summary.removedLines).toBe(0);
  });
});
