import { describe, expect, it } from 'vitest';
import {
  analyzeThreeWayMerge,
  type ThreeWayMergeInput,
} from '../../packages/conflict-engine/src/index';

const PROJECT_ID = 'proj-semantic-edge';

function analyze(overrides: Partial<ThreeWayMergeInput>): ReturnType<typeof analyzeThreeWayMerge> {
  return analyzeThreeWayMerge({
    projectId: PROJECT_ID,
    fileId: 'file-edge',
    filePath: 'src/edge.ts',
    language: 'typescript',
    baseContent: '',
    localContent: '',
    remoteContent: '',
    ...overrides,
  });
}

describe('semantic edge cases, confirmed vs possible risks, and false positives', () => {
  it('flags non-overlapping edits to the same function as a possible semantic risk', () => {
    const base = [
      'export function calc(x: number): number {',
      '  const a = x + 1;',
      '  const b = a * 2;',
      '  return b;',
      '}',
    ].join('\n');
    const local = base.replace('const a = x + 1;', 'const a = x + 2;');
    const remote = base.replace('const b = a * 2;', 'const b = a * 3;');

    const report = analyze({
      fileId: 'file-same-fn',
      filePath: 'src/calc.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('possible_semantic_risk');
    expect(report.severity).toBe('warning');
    expect(report.resolutionStatus).toBe('under_review');
    expect(report.canAutoMerge).toBe(false);
    expect(report.suggestedMergedContent).toContain('const a = x + 2;');
    expect(report.suggestedMergedContent).toContain('const b = a * 3;');
    expect(report.affectedSymbols).toContain('calc');

    const risk = report.semanticFindings.find((f) => f.kind === 'concurrent_symbol_edit');
    expect(risk).toBeDefined();
    expect(risk?.confirmed).toBe(false);
    expect(risk?.uncertain).toBe(true);
    expect(risk?.symbolName).toBe('calc');
  });

  it('does not flag identical concurrent edits within the same function (false-positive guard)', () => {
    const base = 'export function calc(x: number): number {\n  return x * 0.9;\n}';
    const updated = base.replace('x * 0.9', 'x * 0.85');

    const report = analyze({
      fileId: 'file-same-identical',
      filePath: 'src/calc.ts',
      baseContent: base,
      localContent: updated,
      remoteContent: updated,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.canAutoMerge).toBe(true);
    expect(report.semanticFindings).toHaveLength(0);
    expect(report.suggestedMergedContent).toBe(updated);
  });

  it('does not flag independent method edits in the same class (class-member granularity)', () => {
    const base = [
      'export class Store {',
      '  get(k: string): string {',
      '    return k;',
      '  }',
      '  set(k: string, v: string): void {',
      '    this.lastKey = k;',
      '    this.value = v;',
      '  }',
      '}',
    ].join('\n');
    const local = base.replace('return k;', 'return k.trim();');
    const remote = base.replace('this.value = v;', 'this.value = v.trim();');

    const report = analyze({
      fileId: 'file-class-independent',
      filePath: 'src/store.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.canAutoMerge).toBe(true);
    expect(report.semanticFindings.filter((f) => f.kind === 'concurrent_symbol_edit')).toEqual([]);
    expect(report.suggestedMergedContent).toContain('return k.trim();');
    expect(report.suggestedMergedContent).toContain('this.value = v.trim();');
  });

  it('flags non-overlapping edits to the same class method as a possible semantic risk', () => {
    const base = [
      'export class Store {',
      '  compute(x: number): number {',
      '    const a = x + 1;',
      '    const b = a * 2;',
      '    return b;',
      '  }',
      '}',
    ].join('\n');
    const local = base.replace('const a = x + 1;', 'const a = x + 2;');
    const remote = base.replace('const b = a * 2;', 'const b = a * 3;');

    const report = analyze({
      fileId: 'file-class-same-method',
      filePath: 'src/store.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('possible_semantic_risk');
    expect(report.canAutoMerge).toBe(false);
    const risk = report.semanticFindings.find((f) => f.kind === 'concurrent_symbol_edit');
    expect(risk?.symbolName).toBe('Store.compute');
    expect(risk?.confirmed).toBe(false);
    expect(report.affectedSymbols).toContain('Store.compute');
  });

  it('flags differing concurrent imports from the same module as a semantic risk', () => {
    const base = [
      "import { a } from './a';",
      'export function run() {',
      '  return a();',
      '}',
    ].join('\n');
    const local = [
      "import { a } from './a';",
      "import { x } from './lib';",
      'export function run() {',
      '  return a();',
      '}',
    ].join('\n');
    const remote = [
      "import { a } from './a';",
      'export function run() {',
      '  return a();',
      '}',
      "import { y } from './lib';",
    ].join('\n');

    const report = analyze({
      fileId: 'file-import-conflict',
      filePath: 'src/run.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('possible_semantic_risk');
    expect(report.canAutoMerge).toBe(false);
    const finding = report.semanticFindings.find(
      (f) => f.kind === 'import_export_inconsistency',
    );
    expect(finding).toBeDefined();
    expect(finding?.confirmed).toBe(false);
    expect(finding?.uncertain).toBe(true);
  });

  it('does not flag identical concurrent import additions (false-positive guard)', () => {
    const base = [
      "import { a } from './a';",
      'export function run() {',
      '  return a();',
      '}',
    ].join('\n');
    const updated = [
      "import { a } from './a';",
      "import { x } from './lib';",
      'export function run() {',
      '  return a();',
      '}',
    ].join('\n');

    const report = analyze({
      fileId: 'file-import-identical',
      filePath: 'src/run.ts',
      baseContent: base,
      localContent: updated,
      remoteContent: updated,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.canAutoMerge).toBe(true);
    expect(
      report.semanticFindings.filter((f) => f.kind === 'import_export_inconsistency'),
    ).toHaveLength(0);
  });

  it('confirms an export removal that conflicts with a remote declaration modification', () => {
    const base = ['export function helper() {', '  return 1;', '}'].join('\n');
    const local = ['function helper() {', '  return 1;', '}'].join('\n');
    const remote = ['export function helper() {', '  return 3;', '}'].join('\n');

    const report = analyze({
      fileId: 'file-export-conflict',
      filePath: 'src/helper.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(true);
    expect(report.riskClassification).toBe('confirmed_conflict');
    expect(report.canAutoMerge).toBe(false);
    expect(report.suggestedMergedContent).toBeUndefined();
    const finding = report.semanticFindings.find(
      (f) => f.kind === 'import_export_inconsistency',
    );
    expect(finding?.severity).toBe('error');
    expect(finding?.confirmed).toBe(true);
    expect(finding?.symbolName).toBe('helper');
    expect(report.affectedSymbols).toContain('helper');
  });

  it('confirms symbol deletion vs a remote caller still referencing the deleted function', () => {
    const base = [
      'export function helper() {',
      '  return 1;',
      '}',
      'export function caller() {',
      '  return helper();',
      '}',
    ].join('\n');
    const local = ['export function caller() {', '  return helper();', '}'].join('\n');
    const remote = base.replace('return helper();', 'return helper() + 1;');

    const report = analyze({
      fileId: 'file-symbol-delete',
      filePath: 'src/helper.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(true);
    const finding = report.semanticFindings.find((f) => f.kind === 'delete_vs_modify');
    expect(finding?.severity).toBe('error');
    expect(finding?.confirmed).toBe(true);
    expect(finding?.symbolName).toBe('helper');
    expect(report.affectedSymbols).toEqual(expect.arrayContaining(['helper', 'caller']));
  });

  it('reports signature change vs concurrently modified compatible caller as a possible risk', () => {
    const base = [
      'export function greet(name: string): string {',
      '  return name;',
      '}',
      'export function run(): string {',
      '  return greet("world");',
      '}',
    ].join('\n');
    const local = base.replace(
      'export function greet(name: string): string {',
      'export function greet(name: string, greeting?: string): string {',
    );
    const remote = base.replace('return greet("world");', 'return greet("alice");');

    const report = analyze({
      fileId: 'file-sig-compatible',
      filePath: 'src/greet.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('possible_semantic_risk');
    expect(report.canAutoMerge).toBe(false);
    const finding = report.semanticFindings.find((f) => f.kind === 'signature_vs_caller');
    expect(finding?.severity).toBe('warning');
    expect(finding?.confirmed).toBe(false);
    expect(finding?.uncertain).toBe(true);
    expect(finding?.symbolName).toBe('greet');
  });

  it('confirms an arity-incompatible signature change against a remote caller', () => {
    const base = [
      'export function greet(name: string): string {',
      '  return name;',
      '}',
      'export function run(): string {',
      '  return greet("world");',
      '}',
    ].join('\n');
    const local = base.replace(
      'export function greet(name: string): string {',
      'export function greet(name: string, greeting: string): string {',
    );
    const remote = base.replace('return greet("world");', 'return greet("alice");');

    const report = analyze({
      fileId: 'file-sig-mismatch',
      filePath: 'src/greet.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(true);
    expect(report.riskClassification).toBe('confirmed_conflict');
    expect(report.canAutoMerge).toBe(false);
    expect(report.suggestedMergedContent).toBeUndefined();
    const finding = report.semanticFindings.find((f) => f.kind === 'signature_vs_caller');
    expect(finding?.severity).toBe('error');
    expect(finding?.confirmed).toBe(true);
    expect(finding?.symbolName).toBe('greet');
  });

  it('detects a broken relative import introduced by the local revision', () => {
    const base = 'export const value = 1;';
    const local = "import { nope } from './missing';\nexport const value = 1;";
    const remote = base;

    const report = analyze({
      fileId: 'file-broken-import',
      filePath: 'src/value.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
      projectContext: {
        localFiles: [
          { fileId: 'file-broken-import', filePath: 'src/value.ts', language: 'typescript', content: local },
        ],
        remoteFiles: [
          { fileId: 'file-broken-import', filePath: 'src/value.ts', language: 'typescript', content: remote },
        ],
      },
    });

    expect(report.hasConflict).toBe(true);
    expect(report.conflictKind).toBe('semantic_cross_file');
    expect(report.riskClassification).toBe('confirmed_conflict');
    expect(report.canAutoMerge).toBe(false);
    expect(report.crossFileImpacts.some((c) => c.kind === 'broken_import' && !c.uncertain)).toBe(true);
  });

  it('detects a cross-file signature mismatch against a caller in another file', () => {
    const apiBase = [
      'export function greet(name: string): string {',
      '  return name;',
      '}',
    ].join('\n');
    const apiLocal = [
      'export function greet(name: string, greeting: string): string {',
      '  return `${greeting} ${name}`;',
      '}',
    ].join('\n');
    const page = [
      "import { greet } from './api';",
      'export const message = greet("world");',
    ].join('\n');

    const report = analyze({
      fileId: 'file-api',
      filePath: 'src/api.ts',
      baseContent: apiBase,
      localContent: apiLocal,
      remoteContent: apiBase,
      projectContext: {
        localFiles: [
          { fileId: 'file-api', filePath: 'src/api.ts', language: 'typescript', content: apiLocal },
        ],
        remoteFiles: [
          { fileId: 'file-api', filePath: 'src/api.ts', language: 'typescript', content: apiBase },
          { fileId: 'file-page', filePath: 'src/page.ts', language: 'typescript', content: page },
        ],
      },
    });

    expect(report.hasConflict).toBe(true);
    expect(report.conflictKind).toBe('semantic_cross_file');
    const mismatch = report.crossFileImpacts.find((c) => c.kind === 'signature_mismatch');
    expect(mismatch).toBeDefined();
    expect(mismatch?.symbolName).toBe('greet');
    expect(mismatch?.uncertain).toBe(false);
    expect(report.affectedSymbols).toContain('greet');
  });

  it('accepts a one-sided file deletion without resurrecting the file', () => {
    const base = 'export const keep = 1;';
    const report = analyze({
      fileId: 'file-delete-only',
      filePath: 'src/keep.ts',
      baseContent: base,
      localContent: '',
      remoteContent: base,
      localDeleted: true,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.suggestedDeletion).toBe(true);
    expect(report.canAutoMerge).toBe(true);
    expect(report.suggestedMergedContent).toBeUndefined();
    expect(report.conflictKind).toBe('none');
    expect(report.resolutionStatus).toBe('resolved');
  });

  it('accepts a file deleted in both branches without conflict', () => {
    const base = 'export const gone = 1;';
    const report = analyze({
      fileId: 'file-delete-both',
      filePath: 'src/gone.ts',
      baseContent: base,
      localContent: '',
      remoteContent: '',
      localDeleted: true,
      remoteDeleted: true,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.suggestedDeletion).toBe(true);
    expect(report.canAutoMerge).toBe(true);
    expect(report.suggestedMergedContent).toBeUndefined();
  });

  it('falls back to line-level merge with explicit uncertainty for unsupported languages', () => {
    const base = ['def f():', '    return 1', 'def g():', '    return 2'].join('\n');
    const local = base.replace('return 1', 'return 10');
    const remote = base.replace('return 2', 'return 20');

    const report = analyze({
      fileId: 'file-python',
      filePath: 'src/main.py',
      language: 'python',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    expect(report.hasConflict).toBe(false);
    expect(report.uncertain).toBe(true);
    expect(report.canAutoMerge).toBe(true);
    expect(report.suggestedMergedContent).toContain('return 10');
    expect(report.suggestedMergedContent).toContain('return 20');
    expect(report.limitations.some((l) => l.includes('not supported'))).toBe(true);
    const finding = report.semanticFindings.find((f) => f.kind === 'uncertain_construct');
    expect(finding?.confirmed).toBe(false);
    expect(finding?.uncertain).toBe(true);
  });
});
