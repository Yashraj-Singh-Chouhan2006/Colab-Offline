# OfflineMesh Conflict Engine — Reproducible Benchmark Report

## Scope

This report compares three ways of reconciling offline source-code edits against a common base:

- **A. Git-style three-way text merge** — line-level diff/merge with overlap detection only (`performThreeWayMerge` without semantic analysis or delete flags).
- **B. Text-only CRDT (Yjs)** — two `Y.Doc` replicas diverge offline, then converge through `Y.applyUpdate`; convergence alone never raises a conflict flag.
- **C. OfflineMesh semantic conflict analysis** — `analyzeThreeWayMerge` (line-level three-way merge + TypeScript Compiler API AST/symbol analysis + cross-file dependency checks).

Yjs convergence and semantic conflict detection are intentionally different layers. The engine in C analyses preserved `base` / `local` / `remote` snapshots and never replaces Yjs.

## Reproduce

```bash
pnpm install
pnpm --filter @offlinemesh/semantic-analysis build
pnpm vitest run tests/conflict/benchmark-comparison.test.ts
```

The test logs the metrics table with `console.table` and asserts that C has higher recall than A and B, a higher post-resolution build-success rate than B, and zero false positives/false negatives on this corpus.

Reference environment for the numbers below: Windows, Node.js `v26.13.1`, pnpm `10.0.0`, Vitest `2.1.9`, TypeScript `5.9.3`. Latency is wall-clock from `performance.now()` averaged across the 12 cases and varies by machine/run; precision/recall counts are deterministic. Exact latency values are printed by each run.

## Corpus (12 fixed JS/TS cases)

| Case | Expected | Scenario |
| --- | --- | --- |
| C1 independent functions | clean | Local edits `a`, remote edits `b` |
| C2 same-function overlap | conflict | Both edit `tax` return line differently |
| C3 rename vs caller (same file) | conflict | Local renames `fmt`; remote edits a caller |
| C4 cross-file rename breakage | conflict | Local renames exported `fetchUser`; remote caller imports old name |
| C5 signature vs caller arity | conflict | Local changes `greet` arity; remote edits call site with old arity |
| C6 concurrent non-conflicting imports | clean | Local adds `./y`, remote adds `./z` |
| C7 class signature conflict | conflict | Both change `Store.get` differently |
| C8 delete vs edit | conflict | Remote deletes file; local edits it |
| C9 invalid intermediate syntax | conflict | Local produces a syntax error |
| C10 non-overlapping insertions | clean | Different insertion points |
| C11 identical edits | clean | Both set the same constant |
| C12 single-branch edit | clean | Only local changes |

Ground truth labels: 7 conflict cases, 5 clean cases.

## Metrics

Definitions: TP = expected conflict and flagged; FP = clean but flagged; TN = clean and not flagged; FN = expected conflict but not flagged. Precision = TP/(TP+FP); Recall = TP/(TP+FN); FPR = FP/(FP+TN); FNR = FN/(FN+TP). Latency is average analysis time per case. Build success rate is the fraction of cases whose post-reconciliation output passes the benchmark's syntax + cross-file semantic check (`parseSourceFile` + `analyzeProjectSemantics`).

| Engine | TP | FP | TN | FN | Precision | Recall | FPR | FNR | Avg Latency (ms) | Build Success Rate |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A. Git-style 3-way merge | 4 | 0 | 5 | 3 | 1.000 | 0.571 | 0.000 | 0.429 | 0.29 | 83.3% |
| B. Text-only CRDT (Yjs) | 0 | 0 | 5 | 7 | 1.000 | 0.000 | 0.000 | 1.000 | 1.55 | 91.7% |
| C. OfflineMesh Conflict Engine | 7 | 0 | 5 | 0 | 1.000 | 1.000 | 0.000 | 0.000 | 1.99 | 100.0% |

### Interpretation

- **A (text-only)** misses semantic conflicts where edits do not overlap textually (rename vs caller, cross-file breakage, compatible-line delete vs edit, class/signature semantic issues) because it only reasons about line ranges.
- **B (Yjs text convergence)** never labels a conflict, so it has 100% FNR on this corpus; convergence can still produce code that is syntactically valid but semantically broken (for example, a renamed export with an old caller).
- **C (OfflineMesh)** adds AST/symbol and cross-file checks on top of preserved base/local/remote snapshots, detects all 7 conflict cases and keeps all 5 clean cases clean.

## Important caveats

- This is a small, hand-authored validation corpus, not a random sample of real repositories; the reported 100% recall/precision is **not** a claim of general semantic correctness.
- For post-resolution buildability, conflict cases feed a predetermined `expectedHumanResolution` into the checker for engines that flagged a conflict; clean cases use the engine's merged output. This isolates detection + merge safety from automated resolution quality.
- Buildability is a lightweight TypeScript parser + static dependency/symbol check, not a full `tsc` project build with `node_modules` types.
- Semantic analysis supports JavaScript/TypeScript only. Non-JS/TS languages fall back to line-level merge with `uncertain: true`.
- Non-overlapping same-symbol edits, differing concurrent imports, and compatible-arity signature changes with concurrently edited callers are reported as **possible semantic risks** (`confirmed: false`, `uncertain: true`), not confirmed conflicts. They reduce confidence and set `canAutoMerge: false`, but are intentionally not counted as `hasConflict: true` in this benchmark.
- Yjs CRDT convergence is not modified or replaced by this module; see `packages/conflict-engine/README.md` for required preserved revision inputs and limitations.
