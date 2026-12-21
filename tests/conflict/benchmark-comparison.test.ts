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
  /** Optional Yjs edit operations from base to simulate offline CRDT divergence */
  yjsLocalEdit?: (text: Y.Text) => void;
  yjsRemoteEdit?: (text: Y.Text) => void;
  /** Simulated human recovery content for conflict cases (used to measure post-resolution buildability) */
  expectedHumanResolution?: string;
}

interface EngineMetrics {
  name: string;
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  precision: number;
  recall: number;
  fpr: number;
  fnr: number;
  avgLatencyMs: number;
  buildSuccessRate: number;
}

function computeMetrics(
  name: string,
  results: Array<{
    expectedConflict: boolean;
    detectedConflict: boolean;
    latencyMs: number;
    buildableAfter: boolean;
  }>,
): EngineMetrics {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let totalLatency = 0;
  let buildSuccess = 0;

  for (const r of results) {
    if (r.expectedConflict && r.detectedConflict) tp += 1;
    else if (!r.expectedConflict && r.detectedConflict) fp += 1;
    else if (!r.expectedConflict && !r.detectedConflict) tn += 1;
    else if (r.expectedConflict && !r.detectedConflict) fn += 1;

    totalLatency += r.latencyMs;
    if (r.buildableAfter) buildSuccess += 1;
  }

  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const fpr = fp + tn === 0 ? 0 : fp / (fp + tn);
  const fnr = fn + tp === 0 ? 0 : fn / (fn + tp);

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
    buildSuccessRate: buildSuccess / results.length,
  };
}

function isCodeBuildable(
  fileId: string,
  filePath: string,
  content: string,
  projectContext?: ThreeWayMergeInput['projectContext'],
): boolean {
  const parsed = parseSourceFile({
    fileId,
    filePath,
    language: 'typescript',
    content,
  });
  if (parsed.diagnostics.length > 0) return false;

  if (projectContext?.remoteFiles) {
    const mergedFiles = projectContext.remoteFiles.map((f) =>
      f.fileId === fileId ? { ...f, content } : f,
    );
    const index = analyzeProjectSemantics(mergedFiles);
    if (index.issues.some((i) => !i.uncertain)) return false;
  }
  return true;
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
    expectedHumanResolution: 'export function tax(x: number) {\n  return x * 0.15;\n}',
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
    expectedHumanResolution: [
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
    expectedHumanResolution: 'export function fetchUser(id: string) { return id; }',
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
    expectedHumanResolution: [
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
    expectedHumanResolution: 'export class Store {\n  get(k: string, fallback = ""): string { return k || fallback; }\n}',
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
    expectedHumanResolution: 'export const legacy = false;',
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
    expectedHumanResolution: 'export const n = 1;',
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

describe('Phase 4: Reproducible Benchmark Comparison (Git-3Way vs Text-CRDT vs ConflictEngine)', () => {
  it('measures precision, recall, FPR, FNR, latency, and post-resolution buildability', () => {
    const gitResults: Array<{
      expectedConflict: boolean;
      detectedConflict: boolean;
      latencyMs: number;
      buildableAfter: boolean;
    }> = [];

    const crdtResults: Array<{
      expectedConflict: boolean;
      detectedConflict: boolean;
      latencyMs: number;
      buildableAfter: boolean;
    }> = [];

    const engineResults: Array<{
      expectedConflict: boolean;
      detectedConflict: boolean;
      latencyMs: number;
      buildableAfter: boolean;
    }> = [];

    for (const tc of BENCHMARK_CORPUS) {
      const expectedConflict = tc.label === 'conflict';

      // A. Git-style text-only three-way merge (no semantic awareness, no delete-vs-edit flag handling)
      const t0Git = performance.now();
      const gitMerge = performThreeWayMerge(
        tc.input.baseContent,
        tc.input.localContent,
        tc.input.remoteContent,
      );
      const gitLatency = performance.now() - t0Git;
      const gitDetected = gitMerge.hasTextConflict;
      const gitOutput = gitDetected
        ? (tc.expectedHumanResolution ?? tc.input.localContent)
        : (gitMerge.mergedContent ?? tc.input.localContent);
      gitResults.push({
        expectedConflict,
        detectedConflict: gitDetected,
        latencyMs: gitLatency,
        buildableAfter: isCodeBuildable(
          tc.input.fileId,
          tc.input.filePath,
          gitOutput,
          tc.input.projectContext,
        ),
      });

      // B. Text-only CRDT (Yjs Y.Doc converging without conflict detection)
      const t0Crdt = performance.now();
      const docA = new Y.Doc();
      docA.getText('content').insert(0, tc.input.baseContent);
      const baseUpdate = Y.encodeStateAsUpdate(docA);

      const docB = new Y.Doc();
      Y.applyUpdate(docB, baseUpdate);

      // Simulate naive text replacement on divergence
      docA.transact(() => {
        const t = docA.getText('content');
        t.delete(0, t.length);
        t.insert(0, tc.input.localContent);
      });
      docB.transact(() => {
        const t = docB.getText('content');
        t.delete(0, t.length);
        t.insert(0, tc.input.remoteContent);
      });
      Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB));
      const crdtMerged = docA.getText('content').toString();
      const crdtLatency = performance.now() - t0Crdt;

      // CRDT never raises a conflict flag on its own
      crdtResults.push({
        expectedConflict,
        detectedConflict: false,
        latencyMs: crdtLatency,
        buildableAfter: isCodeBuildable(
          tc.input.fileId,
          tc.input.filePath,
          crdtMerged,
          tc.input.projectContext,
        ),
      });

      // C. OfflineMesh Conflict-Analysis Engine
      const t0Eng = performance.now();
      const report = analyzeThreeWayMerge(tc.input);
      const engLatency = performance.now() - t0Eng;
      const engOutput = report.hasConflict
        ? (tc.expectedHumanResolution ?? report.localContent)
        : (report.suggestedMergedContent ?? report.localContent);

      engineResults.push({
        expectedConflict,
        detectedConflict: report.hasConflict,
        latencyMs: engLatency,
        buildableAfter: isCodeBuildable(
          tc.input.fileId,
          tc.input.filePath,
          engOutput,
          tc.input.projectContext,
        ),
      });
    }

    const metricsA = computeMetrics('A. Git-style 3-way merge', gitResults);
    const metricsB = computeMetrics('B. Text-only CRDT (Yjs)', crdtResults);
    const metricsC = computeMetrics('C. OfflineMesh Conflict Engine', engineResults);

    // Log benchmark table for reproducible reporting
    console.table([metricsA, metricsB, metricsC]);

    // C must achieve higher recall than both A and B, and 0 false negatives / 0 false positives on this corpus
    expect(metricsC.recall).toBe(1);
    expect(metricsC.precision).toBe(1);
    expect(metricsC.fpr).toBe(0);
    expect(metricsC.fnr).toBe(0);
    expect(metricsC.buildSuccessRate).toBe(1);
    expect(metricsC.recall).toBeGreaterThan(metricsA.recall);
    expect(metricsC.recall).toBeGreaterThan(metricsB.recall);
    expect(metricsC.buildSuccessRate).toBeGreaterThan(metricsB.buildSuccessRate);
  });
});
