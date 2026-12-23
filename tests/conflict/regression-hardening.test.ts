import { afterEach, describe, expect, it } from 'vitest';
import {
  ConflictJournal,
  applyResolutionStrategy,
  analyzeThreeWayMerge,
  buildRecoverableCopyPath,
  computeLineDiffHunks,
  performThreeWayMerge,
  toConflictRecord,
  type ThreeWayMergeInput,
} from '../../packages/conflict-engine/src/index';
import {
  TypeScriptLanguageAnalyzer,
  analyzeProjectSemantics,
  clearParseCache,
  getParseCacheSize,
  parseSourceFile,
} from '../../packages/semantic-analysis/src/index';

const PROJECT_ID = 'proj-regression';

function analyze(overrides: Partial<ThreeWayMergeInput>): ReturnType<typeof analyzeThreeWayMerge> {
  return analyzeThreeWayMerge({
    projectId: PROJECT_ID,
    fileId: 'file-reg',
    filePath: 'src/reg.ts',
    language: 'typescript',
    baseContent: '',
    localContent: '',
    remoteContent: '',
    ...overrides,
  });
}

afterEach(() => {
  clearParseCache();
});

describe('regression hardening: text merge boundaries and EOL handling', () => {
  it('composes a replace with an adjacent insertion at the hunk boundary', () => {
    const base = 'export function a() { return 1; }\nexport function b() { return 2; }';
    const local = 'export function a() { return 10; }\nexport function b() { return 2; }';
    const remote =
      'export function a() { return 1; }\nexport function c() { return 3; }\nexport function b() { return 2; }';

    const merge = performThreeWayMerge(base, local, remote);
    expect(merge.hasTextConflict).toBe(false);
    expect(merge.mergedContent).toBe(
      'export function a() { return 10; }\nexport function c() { return 3; }\nexport function b() { return 2; }',
    );

    const report = analyze({ baseContent: base, localContent: local, remoteContent: remote });
    expect(report.hasConflict).toBe(false);
    expect(report.canAutoMerge).toBe(true);
    expect(report.suggestedMergedContent).toContain('return 10;');
    expect(report.suggestedMergedContent).toContain('function c()');
  });

  it('still flags an insertion strictly inside a replaced base range', () => {
    const base = 'const a = 1;\nconst b = 2;';
    const local = 'const a = 10;\nconst b = 20;';
    const remote = 'const a = 1;\nconst mid = 5;\nconst b = 2;';

    const report = analyze({ baseContent: base, localContent: local, remoteContent: remote });
    expect(report.hasConflict).toBe(true);
    expect(report.conflictKind).toBe('text_overlap');
  });

  it('surfaces a line-ending-only change as a replace hunk', () => {
    const base = 'export const a = 1;\r\nexport const b = 2;';
    const lfOnly = 'export const a = 1;\nexport const b = 2;';
    const hunks = computeLineDiffHunks(base, lfOnly);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].kind).toBe('replace');
    expect(hunks[0].baseLines).toEqual(['export const a = 1;', 'export const b = 2;']);

    const report = analyze({
      baseContent: base,
      localContent: lfOnly,
      remoteContent: base,
    });
    expect(report.hasConflict).toBe(false);
    expect(report.localDiffs).toHaveLength(1);
    // Remote is unchanged, so the one-sided local EOL normalization is applied.
    expect(report.suggestedMergedContent).toBe(lfOnly);
  });

  it('preserves CRLF when both branches edit non-overlapping lines', () => {
    const base = ['export const a = 1;', 'export const b = 2;', 'export const c = 3;'].join('\r\n');
    const local = ['export const a = 10;', 'export const b = 2;', 'export const c = 3;'].join('\r\n');
    const remote = ['export const a = 1;', 'export const b = 20;', 'export const c = 3;'].join('\r\n');

    const report = analyze({ baseContent: base, localContent: local, remoteContent: remote });
    expect(report.hasConflict).toBe(false);
    expect(report.canAutoMerge).toBe(true);
    expect(report.suggestedMergedContent).toBe(
      ['export const a = 10;', 'export const b = 20;', 'export const c = 3;'].join('\r\n'),
    );
    expect(report.suggestedMergedContent).not.toMatch(/(?<!\r)\n/);
  });
});

describe('regression hardening: symbol-level semantic analysis', () => {
  it('treats a local-only rename with updated callers as clean', () => {
    const base =
      'function oldFn(x: number) { return x; }\nexport function caller() { return oldFn(1); }';
    const local =
      'function newFn(x: number) { return x; }\nexport function caller() { return newFn(1); }';

    const report = analyze({ baseContent: base, localContent: local, remoteContent: base });
    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.canAutoMerge).toBe(true);
    expect(report.suggestedMergedContent).toBe(local);
  });

  it('treats a local-only signature change with updated callers as clean', () => {
    const base =
      "export function greet(name: string): string { return name; }\nexport function run() { return greet('w'); }";
    const local =
      "export function greet(name: string, greeting: string): string { return greeting + name; }\nexport function run() { return greet('w', 'hi'); }";

    const report = analyze({ baseContent: base, localContent: local, remoteContent: base });
    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.canAutoMerge).toBe(true);
  });

  it('does not confuse independent class method signature changes', () => {
    const base = [
      'export class Store {',
      '  get(k: string): string { return k; }',
      '  set(k: string, v: string): void {}',
      '}',
    ].join('\n');
    const local = [
      'export class Store {',
      "  get(k: string, fallback?: string): string { return k || fallback || ''; }",
      '  set(k: string, v: string): void {}',
      '}',
    ].join('\n');
    const remote = [
      'export class Store {',
      '  get(k: string): string { return k; }',
      '  set(k: string, v: string, force?: boolean): void {}',
      '}',
    ].join('\n');

    const report = analyze({
      filePath: 'src/store.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });
    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.suggestedMergedContent).toContain('fallback?: string');
    expect(report.suggestedMergedContent).toContain('force?: boolean');
  });

  it('does not flag a local-only class method addition against another method signature edit', () => {
    const base = ['export class C {', '  a(x: string): void {}', '  b(y: string): void {}', '}'].join(
      '\n',
    );
    const local = [
      'export class C {',
      '  a(x: string): void {}',
      '  b(y: string): void {}',
      '  c(z: string): void {}',
      '}',
    ].join('\n');
    const remote = ['export class C {', '  a(x: string, q: string): void {}', '  b(y: string): void {}', '}'].join(
      '\n',
    );

    const report = analyze({ baseContent: base, localContent: local, remoteContent: remote });
    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.canAutoMerge).toBe(true);
  });

  it('does not treat interface deletion as a delete-vs-modify symbol conflict', () => {
    const base = 'export interface Foo { bar: string; }\nexport const x = 1;';
    const local = 'export const x = 1;';

    const report = analyze({ baseContent: base, localContent: local, remoteContent: base });
    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.canAutoMerge).toBe(true);
  });

  it('does not treat property keys or member accesses as references to a deleted function', () => {
    const base = [
      'export function foo() { return 1; }',
      'export const obj = { foo: 2 };',
      'export function run() { return obj.foo; }',
    ].join('\n');
    const local = ['export const obj = { foo: 2 };', 'export function run() { return obj.foo; }'].join(
      '\n',
    );

    const parsedBase = parseSourceFile({
      fileId: 'file-ref',
      filePath: 'src/ref.ts',
      language: 'typescript',
      content: base,
    });
    const fooReferences = parsedBase.references.filter((r) => r.name === 'foo');
    // `foo:` is a property key and `obj.foo` is a member call; neither is a
    // bare identifier reference to the function declaration.
    expect(fooReferences).toHaveLength(0);

    const report = analyze({ baseContent: base, localContent: local, remoteContent: base });
    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
  });

  it('skips arity checks for spread call arguments', () => {
    const base = [
      'export function greet(a: string, b: string) { return a + b; }',
      "export const args: [string,string] = ['a','b'];",
      'export function run() { return greet(...args); }',
    ].join('\n');
    const remote = base.replace(
      'export function greet(a: string, b: string)',
      'export function greet(a: string, b: string, c: string)',
    );

    const report = analyze({ baseContent: base, localContent: base, remoteContent: remote });
    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.semanticFindings.filter((f) => f.kind === 'signature_vs_caller')).toEqual([]);
  });

  it('flags a same-branch incompatible arity change without waiting for the other branch', () => {
    const base = [
      'export function greet(name: string): string { return name; }',
      "export function run() { return greet('world'); }",
    ].join('\n');
    const local = base.replace(
      'export function greet(name: string): string',
      'export function greet(name: string, extra: string): string',
    );

    const report = analyze({ baseContent: base, localContent: local, remoteContent: base });
    expect(report.hasConflict).toBe(true);
    const finding = report.semanticFindings.find((f) => f.kind === 'signature_vs_caller');
    expect(finding?.severity).toBe('error');
    expect(finding?.confirmed).toBe(true);
    expect(finding?.symbolName).toBe('greet');
  });

  it('reports a type-only signature change with unchanged callers as a possible risk', () => {
    const base =
      "export function greet(name: string): string { return name; }\nexport function run() { return greet('x'); }";
    const local =
      "export function greet(name: number): string { return String(name); }\nexport function run() { return greet('x'); }";

    const report = analyze({ baseContent: base, localContent: local, remoteContent: base });
    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('possible_semantic_risk');
    expect(report.resolutionStatus).toBe('under_review');
    expect(report.canAutoMerge).toBe(false);
    const finding = report.semanticFindings.find((f) => f.kind === 'signature_vs_caller');
    expect(finding?.severity).toBe('warning');
    expect(finding?.confirmed).toBe(false);
    expect(finding?.uncertain).toBe(true);
  });

  it('treats a heuristic rename colliding with a remote body edit as a possible risk, not a confirmed conflict', () => {
    const base = ['function oldFn(a: number) {', '  const x = a + 1;', '  return x;', '}'].join('\n');
    const local = ['function newFn(a: number) {', '  const x = a + 1;', '  return x;', '}'].join('\n');
    const remote = ['function oldFn(a: number) {', '  const x = a + 1;', '  return x * 2;', '}'].join('\n');

    const report = analyze({ baseContent: base, localContent: local, remoteContent: remote });
    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('possible_semantic_risk');
    expect(report.resolutionStatus).toBe('under_review');
    expect(report.canAutoMerge).toBe(false);
    expect(report.suggestedMergedContent).toContain('function newFn');
    expect(report.suggestedMergedContent).toContain('return x * 2;');

    const finding = report.semanticFindings.find((f) => f.kind === 'rename_vs_caller');
    expect(finding?.severity).toBe('warning');
    expect(finding?.confirmed).toBe(false);
    expect(finding?.uncertain).toBe(true);
    expect(finding?.symbolName).toBe('oldFn');
  });

  it('confirms removing an import binding that the other branch newly uses', () => {
    const base = "import { helper } from './a';\nexport function run() {\n  return 1;\n}";
    const local = 'export function run() {\n  return 1;\n}';
    const remote = "import { helper } from './a';\nexport function run() {\n  return helper();\n}";

    const report = analyze({ baseContent: base, localContent: local, remoteContent: remote });
    expect(report.hasConflict).toBe(true);
    const finding = report.semanticFindings.find(
      (f) => f.kind === 'import_export_inconsistency',
    );
    expect(finding?.confirmed).toBe(true);
    expect(finding?.severity).toBe('error');
    expect(finding?.symbolName).toBe('helper');
  });

  it('treats a local-only symbol deletion with updated callers as clean', () => {
    const base = 'function oldFn() { return 1; }\nexport function caller() { return oldFn(); }';
    const local = 'export function caller() { return 2; }';

    const report = analyze({ baseContent: base, localContent: local, remoteContent: base });
    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.canAutoMerge).toBe(true);
  });

  it('confirms duplicate declarations when both branches add the same function at different positions', () => {
    const base = 'export const a = 1;';
    const local = 'export function dup() { return 1; }\nexport const a = 1;';
    const remote = 'export const a = 1;\nexport function dup() { return 1; }';

    const report = analyze({ baseContent: base, localContent: local, remoteContent: remote });
    expect(report.hasConflict).toBe(true);
    expect(report.riskClassification).toBe('confirmed_conflict');
    expect(report.canAutoMerge).toBe(false);
    expect(report.suggestedMergedContent).toBeUndefined();
    const finding = report.semanticFindings.find((f) => f.kind === 'concurrent_declaration_edit');
    expect(finding?.severity).toBe('error');
    expect(finding?.confirmed).toBe(true);
    expect(finding?.symbolName).toBe('dup');
    expect(finding?.message).toContain('2 copies');
  });

  it('confirms duplicate interface declarations when both branches add the same interface at different positions', () => {
    const base = 'export const a = 1;';
    const local = 'export interface I { x: string; }\nexport const a = 1;';
    const remote = 'export const a = 1;\nexport interface I { x: string; }';

    const report = analyze({
      filePath: 'src/types.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });
    expect(report.hasConflict).toBe(true);
    const finding = report.semanticFindings.find((f) => f.kind === 'concurrent_declaration_edit');
    expect(finding?.severity).toBe('error');
    expect(finding?.confirmed).toBe(true);
    expect(finding?.symbolName).toBe('I');
  });
});

describe('regression hardening: deletion flags, cross-file analysis, and base suppression', () => {
  it('confirms a one-sided deletion when a dependent project file still imports the deleted module', () => {
    const base = 'export function helper() { return 1; }';
    const caller = "import { helper } from './x';\nexport const v = helper();";

    const report = analyze({
      fileId: 'f',
      filePath: 'src/x.ts',
      baseContent: base,
      localContent: '',
      remoteContent: base,
      localDeleted: true,
      projectContext: {
        localFiles: [
          { fileId: 'f2', filePath: 'src/caller.ts', language: 'typescript', content: caller },
        ],
        remoteFiles: [
          { fileId: 'f2', filePath: 'src/caller.ts', language: 'typescript', content: caller },
        ],
      },
    });

    expect(report.hasConflict).toBe(true);
    expect(report.conflictKind).toBe('semantic_cross_file');
    expect(report.riskClassification).toBe('confirmed_conflict');
    expect(report.suggestedDeletion).toBe(false);
    expect(report.canAutoMerge).toBe(false);
    const impact = report.crossFileImpacts.find((c) => c.kind === 'broken_import');
    expect(impact).toBeDefined();
    expect(impact?.uncertain).toBe(false);
    expect(impact?.targetFileId).toBe('f');
  });

  it('suppresses a pre-existing broken import in the target file when only target snapshots are given', () => {
    const base = "import { nope } from './missing';\nexport function f() { return 1; }";
    const local = "import { nope } from './missing';\nexport function f() { return 2; }";

    const report = analyze({
      fileId: 'f',
      filePath: 'src/x.ts',
      baseContent: base,
      localContent: local,
      remoteContent: base,
      projectContext: {
        remoteFiles: [
          { fileId: 'f', filePath: 'src/x.ts', language: 'typescript', content: base },
        ],
        localFiles: [
          { fileId: 'f', filePath: 'src/x.ts', language: 'typescript', content: local },
        ],
      },
    });

    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('clean');
    expect(report.crossFileImpacts).toEqual([]);
  });

  it('suppresses pre-existing dependent-file issues when explicit baseFiles are supplied', () => {
    const api = 'export function helper() { return 1; }';
    const page = "import { nope } from './missing';\nexport const page = 1;";

    const report = analyze({
      fileId: 'api',
      filePath: 'src/api.ts',
      baseContent: api,
      localContent: api,
      remoteContent: 'export function helper() { return 2; }',
      projectContext: {
        baseFiles: [
          { fileId: 'api', filePath: 'src/api.ts', language: 'typescript', content: api },
          { fileId: 'page', filePath: 'src/page.ts', language: 'typescript', content: page },
        ],
        localFiles: [
          { fileId: 'api', filePath: 'src/api.ts', language: 'typescript', content: api },
          { fileId: 'page', filePath: 'src/page.ts', language: 'typescript', content: page },
        ],
        remoteFiles: [
          {
            fileId: 'api',
            filePath: 'src/api.ts',
            language: 'typescript',
            content: 'export function helper() { return 2; }',
          },
          { fileId: 'page', filePath: 'src/page.ts', language: 'typescript', content: page },
        ],
      },
    });

    expect(report.hasConflict).toBe(false);
    expect(report.crossFileImpacts).toEqual([]);
  });

  it('flags an agreed deletion when another project file still depends on the module', () => {
    const base = 'export function helper() { return 1; }';
    const caller = "import { helper } from './x';\nexport const v = helper();";

    const report = analyze({
      fileId: 'f',
      filePath: 'src/x.ts',
      baseContent: base,
      localContent: '',
      remoteContent: '',
      localDeleted: true,
      remoteDeleted: true,
      projectContext: {
        localFiles: [
          { fileId: 'f2', filePath: 'src/caller.ts', language: 'typescript', content: caller },
        ],
        remoteFiles: [
          { fileId: 'f2', filePath: 'src/caller.ts', language: 'typescript', content: caller },
        ],
      },
    });

    expect(report.hasConflict).toBe(true);
    expect(report.suggestedDeletion).toBe(false);
    expect(report.crossFileImpacts.some((c) => c.kind === 'broken_import' && !c.uncertain)).toBe(true);
  });

  it('detects re-export chains with missing symbols and broken re-export targets', () => {
    const files = [
      { fileId: 'a', filePath: 'src/a.ts', language: 'typescript', content: 'export const yes = 1;' },
      {
        fileId: 'b',
        filePath: 'src/b.ts',
        language: 'typescript',
        content: "export { nope } from './a'; export { gone } from './missing';",
      },
      {
        fileId: 'c',
        filePath: 'src/c.ts',
        language: 'typescript',
        content:
          "import { nope } from './b'; import * as api from './b'; export const z = nope + api.gone;",
      },
    ];

    const issues = analyzeProjectSemantics(files).issues;
    expect(
      issues.some(
        (i) => i.kind === 'missing_export' && i.fileId === 'b' && i.symbolName === 'nope',
      ),
    ).toBe(true);
    expect(
      issues.some(
        (i) => i.kind === 'broken_import' && i.fileId === 'b' && i.moduleSpecifier === './missing',
      ),
    ).toBe(true);
    expect(
      issues.some(
        (i) => i.kind === 'missing_export' && i.fileId === 'c' && i.symbolName === 'nope',
      ),
    ).toBe(true);
  });

  it('detects a namespace import access for a missing export', () => {
    const target = 'export const x = 1;';
    const page = "import * as api from './x';\nexport const y = api.missing();";

    const report = analyze({
      fileId: 'f',
      filePath: 'src/x.ts',
      baseContent: target,
      localContent: target,
      remoteContent: target,
      projectContext: {
        remoteFiles: [
          { fileId: 'f', filePath: 'src/x.ts', language: 'typescript', content: target },
          { fileId: 'g', filePath: 'src/y.ts', language: 'typescript', content: page },
        ],
      },
    });

    expect(report.hasConflict).toBe(true);
    expect(report.conflictKind).toBe('semantic_cross_file');
    expect(
      report.crossFileImpacts.some(
        (c) => c.kind === 'missing_export' && c.uncertain === false && c.symbolName === 'missing',
      ),
    ).toBe(true);
  });

  it('checks default export assignment call arity across files', () => {
    const target =
      'function greet(a: string, b: string) { return a + b; }\nexport default greet;';
    const page = "import greet from './x';\nexport const y = greet('only-one');";

    const report = analyze({
      fileId: 'f',
      filePath: 'src/x.ts',
      baseContent: target,
      localContent: target,
      remoteContent: target,
      projectContext: {
        remoteFiles: [
          { fileId: 'f', filePath: 'src/x.ts', language: 'typescript', content: target },
          { fileId: 'g', filePath: 'src/y.ts', language: 'typescript', content: page },
        ],
      },
    });

    expect(report.hasConflict).toBe(true);
    const mismatch = report.crossFileImpacts.find((c) => c.kind === 'signature_mismatch');
    expect(mismatch).toBeDefined();
    expect(mismatch?.uncertain).toBe(false);
    expect(mismatch?.message).toContain('passes 1 argument');
  });

  it('keeps file identity for path-like project file keys in findCrossFileImpacts', async () => {
    const analyzer = new TypeScriptLanguageAnalyzer();
    const helper = 'export function helper() { return 1; }';
    const page = "import { helper } from './a';\nexport const v = helper();";

    const refs = await analyzer.findCrossFileImpacts(
      'src/a.ts',
      new Map([
        ['src/a.ts', helper],
        ['src/b.ts', page],
      ]),
    );

    expect(refs.length).toBeGreaterThan(0);
    expect(refs.every((r) => r.definedInFileId === 'src/a.ts')).toBe(true);
    expect(refs.every((r) => r.referencedInFileId === 'src/b.ts')).toBe(true);
  });
});

describe('regression hardening: parser cache and language validation', () => {
  it('rejects non-JS/TS extensions even when the claimed language is typescript', () => {
    const parsed = parseSourceFile({
      fileId: 'py',
      filePath: 'src/main.py',
      language: 'typescript',
      content: 'def f():\n    return 1',
    });
    expect(parsed.supported).toBe(false);
    expect(parsed.declarations).toEqual([]);
  });

  it('accepts .mjs and .cjs module files', () => {
    const mjs = parseSourceFile({
      fileId: 'mjs',
      filePath: 'src/mod.mjs',
      language: 'javascript',
      content: 'export function run() { return 1; }',
    });
    const cjs = parseSourceFile({
      fileId: 'cjs',
      filePath: 'src/mod.cjs',
      language: 'javascript',
      content: 'module.exports = { run: () => 1 };',
    });
    expect(mjs.supported).toBe(true);
    expect(mjs.declarations.some((d) => d.name === 'run' && d.exported)).toBe(true);
    expect(cjs.supported).toBe(true);
  });

  it('caches immutable parse results with bounded, clearable storage', () => {
    const input = {
      fileId: 'cached',
      filePath: 'src/cached.ts',
      language: 'typescript',
      content: 'export const value = 1;',
    };
    const first = parseSourceFile(input);
    const second = parseSourceFile(input);
    expect(second).toBe(first);
    expect(getParseCacheSize()).toBe(1);
    clearParseCache();
    expect(getParseCacheSize()).toBe(0);
  });
});

describe('regression hardening: contract mapping, journal resolution, and recovery validation', () => {
  it('treats the merged_only snapshot source as an explicit uncertain review state', () => {
    const report = analyze({
      fileId: 'file-yjs',
      filePath: 'src/yjs.ts',
      baseContent: '',
      localContent: 'const x = 12;',
      remoteContent: 'const x = 12;',
      revisionMetadata: { snapshotSource: 'merged_only' },
    });

    expect(report.hasConflict).toBe(false);
    expect(report.riskClassification).toBe('possible_semantic_risk');
    expect(report.conflictKind).toBe('none');
    expect(report.resolutionStatus).toBe('under_review');
    expect(report.uncertain).toBe(true);
    expect(report.canAutoMerge).toBe(false);
    const finding = report.semanticFindings.find((f) => f.kind === 'uncertain_construct');
    expect(finding?.confirmed).toBe(false);
    expect(finding?.uncertain).toBe(true);
  });

  it('emits deterministic UUID-compatible conflict IDs that include project context', () => {
    const input: ThreeWayMergeInput = {
      projectId: PROJECT_ID,
      fileId: 'f',
      filePath: 'src/x.ts',
      language: 'typescript',
      baseContent: 'export const x = 1;',
      localContent: 'export const x = 2;',
      remoteContent: 'export const x = 3;',
    };
    const first = analyze(input);
    const second = analyze(input);
    expect(first.conflictId).toBe(second.conflictId);
    expect(first.conflictId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    const withContext = analyze({
      ...input,
      projectContext: {
        remoteFiles: [
          {
            fileId: 'other',
            filePath: 'src/other.ts',
            language: 'typescript',
            content: 'export const y = 1;',
          },
        ],
      },
    });
    expect(withContext.conflictId).not.toBe(first.conflictId);
  });

  it('preserves empty merged content references and maps range spans in toConflictRecord', () => {
    const emptyMerged = analyze({
      baseContent: 'export const x = 1;',
      localContent: '',
      remoteContent: '',
    });
    const emptyRecord = toConflictRecord(emptyMerged);
    expect(emptyMerged.suggestedMergedContent).toBe('');
    expect(emptyRecord.mergedContentRef).toBe(`snap:${emptyMerged.conflictId}:merged`);
    expect(emptyRecord.conflictKind).toBe('non_overlap_same_file');

    const base = [
      'export function a() {',
      '  return 1;',
      '}',
      'export function b() {',
      '  return 2;',
      '}',
    ].join('\n');
    const local = base.replace('return 1;', 'return 10;').replace('return 2;', 'return 20;');
    const remote = base.replace('return 1;', 'return 100;');
    const spanReport = analyze({ baseContent: base, localContent: local, remoteContent: remote });
    const spanRecord = toConflictRecord(spanReport);
    const expectedStart = Math.min(...spanReport.affectedRanges.map((r) => r.startLine));
    const expectedEnd = Math.max(...spanReport.affectedRanges.map((r) => r.endLine));
    expect(expectedStart).toBeLessThan(expectedEnd);
    expect(spanRecord.affectedRangeStart).toBe(expectedStart);
    expect(spanRecord.affectedRangeEnd).toBe(expectedEnd);
  });

  it('adds classification fields and evidence to the contract record for possible risks', () => {
    const base =
      "export function greet(name: string): string { return name; }\nexport function run() { return greet('x'); }";
    const local =
      "export function greet(name: number): string { return String(name); }\nexport function run() { return greet('x'); }";

    const report = analyze({ baseContent: base, localContent: local, remoteContent: base });
    const record = toConflictRecord(report);
    expect(report.riskClassification).toBe('possible_semantic_risk');
    expect(report.conflictKind).toBe('none');
    expect(record.riskClassification).toBe('possible_semantic_risk');
    expect(record.hasConflict).toBe(false);
    expect(record.uncertain).toBe(true);
    // Frozen ConflictClass has no 'none'; additive fields/evidence preserve the
    // true report kind while keeping a valid contract value.
    expect(record.conflictKind).toBe('non_overlap_same_file');
    expect(record.evidence).toEqual(
      expect.arrayContaining([
        'reportConflictKind=none',
        'hasConflict=false',
        'riskClassification=possible_semantic_risk',
      ]),
    );
  });

  it('records suggestedDeletion in the contract record and evidence', () => {
    const base = 'export const keep = 1;';
    const report = analyze({
      baseContent: base,
      localContent: '',
      remoteContent: base,
      localDeleted: true,
    });
    const record = toConflictRecord(report);
    expect(report.suggestedDeletion).toBe(true);
    expect(record.suggestedDeletion).toBe(true);
    expect(record.mergedContentRef).toBeUndefined();
    expect(record.evidence).toContain('suggestedDeletion=true');
  });

  it('makes ConflictJournal.resolveConflict store a resolved snapshot and recoverable copy', () => {
    const base = 'export const x = 1;';
    const local = 'export const x = 2;';
    const remote = 'export const x = 3;';
    const report = analyze({
      fileId: 'file-x',
      filePath: 'src/x.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });

    const journal = new ConflictJournal();
    const record = journal.recordFromReport(report);
    const resolved = journal.resolveConflict(record.conflictId, 'keep_both', 'dev-4');

    expect(resolved.status).toBe('resolved');
    expect(resolved.resolutionStrategy).toBe('keep_both');
    expect(resolved.resolvedBy).toBe('dev-4');
    expect(resolved.mergedContentRef).toBe(`snap:${record.conflictId}:resolved`);
    expect(journal.getSnapshot(resolved.mergedContentRef!)).toBe(local);
    expect(journal.getSnapshot(`snap:${record.conflictId}:recoverable-copy`)).toBe(remote);
    // Original snapshots remain untouched.
    expect(journal.getSnapshot(record.baseContentRef)).toBe(base);
    expect(journal.getSnapshot(record.localContentRef)).toBe(local);
    expect(journal.getSnapshot(record.remoteContentRef)).toBe(remote);
    expect(journal.getRecord(record.conflictId)?.status).toBe('resolved');
  });

  it('avoids keep_both recoverable-copy path collisions across records', () => {
    const first = analyze({
      fileId: 'file-x1',
      filePath: 'src/x.ts',
      baseContent: 'export const x = 1;',
      localContent: 'export const x = 2;',
      remoteContent: 'export const x = 3;',
    });
    const second = analyze({
      fileId: 'file-x2',
      filePath: 'src/x.ts',
      baseContent: 'export const y = 1;',
      localContent: 'export const y = 2;',
      remoteContent: 'export const y = 3;',
    });
    expect(first.conflictId).not.toBe(second.conflictId);

    const journal = new ConflictJournal();
    const r1 = journal.recordFromReport(first);
    const r2 = journal.recordFromReport(second);
    const res1 = journal.recoverConflict({
      conflictId: r1.conflictId,
      strategy: 'keep_both',
      actorId: 'dev-4',
    });
    const res2 = journal.recoverConflict({
      conflictId: r2.conflictId,
      strategy: 'keep_both',
      actorId: 'dev-4',
    });

    expect(res1.recovery.recoverableCopy?.filePath).toBe('src/x.remote-copy.ts');
    expect(res2.recovery.recoverableCopy?.filePath).toBe('src/x.remote-copy-2.ts');
    expect(res2.recovery.recoverableCopy?.content).toBe('export const y = 3;');
  });

  it('falls back deterministically when manual_merge has no editor content', () => {
    const base = [
      'export function calc(x: number): number {',
      '  const a = x + 1;',
      '  const b = a * 2;',
      '  return b;',
      '}',
    ].join('\n');
    const local = base.replace('const a = x + 1;', 'const a = x + 2;');
    const remote = base.replace('const b = a * 2;', 'const b = a * 3;');
    const riskReport = analyze({
      fileId: 'file-risk',
      filePath: 'src/calc.ts',
      baseContent: base,
      localContent: local,
      remoteContent: remote,
    });
    expect(riskReport.suggestedMergedContent).toBeDefined();

    const journal = new ConflictJournal();
    const riskRecord = journal.recordFromReport(riskReport);
    const resolvedRisk = journal.recoverConflict({
      conflictId: riskRecord.conflictId,
      strategy: 'manual_merge',
      actorId: 'dev-4',
    });
    expect(resolvedRisk.recovery.resolvedContent).toBe(riskReport.suggestedMergedContent);
    expect(resolvedRisk.record.evidence).toContain(
      'manual_merge fallback: used suggestedMergedContent draft',
    );

    const conflictReport = analyze({
      fileId: 'file-conflict',
      filePath: 'src/conflict.ts',
      baseContent: 'export const x = 1;',
      localContent: 'export const x = 2;',
      remoteContent: 'export const x = 3;',
    });
    expect(conflictReport.suggestedMergedContent).toBeUndefined();
    const conflictRecord = journal.recordFromReport(conflictReport);
    const resolvedConflict = journal.recoverConflict({
      conflictId: conflictRecord.conflictId,
      strategy: 'manual_merge',
      actorId: 'dev-4',
    });
    expect(resolvedConflict.recovery.resolvedContent).toBe('export const x = 2;');
    expect(resolvedConflict.record.evidence).toContain(
      'manual_merge fallback: used preserved local snapshot',
    );
  });

  it('rejects unknown conflict IDs and invalid resolution strategies at runtime', () => {
    const journal = new ConflictJournal();
    expect(() =>
      journal.resolveConflict('00000000-0000-0000-0000-000000000000', 'keep_local', 'dev-4'),
    ).toThrow(/not found/i);

    const report = analyze({
      fileId: 'file-strategy',
      filePath: 'src/x.ts',
      baseContent: 'export const x = 1;',
      localContent: 'export const x = 2;',
      remoteContent: 'export const x = 3;',
    });
    const record = journal.recordFromReport(report);
    expect(() =>
      journal.resolveConflict(record.conflictId, 'overwrite_everything' as never, 'dev-4'),
    ).toThrow(/Unsupported resolution strategy/i);

    expect(() =>
      applyResolutionStrategy({
        conflictId: report.conflictId,
        fileId: report.fileId,
        filePath: report.filePath,
        baseContent: report.baseContent,
        localContent: report.localContent,
        remoteContent: report.remoteContent,
        strategy: 'overwrite_everything' as never,
        actorId: 'dev-4',
      }),
    ).toThrow(/Unsupported resolution strategy/i);

    expect(() =>
      applyResolutionStrategy({
        conflictId: report.conflictId,
        fileId: report.fileId,
        filePath: report.filePath,
        baseContent: report.baseContent,
        localContent: report.localContent,
        remoteContent: report.remoteContent,
        strategy: 'manual_merge',
        actorId: 'dev-4',
      }),
    ).toThrow(/manualMergedContent/);
  });

  it('builds collision-free recoverable paths for windows, extensionless, and occupied paths', () => {
    expect(
      buildRecoverableCopyPath('src/x.ts', 'remote-copy', [
        'src/x.remote-copy.ts',
        'src/x.remote-copy-2.ts',
      ]),
    ).toBe('src/x.remote-copy-3.ts');
    expect(buildRecoverableCopyPath('src\\x.ts')).toBe('src\\x.remote-copy.ts');
    expect(buildRecoverableCopyPath('README')).toBe('README.remote-copy');

    const result = applyResolutionStrategy({
      conflictId: '00000000-0000-0000-0000-000000000001',
      fileId: 'file-x',
      filePath: 'src/x.ts',
      baseContent: 'base',
      localContent: 'local',
      remoteContent: 'remote',
      strategy: 'keep_both',
      actorId: 'dev-4',
      existingPaths: ['src/x.remote-copy.ts'],
    });
    expect(result.resolvedContent).toBe('local');
    expect(result.recoverableCopy).toEqual({
      filePath: 'src/x.remote-copy-2.ts',
      content: 'remote',
    });
    expect(result.preservedRevisions).toEqual({
      baseContent: 'base',
      localContent: 'local',
      remoteContent: 'remote',
    });
  });
});
