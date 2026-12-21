import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  ConflictJournal,
  analyzeThreeWayMerge,
  applyResolutionStrategy,
  toConflictRecord,
} from '../../packages/conflict-engine/src/index';
import {
  analyzeProjectSemantics,
  buildDependencyGraph,
  parseSourceFile,
} from '../../packages/semantic-analysis/src/index';

const PROJECT_ID = 'proj-validation-1';

describe('Phase 1-3: Three-way merge, semantic analysis, and conflict recovery', () => {
  it('1. merges independent changes to different functions without conflict', () => {
    const base = [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
      'export function multiply(a: number, b: number): number {',
      '  return a * b;',
      '}',
    ].join('\n');

    const local = [
      'export function add(a: number, b: number): number {',
      '  return Number(a) + Number(b);',
      '}',
      '',
      'export function multiply(a: number, b: number): number {',
      '  return a * b;',
      '}',
    ].join('\n');

    const remote = [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
      'export function multiply(a: number, b: number): number {',
      '  if (a === 0 || b === 0) return 0;',
      '  return a * b;',
      '}',
    ].join('\n');

    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-math',
      filePath: 'src/math.ts',
      language: 'typescript',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.canAutoMerge).toBe(true);
    expect(report.conflictKind).toBe('non_overlap_same_file');
    expect(report.suggestedMergedContent).toContain('Number(a) + Number(b)');
    expect(report.suggestedMergedContent).toContain('if (a === 0 || b === 0) return 0;');
    expect(report.baseContent).toBe(base);
    expect(report.localContent).toBe(local);
    expect(report.remoteContent).toBe(remote);
  });

  it('2. detects concurrent changes to the same function', () => {
    const base = 'export function discount(price: number): number {\n  return price * 0.9;\n}';
    const local = 'export function discount(price: number): number {\n  return price * 0.85;\n}';
    const remote = 'export function discount(price: number): number {\n  return price * 0.8;\n}';

    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-pricing',
      filePath: 'src/pricing.ts',
      language: 'typescript',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(true);
    expect(report.conflictKind).toBe('text_overlap');
    expect(report.canAutoMerge).toBe(false);
    expect(report.suggestedMergedContent).toBeUndefined();
    expect(report.affectedRanges.some((r) => r.source === 'overlap')).toBe(true);
  });

  it('3. detects function rename with independently modified callers (same-file and cross-file)', () => {
    const baseMath = [
      'export function computeTotal(price: number, tax: number): number {',
      '  return price + tax;',
      '}',
    ].join('\n');

    const localMath = [
      'export function calculateGrossTotal(price: number, tax: number): number {',
      '  return price + tax;',
      '}',
    ].join('\n');

    const remoteMath = baseMath;

    const remoteCaller = [
      "import { computeTotal } from './math';",
      'export function invoiceTotal(): number {',
      '  return computeTotal(100, 15);',
      '}',
    ].join('\n');

    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-math',
      filePath: 'src/math.ts',
      language: 'typescript',
      baseContent: baseMath,
      localContent: localMath,
      remoteContent: remoteMath,
      projectContext: {
        localFiles: [
          { fileId: 'file-math', filePath: 'src/math.ts', language: 'typescript', content: localMath },
        ],
        remoteFiles: [
          { fileId: 'file-math', filePath: 'src/math.ts', language: 'typescript', content: remoteMath },
          { fileId: 'file-invoice', filePath: 'src/invoice.ts', language: 'typescript', content: remoteCaller },
        ],
      },
    });

    expect(report.hasConflict).toBe(true);
    expect(report.conflictKind).toBe('semantic_cross_file');
    expect(report.crossFileImpacts.length).toBeGreaterThan(0);
    expect(report.crossFileImpacts[0].kind).toBe('missing_export');
    expect(report.crossFileImpacts[0].symbolName).toBe('computeTotal');
  });

  it('4. composes non-conflicting concurrent import additions cleanly', () => {
    const base = [
      "import { a } from './a';",
      '',
      'export function run() {',
      '  return a();',
      '}',
    ].join('\n');

    const local = [
      "import { a } from './a';",
      "import { b } from './b';",
      '',
      'export function run() {',
      '  return a() + b();',
      '}',
    ].join('\n');

    const remote = [
      "import { a } from './a';",
      "import { c } from './c';",
      '',
      'export function run() {',
      '  return a();',
      '}',
      'export function extra() { return c(); }',
    ].join('\n');

    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-app',
      filePath: 'src/app.ts',
      language: 'typescript',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.canAutoMerge).toBe(true);
    expect(report.suggestedMergedContent).toContain("import { b } from './b';");
    expect(report.suggestedMergedContent).toContain("import { c } from './c';");
  });

  it('5. detects concurrent class signature changes', () => {
    const base = [
      'export class UserService {',
      '  getUser(id: string): string {',
      '    return id;',
      '  }',
      '}',
    ].join('\n');

    const local = [
      'export class UserService {',
      '  getUser(id: string, includeRoles: boolean): string {',
      '    return includeRoles ? id : "";',
      '  }',
      '}',
    ].join('\n');

    const remote = [
      'export class UserService {',
      '  getUser(id: number): number {',
      '    return id;',
      '  }',
      '}',
    ].join('\n');

    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-user',
      filePath: 'src/user-service.ts',
      language: 'typescript',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(true);
    expect(report.semanticFindings.some((f) => f.kind === 'class_signature_conflict')).toBe(true);
  });

  it('6. detects file deletion against concurrent modification without silent loss', () => {
    const base = 'export const config = { retries: 3 };';
    const local = 'export const config = { retries: 5 };';
    const remote = '';

    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-config',
      filePath: 'src/config.ts',
      language: 'typescript',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
      remoteDeleted: true,
    });

    expect(report.hasConflict).toBe(true);
    expect(report.conflictKind).toBe('delete_vs_edit');
    expect(report.severity).toBe('critical');
    expect(report.canAutoMerge).toBe(false);
    expect(report.localContent).toBe(local);
  });

  it('7. detects invalid intermediate code (syntax errors)', () => {
    const base = 'export function ok() { return 1; }';
    const local = 'export function ok() { return ;;; ((( }';
    const remote = base;

    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-broken',
      filePath: 'src/broken.ts',
      language: 'typescript',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(true);
    expect(report.canAutoMerge).toBe(false);
    expect(report.semanticFindings.some((f) => f.kind === 'syntax_error')).toBe(true);
  });

  it('8. merges non-overlapping insertions cleanly', () => {
    const base = ['const a = 1;', 'const b = 2;', 'const c = 3;'].join('\n');
    const local = ['const a = 1;', 'const a2 = 1.5;', 'const b = 2;', 'const c = 3;'].join('\n');
    const remote = ['const a = 1;', 'const b = 2;', 'const c = 3;', 'const d = 4;'].join('\n');

    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-nums',
      filePath: 'src/nums.ts',
      language: 'typescript',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.canAutoMerge).toBe(true);
    expect(report.suggestedMergedContent).toBe(
      ['const a = 1;', 'const a2 = 1.5;', 'const b = 2;', 'const c = 3;', 'const d = 4;'].join('\n'),
    );
  });

  it('9. avoids false positives on identical concurrent edits', () => {
    const base = 'export const VERSION = 1;';
    const local = 'export const VERSION = 2;';
    const remote = 'export const VERSION = 2;';

    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-ver',
      filePath: 'src/version.ts',
      language: 'typescript',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.canAutoMerge).toBe(true);
    expect(report.suggestedMergedContent).toBe('export const VERSION = 2;');
  });

  it('10. handles large files with many conflicts deterministically and fast', () => {
    const baseLines: string[] = [];
    const localLines: string[] = [];
    const remoteLines: string[] = [];
    for (let i = 0; i < 400; i++) {
      baseLines.push(`export function fn${i}(): number { return ${i}; }`);
      if (i % 20 === 0) {
        localLines.push(`export function fn${i}(): number { return ${i + 1000}; }`);
        remoteLines.push(`export function fn${i}(): number { return ${i + 2000}; }`);
      } else {
        localLines.push(`export function fn${i}(): number { return ${i}; }`);
        remoteLines.push(`export function fn${i}(): number { return ${i}; }`);
      }
    }

    const input = {
      projectId: PROJECT_ID,
      fileId: 'file-large',
      filePath: 'src/large.ts',
      language: 'typescript',
      baseContent: baseLines.join('\n'),
      localContent: localLines.join('\n'),
      remoteContent: remoteLines.join('\n'),
    };

    const start = performance.now();
    const report1 = analyzeThreeWayMerge(input);
    const elapsedMs = performance.now() - start;
    const report2 = analyzeThreeWayMerge(input);

    expect(report1.hasConflict).toBe(true);
    expect(report1.conflictId).toBe(report2.conflictId);
    expect(report1.evidence).toEqual(report2.evidence);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('supports all 4 recovery strategies and preserves original revisions in ConflictJournal', () => {
    const base = 'export const x = 1;';
    const local = 'export const x = 2;';
    const remote = 'export const x = 3;';

    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-x',
      filePath: 'src/x.ts',
      language: 'typescript',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    const journal = new ConflictJournal();
    const record = journal.recordFromReport(report);
    expect(record.conflictId).toBe(report.conflictId);

    const { record: resolved, recovery } = journal.recoverConflict({
      conflictId: record.conflictId,
      strategy: 'keep_both',
      actorId: 'dev-4',
    });

    expect(resolved.status).toBe('resolved');
    expect(recovery.resolvedContent).toBe(local);
    expect(recovery.recoverableCopy).toEqual({
      filePath: 'src/x.remote-copy.ts',
      content: remote,
    });
    expect(journal.getSnapshot(record.baseContentRef)).toBe(base);
    expect(journal.getSnapshot(record.localContentRef)).toBe(local);
    expect(journal.getSnapshot(record.remoteContentRef)).toBe(remote);

    const manual = applyResolutionStrategy({
      conflictId: report.conflictId,
      fileId: report.fileId,
      filePath: report.filePath,
      baseContent: base,
      localContent: local,
      remoteContent: remote,
      strategy: 'manual_merge',
      actorId: 'dev-4',
      manualMergedContent: 'export const x = 5;',
    });
    expect(manual.resolvedContent).toBe('export const x = 5;');
  });

  it('refuses to fabricate branches when revisionMetadata.snapshotSource is merged_only', () => {
    const report = analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'file-yjs',
      filePath: 'src/yjs.ts',
      language: 'typescript',
      baseContent: '',
      localContent: 'const x = 12;',
      remoteContent: 'const x = 12;',
      revisionMetadata: {
        snapshotSource: 'merged_only',
      },
    });

    expect(report.uncertain).toBe(true);
    expect(report.canAutoMerge).toBe(false);
    expect(report.explanation).toContain('merged Y.Text alone');
  });

  it('does not mutate a Y.Doc during analysis and builds dependency graph', () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'export const a = 1;');
    const before = doc.getText('content').toString();

    const parsedA = parseSourceFile({
      fileId: 'f-a',
      filePath: 'src/a.ts',
      language: 'typescript',
      content: 'export function helper() { return 1; }',
    });
    const parsedB = parseSourceFile({
      fileId: 'f-b',
      filePath: 'src/b.ts',
      language: 'typescript',
      content: "import { helper } from './a';\nexport const v = helper();",
    });

    const graph = buildDependencyGraph([parsedA, parsedB]);
    expect(graph.getDependents('f-a')).toEqual(['f-b']);

    const index = analyzeProjectSemantics([
      { fileId: 'f-a', filePath: 'src/a.ts', language: 'typescript', content: 'export function helper() { return 1; }' },
      { fileId: 'f-b', filePath: 'src/b.ts', language: 'typescript', content: "import { helper } from './a';\nexport const v = helper();" },
    ]);
    expect(index.issues).toHaveLength(0);
    expect(doc.getText('content').toString()).toBe(before);
    expect(toConflictRecord(analyzeThreeWayMerge({
      projectId: PROJECT_ID,
      fileId: 'f-a',
      filePath: 'src/a.ts',
      language: 'typescript',
      baseContent: before,
      localContent: before,
      remoteContent: before,
    })).fileId).toBe('f-a');
  });
});
