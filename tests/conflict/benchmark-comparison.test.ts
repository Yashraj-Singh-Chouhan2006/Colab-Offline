import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  ThreeWayMergeInput,
  analyzeThreeWayMerge,
  performThreeWayMerge,
} from '../../packages/conflict-engine/src/index';
import {
  analyzeProjectSemantics,
  parseSourceFile,
} from '../../packages/semantic-analysis/src/index';

interface BenchmarkCase {
  id: string;
  label: 'conflict' | 'clean';
  input: ThreeWayMergeInput;
  /**
   * Illustrative human resolution, kept for documentation only. It is NOT fed
   * into any engine's output or buildability score; buildability only measures
   * outputs an engine would auto-apply without human review.
   */
  referenceHumanResolution?: string;
}

interface CaseResult {
  expectedConflict: boolean;
  detectedConflict: boolean;
  latencyMs: number;
  /** True when the engine would apply its output without human review. */
  autoApplied: boolean;
  /** Only evaluated when autoApplied is true. */
  buildableAfter: boolean | null;
}

interface EngineMetrics {
  name: string;
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  fpr: number | null;
  fnr: number | null;
  avgLatencyMs: number;
  autoAppliedCases: number;
  autoMergeBuildSuccessRate: number | null;
  unsafeAutoMergeCount: number;
}

function computeMetrics(name: string, results: CaseResult[]): EngineMetrics {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let totalLatency = 0;
  let autoAppliedCases = 0;
  let autoMergeBuildSuccess = 0;
  let unsafeAutoMergeCount = 0;

  for (const r of results) {
    if (r.expectedConflict && r.detectedConflict) tp += 1;
    else if (!r.expectedConflict && r.detectedConflict) fp += 1;
    else if (!r.expectedConflict && !r.detectedConflict) tn += 1;
    else if (r.expectedConflict && !r.detectedConflict) fn += 1;

    totalLatency += r.latencyMs;
    if (r.autoApplied) {
      autoAppliedCases += 1;
      if (r.buildableAfter === true) autoMergeBuildSuccess += 1;
      else unsafeAutoMergeCount += 1;
    }
  }

  // Undefined ratios are reported as null instead of being defaulted to a
  // flattering 1.0 (for example precision when an engine flags nothing).
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  const fpr = fp + tn === 0 ? null : fp / (fp + tn);
  const fnr = fn + tp === 0 ? null : fn / (fn + tp);

  return {
    name,
    tp,
    fp,
    tn,
    fn,
    precision,
    recall,
    fpr,
    fnr,
    avgLatencyMs: totalLatency / results.length,
    autoAppliedCases,
    autoMergeBuildSuccessRate:
      autoAppliedCases === 0 ? null : autoMergeBuildSuccess / autoAppliedCases,
    unsafeAutoMergeCount,
  };
}

type ProjectViewFile = {
  fileId: string;
  filePath: string;
  language: string;
  content: string;
};

/**
 * Builds the same 3-way project view a sophisticated caller would have after
 * reconciliation, substituting `content` (or removing the file when `null`)
 * for the target. Non-target files are three-way merged when base/local/remote
 * snapshots exist; if that merge itself has a text conflict we fall back to
 * local content (documented limitation of this harness, not of an engine).
 */
function buildMergedProject(
  input: ThreeWayMergeInput,
  content: string | null,
): ProjectViewFile[] {
  const project = input.projectContext;
  if (!project) {
    return content === null
      ? []
      : [{ fileId: input.fileId, filePath: input.filePath, language: input.language, content }];
  }
  const baseById = new Map((project.baseFiles ?? []).map((f) => [f.fileId, f]));
  const localById = new Map((project.localFiles ?? []).map((f) => [f.fileId, f]));
  const remoteById = new Map((project.remoteFiles ?? []).map((f) => [f.fileId, f]));
  const ids = new Set<string>([
    ...baseById.keys(),
    ...localById.keys(),
    ...remoteById.keys(),
    input.fileId,
  ]);

  const view: ProjectViewFile[] = [];
  for (const id of ids) {
    if (id === input.fileId) {
      if (content === null) continue;
      view.push({
        fileId: input.fileId,
        filePath: input.filePath,
        language: input.language,
        content,
      });
      continue;
    }
    const base = baseById.get(id);
    const local = localById.get(id);
    const remote = remoteById.get(id);
    const sample = local ?? remote ?? base;
    if (!sample) continue;
    let mergedContent = sample.content;
    if (base && local && remote) {
      const merged = performThreeWayMerge(base.content, local.content, remote.content);
      mergedContent = merged.hasTextConflict
        ? local.content
        : (merged.mergedContent ?? local.content);
    } else if (local && remote) {
      mergedContent = local.content;
    }
    view.push({ ...sample, fileId: id, content: mergedContent });
  }
  return view;
}

function issueKey(i: {
  kind: string;
  fileId: string;
  targetFileId?: string;
  symbolName?: string;
  message: string;
}): string {
  return [i.kind, i.fileId, i.targetFileId ?? '', i.symbolName ?? '', i.message].join('|');
}

/**
 * Heuristic buildability check, deliberately documented as non-authoritative
 * (no tsc/tsc --noEmit run): new syntax errors in the target file or new
 * non-uncertain cross-file semantic issues in the merged project compared to
 * the base project make the output count as unbuildable.
 *
 * `content === null` means the target file was deleted.
 */
function isCodeBuildable(input: ThreeWayMergeInput, content: string | null): boolean {
  const target = {
    fileId: input.fileId,
    filePath: input.filePath,
    language: input.language,
    content: content ?? '',
  };
  if (content !== null) {
    const parsed = parseSourceFile(target);
    const baseParsed = parseSourceFile({ ...target, content: input.baseContent });
    const baseDiagMessages = new Set(baseParsed.diagnostics.map((d) => d.message));
    if (parsed.diagnostics.some((d) => !baseDiagMessages.has(d.message))) return false;
  }

  const project = input.projectContext;
  const candidateFiles = buildMergedProject(input, content);
  const candidateIndex = analyzeProjectSemantics(candidateFiles);
  // Without project snapshots, relative imports cannot be resolved at all;
  // don't count "module not found" from an isolated snippet as unbuildable.
  const applicableIssue = (i: (typeof candidateIndex.issues)[number]): boolean => {
    if (project) return true;
    if (i.kind === 'broken_import' || i.kind === 'missing_export') return false;
    if (i.kind === 'signature_mismatch' && i.targetFileId) return false;
    return true;
  };
  const candidateIssues = candidateIndex.issues.filter(applicableIssue);
  if (candidateIssues.every((i) => i.uncertain)) return true;

  // Compare against the base project (target baseContent + known non-target
  // base snapshots, falling back to remote/local for files with no base copy)
  // so pre-existing issues do not count against auto-merged output.
  const baseProject = new Map<string, ProjectViewFile>();
  if (project) {
    for (const f of project.baseFiles ?? []) baseProject.set(f.fileId, f);
    for (const f of [...(project.remoteFiles ?? []), ...(project.localFiles ?? [])]) {
      if (f.fileId !== input.fileId && !baseProject.has(f.fileId)) {
        baseProject.set(f.fileId, f);
      }
    }
  }
  baseProject.set(input.fileId, { ...target, content: input.baseContent });
  const baseIndex = analyzeProjectSemantics(Array.from(baseProject.values()));
  const baseIssueKeys = new Set(baseIndex.issues.filter(applicableIssue).map(issueKey));
  const newIssues = candidateIssues.filter(
    (i) => !i.uncertain && !baseIssueKeys.has(issueKey(i)),
  );
  return newIssues.length === 0;
}

/**
 * Minimal single-splice text edit from `base` to `branch` (common prefix/suffix
 * trimmed at character level). Applying this splice to each Yjs replica models
 * an editor making a local change rather than deleting and retyping the file.
 */
function minimalSplice(
  base: string,
  branch: string,
): { index: number; deleteLength: number; insertText: string } | null {
  if (base === branch) return null;
  let prefix = 0;
  while (prefix < base.length && prefix < branch.length && base[prefix] === branch[prefix]) {
    prefix += 1;
  }
  let baseEnd = base.length;
  let branchEnd = branch.length;
  while (baseEnd > prefix && branchEnd > prefix && base[baseEnd - 1] === branch[branchEnd - 1]) {
    baseEnd -= 1;
    branchEnd -= 1;
  }
  return {
    index: prefix,
    deleteLength: baseEnd - prefix,
    insertText: branch.slice(prefix, branchEnd),
  };
}

function applySplice(doc: Y.Doc, splice: ReturnType<typeof minimalSplice>): void {
  if (!splice) return;
  const text = doc.getText('content');
  doc.transact(() => {
    if (splice.deleteLength > 0) text.delete(splice.index, splice.deleteLength);
    if (splice.insertText.length > 0) text.insert(splice.index, splice.insertText);
  });
}

const BENCHMARK_CORPUS: BenchmarkCase[] = [
  {
    id: 'C1-independent-functions',
    label: 'clean',
    input: {
      projectId: 'bench',
      fileId: 'f1',
      filePath: 'src/calc.ts',
      language: 'typescript',
      baseContent: 'export function a() { return 1; }\nexport function b() { return 2; }',
      localContent: 'export function a() { return 10; }\nexport function b() { return 2; }',
      remoteContent: 'export function a() { return 1; }\nexport function b() { return 20; }',
    },
  },
  {
    id: 'C2-same-function-overlap',
    label: 'conflict',
    input: {
      projectId: 'bench',
      fileId: 'f2',
      filePath: 'src/tax.ts',
      language: 'typescript',
      baseContent: 'export function tax(x: number) {\n  return x * 0.1;\n}',
      localContent: 'export function tax(x: number) {\n  return x * 0.15;\n}',
      remoteContent: 'export function tax(x: number) {\n  return x * 0.2;\n}',
    },
    referenceHumanResolution: 'export function tax(x: number) {\n  return x * 0.15;\n}',
  },
  {
    id: 'C3-rename-vs-caller-same-file',
    label: 'conflict',
    input: {
      projectId: 'bench',
      fileId: 'f3',
      filePath: 'src/format.ts',
      language: 'typescript',
      baseContent: [
        'function fmt(v: number): string { return String(v); }',
        'export function out1() { return fmt(1); }',
        'export function out2() { return fmt(2); }',
      ].join('\n'),
      localContent: [
        'function formatValue(v: number): string { return String(v); }',
        'export function out1() { return formatValue(1); }',
        'export function out2() { return formatValue(2); }',
      ].join('\n'),
      remoteContent: [
        'function fmt(v: number): string { return String(v); }',
        'export function out1() { return fmt(1); }',
        'export function out2() { return fmt(2) + "!"; }',
      ].join('\n'),
    },
    referenceHumanResolution: [
      'function formatValue(v: number): string { return String(v); }',
      'export function out1() { return formatValue(1); }',
      'export function out2() { return formatValue(2) + "!"; }',
    ].join('\n'),
  },
  {
    id: 'C4-cross-file-rename-breakage',
    label: 'conflict',
    input: {
      projectId: 'bench',
      fileId: 'f4',
      filePath: 'src/api.ts',
      language: 'typescript',
      baseContent: 'export function fetchUser(id: string) { return id; }',
      localContent: 'export function getUserById(id: string) { return id; }',
      remoteContent: 'export function fetchUser(id: string) { return id; }',
      projectContext: {
        localFiles: [
          { fileId: 'f4', filePath: 'src/api.ts', language: 'typescript', content: 'export function getUserById(id: string) { return id; }' },
        ],
        remoteFiles: [
          { fileId: 'f4', filePath: 'src/api.ts', language: 'typescript', content: 'export function fetchUser(id: string) { return id; }' },
          { fileId: 'f4b', filePath: 'src/page.ts', language: 'typescript', content: "import { fetchUser } from './api';\nexport const u = fetchUser('1');" },
        ],
      },
    },
    referenceHumanResolution: 'export function fetchUser(id: string) { return id; }',
  },
  {
    id: 'C5-signature-vs-caller-arity',
    label: 'conflict',
    input: {
      projectId: 'bench',
      fileId: 'f5',
      filePath: 'src/sig.ts',
      language: 'typescript',
      baseContent: [
        'export function greet(name: string): string {',
        '  return name;',
        '}',
        '',
        'export function run() {',
        '  return greet("world");',
        '}',
      ].join('\n'),
      localContent: [
        'export function greet(name: string, greeting: string): string {',
        '  return `${greeting} ${name}`;',
        '}',
        '',
        'export function run() {',
        '  return greet("world");',
        '}',
      ].join('\n'),
      remoteContent: [
        'export function greet(name: string): string {',
        '  return name;',
        '}',
        '',
        'export function run() {',
        '  return greet("alice");',
        '}',
      ].join('\n'),
    },
    referenceHumanResolution: [
      'export function greet(name: string, greeting: string): string {',
      '  return `${greeting} ${name}`;',
      '}',
      '',
      'export function run() {',
      '  return greet("alice", "hello");',
      '}',
    ].join('\n'),
  },
  {
    id: 'C6-concurrent-non-conflicting-imports',
    label: 'clean',
    input: {
      projectId: 'bench',
      fileId: 'f6',
      filePath: 'src/imports.ts',
      language: 'typescript',
      baseContent: "import { x } from './x';\nexport const v = x;",
      localContent: "import { x } from './x';\nimport { y } from './y';\nexport const v = x + y;",
      remoteContent: "import { x } from './x';\nimport { z } from './z';\nexport const v = x;\nexport const w = z;",
    },
  },
  {
    id: 'C7-class-signature-conflict',
    label: 'conflict',
    input: {
      projectId: 'bench',
      fileId: 'f7',
      filePath: 'src/store.ts',
      language: 'typescript',
      baseContent: 'export class Store {\n  get(k: string): string { return k; }\n}',
      localContent: 'export class Store {\n  get(k: string, fallback: string): string { return k || fallback; }\n}',
      remoteContent: 'export class Store {\n  get(k: number): number { return k; }\n}',
    },
    referenceHumanResolution: 'export class Store {\n  get(k: string, fallback = ""): string { return k || fallback; }\n}',
  },
  {
    id: 'C8-delete-vs-edit',
    label: 'conflict',
    input: {
      projectId: 'bench',
      fileId: 'f8',
      filePath: 'src/legacy.ts',
      language: 'typescript',
      baseContent: 'export const legacy = true;',
      localContent: 'export const legacy = false;',
      remoteContent: '',
      remoteDeleted: true,
    },
    referenceHumanResolution: 'export const legacy = false;',
  },
  {
    id: 'C9-invalid-intermediate-syntax',
    label: 'conflict',
    input: {
      projectId: 'bench',
      fileId: 'f9',
      filePath: 'src/syntax.ts',
      language: 'typescript',
      baseContent: 'export const n = 1;',
      localContent: 'export const n = (((;',
      remoteContent: 'export const n = 1;',
    },
    referenceHumanResolution: 'export const n = 1;',
  },
  {
    id: 'C10-non-overlapping-insertions',
    label: 'clean',
    input: {
      projectId: 'bench',
      fileId: 'f10',
      filePath: 'src/list.ts',
      language: 'typescript',
      baseContent: 'const a = 1;\nconst b = 2;\nconst c = 3;',
      localContent: 'const a = 1;\nconst a1 = 1.5;\nconst b = 2;\nconst c = 3;',
      remoteContent: 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;',
    },
  },
  {
    id: 'C11-identical-edits',
    label: 'clean',
    input: {
      projectId: 'bench',
      fileId: 'f11',
      filePath: 'src/const.ts',
      language: 'typescript',
      baseContent: 'export const PORT = 3000;',
      localContent: 'export const PORT = 8080;',
      remoteContent: 'export const PORT = 8080;',
    },
  },
  {
    id: 'C12-single-branch-edit',
    label: 'clean',
    input: {
      projectId: 'bench',
      fileId: 'f12',
      filePath: 'src/single.ts',
      language: 'typescript',
      baseContent: 'export const ok = true;',
      localContent: 'export const ok = false;',
      remoteContent: 'export const ok = true;',
    },
  },
];

describe('Phase 4: Reproducible Benchmark Comparison (text 3-way vs Yjs CRDT vs Conflict Engine)', () => {
  it('measures precision, recall, FPR, FNR, and buildability of auto-applied output only', () => {
    const gitResults: CaseResult[] = [];
    const crdtResults: CaseResult[] = [];
    const engineResults: CaseResult[] = [];

    for (const tc of BENCHMARK_CORPUS) {
      const expectedConflict = tc.label === 'conflict';

      // A. Text-only three-way merge via this package's line merger (a
      // stand-in for Git's text merge, NOT an actual `git merge-file` run; it
      // has no semantic awareness and no delete-vs-edit flag handling).
      // It auto-applies only when the text merge reports no overlap.
      const t0Git = performance.now();
      const gitMerge = performThreeWayMerge(
        tc.input.baseContent,
        tc.input.localContent,
        tc.input.remoteContent,
      );
      const gitLatency = performance.now() - t0Git;
      const gitDetected = gitMerge.hasTextConflict;
      const gitOutput = gitMerge.hasTextConflict
        ? null
        : (gitMerge.mergedContent ?? tc.input.localContent);
      gitResults.push({
        expectedConflict,
        detectedConflict: gitDetected,
        latencyMs: gitLatency,
        autoApplied: !gitMerge.hasTextConflict,
        buildableAfter:
          gitOutput === null ? null : isCodeBuildable(tc.input, gitOutput),
      });

      // B. Text-only CRDT (Yjs Y.Doc converging without conflict detection).
      // Each replica applies a minimal splice from the base text (modelling an
      // editor's local change) instead of deleting and retyping the whole file.
      const t0Crdt = performance.now();
      const docA = new Y.Doc();
      docA.getText('content').insert(0, tc.input.baseContent);
      const baseUpdate = Y.encodeStateAsUpdate(docA);

      const docB = new Y.Doc();
      Y.applyUpdate(docB, baseUpdate);

      applySplice(docA, minimalSplice(tc.input.baseContent, tc.input.localContent));
      applySplice(docB, minimalSplice(tc.input.baseContent, tc.input.remoteContent));
      Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB));
      const crdtMerged = docA.getText('content').toString();
      const crdtLatency = performance.now() - t0Crdt;

      // CRDTs converge without raising a conflict flag; visible when they
      // produce an output, but auto-applied in the sense that no review gate
      // exists. A deleted branch is represented as empty text here.
      crdtResults.push({
        expectedConflict,
        detectedConflict: false,
        latencyMs: crdtLatency,
        autoApplied: true,
        buildableAfter: isCodeBuildable(tc.input, crdtMerged),
      });

      // C. OfflineMesh Conflict-Analysis Engine. Output is auto-applied only
      // when the engine says no conflict AND canAutoMerge (confirmed conflicts
      // and possible semantic risks both require review). Buildability is
      // measured only for that auto-applied output; human resolutions are
      // never substituted to inflate this score.
      const t0Eng = performance.now();
      const report = analyzeThreeWayMerge(tc.input);
      const engLatency = performance.now() - t0Eng;
      const engAutoApplied = !report.hasConflict && report.canAutoMerge;
      const engOutput = engAutoApplied
        ? report.suggestedDeletion
          ? null
          : (report.suggestedMergedContent ?? report.localContent)
        : undefined;

      engineResults.push({
        expectedConflict,
        detectedConflict: report.hasConflict,
        latencyMs: engLatency,
        autoApplied: engAutoApplied,
        buildableAfter: engOutput === undefined ? null : isCodeBuildable(tc.input, engOutput),
      });
    }

    const metricsA = computeMetrics('A. Text-only 3-way merge (local stand-in)', gitResults);
    const metricsB = computeMetrics('B. Text-only CRDT (Yjs)', crdtResults);
    const metricsC = computeMetrics('C. OfflineMesh Conflict Engine', engineResults);

    // Log benchmark table for reproducible reporting (latency is noisy and
    // micro-benchmark-only; treat these numbers as non-authoritative).
    console.table([metricsA, metricsB, metricsC]);

    // Corpus expectations: C flags every labelled conflict and no clean case.
    expect(metricsC.recall).toBe(1);
    expect(metricsC.precision).toBe(1);
    expect(metricsC.fpr).toBe(0);
    expect(metricsC.fnr).toBe(0);
    // C only auto-applies clean cases, and all of those are buildable.
    expect(metricsC.autoAppliedCases).toBe(5);
    expect(metricsC.autoMergeBuildSuccessRate).toBe(1);
    expect(metricsC.unsafeAutoMergeCount).toBe(0);
    // B never flags conflicts and auto-applies everything, including broken
    // merges (e.g. the syntax-error case and delete-vs-edit).
    expect(metricsB.recall).toBe(0);
    expect(metricsB.precision).toBeNull();
    expect(metricsB.unsafeAutoMergeCount).toBeGreaterThan(0);
    expect(metricsB.autoMergeBuildSuccessRate).toBeLessThan(1);
    // A misses semantic-only conflicts that text merge cannot see (and has no
    // delete-vs-edit flag handling), so its recall is below C's, and some of
    // its auto-applied outputs fail the buildability check.
    expect(metricsA.recall).not.toBeNull();
    expect(metricsC.recall!).toBeGreaterThan(metricsA.recall!);
    expect(metricsA.autoAppliedCases).toBe(8);
    expect(metricsA.unsafeAutoMergeCount).toBeGreaterThan(0);
    expect(metricsA.autoMergeBuildSuccessRate!).toBeLessThan(1);
  });
});
