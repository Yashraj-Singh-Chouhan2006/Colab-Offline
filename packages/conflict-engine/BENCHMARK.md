# OfflineMesh Conflict Engine — Reproducible Benchmark Report

## Scope

This report compares three ways of reconciling offline source-code edits against a common base:

- **A. Text-only three-way text merge (local stand-in)** — this package's `performThreeWayMerge` line-level diff/merge with overlap detection only (no semantic analysis or delete flags). It is a local stand-in for Git-style text merging, **not** an actual `git merge-file` invocation.
- **B. Text-only CRDT (Yjs)** — two `Y.Doc` replicas diverge offline by applying minimal text splices from the base, then converge through `Y.applyUpdate`; convergence alone never raises a conflict flag.
- **C. OfflineMesh semantic conflict analysis** — `analyzeThreeWayMerge` (line-level three-way merge + TypeScript Compiler API AST/symbol analysis + cross-file dependency checks).

Yjs convergence and semantic conflict detection are intentionally different layers. The engine in C analyses preserved `base` / `local` / `remote` snapshots and never replaces or mutates Yjs.

## Reproduce

```bash
pnpm install
pnpm --filter @offlinemesh/semantic-analysis build
pnpm vitest run tests/conflict/benchmark-comparison.test.ts
```

The test logs the metrics table with `console.table` and asserts that C detects every labelled conflict with no false positives on the clean cases (`recall = precision = 1`, `FPR = FNR = 0`), that C auto-applies only the five clean cases and all of those are buildable, that B flags nothing and auto-applies unsafe merges, and that A's recall is below C's.

Reference environment for the numbers below: Windows, Node.js `v26.13.1`, pnpm `10.0.0`, Vitest `2.1.9`, TypeScript `5.9.3`. Latency is wall-clock from `performance.now()` averaged across the 12 cases and varies by machine/run; it is printed by each run and deliberately not reported as an authoritative number here. Precision/recall counts and the buildability counts are deterministic for this corpus.

## Corpus (12 fixed JS/TS cases)

| Case | Expected | Scenario |
| --- | --- | --- |
| C1 independent functions | clean | Local edits `a`, remote edits `b` |
| C2 same-function overlap | conflict | Both edit `tax` return line differently |
| C3 rename vs caller (same file) | conflict | Local renames `fmt` and updates callers; remote edits a caller |
| C4 cross-file rename breakage | conflict | Local renames exported `fetchUser`; remote caller imports old name |
| C5 signature vs caller arity | conflict | Local changes `greet` arity; remote edits call site with old arity |
| C6 concurrent non-conflicting imports | clean | Local adds `./y`, remote adds `./z` |
| C7 class signature conflict | conflict | Both change `Store.get` differently |
| C8 delete vs edit | conflict | Remote deletes file; local edits it |
| C9 invalid intermediate syntax | conflict | Local produces a syntax error |
| C10 non-overlapping insertions | clean | Different insertion points |
| C11 identical edits | clean | Both set the same constant |
| C12 single-branch edit | clean | Only local changes |

Ground truth labels: 7 conflict cases, 5 clean cases. Conflict labels mean "a human should review before applying"; the engine may surface some as confirmed conflicts and others as possible semantic risks.

## Metrics

Definitions: TP = expected conflict and flagged; FP = clean but flagged; TN = clean and not flagged; FN = expected conflict but not flagged. Precision = TP/(TP+FP) and is reported as `—` when an engine has no positive predictions; Recall = TP/(TP+FN); FPR = FP/(FP+TN); FNR = FN/(FN+TP).

Buildability is measured **only for output an engine would auto-apply without human review**:

- A auto-applies when the text merge reports no overlap (`!hasTextConflict`).
- B auto-applies everything, because CRDT convergence has no built-in review gate.
- C auto-applies only when `!hasConflict && canAutoMerge` (confirmed conflicts and possible semantic risks both require review).

For those auto-applied outputs, "Buildable auto-merges" is the fraction passing the benchmark's lightweight syntax + cross-file static check (`parseSourceFile` + `analyzeProjectSemantics`) with no newly introduced issues compared to the base project. "Unsafe auto-merges" counts auto-applied outputs that fail that check. Human resolutions (`referenceHumanResolution`) are documentation only and are never fed into any engine's output or buildability score.

| Engine | TP | FP | TN | FN | Precision | Recall | FPR | FNR | Auto-applied | Buildable auto-merges | Unsafe auto-merges |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A. Text-only 3-way merge (local stand-in) | 4 | 0 | 5 | 3 | 1.000 | 0.571 | 0.000 | 0.429 | 8 | 62.5% | 3 |
| B. Text-only CRDT (Yjs) | 0 | 0 | 5 | 7 | — | 0.000 | 0.000 | 1.000 | 12 | 58.3% | 5 |
| C. OfflineMesh Conflict Engine | 7 | 0 | 5 | 0 | 1.000 | 1.000 | 0.000 | 0.000 | 5 | 100.0% | 0 |

### Interpretation

- **A (text-only)** misses conflicts that do not appear as overlapping line edits (cross-file rename breakage, signature-vs-caller arity mismatch, syntax-invalid intermediate code) because it only reasons about line ranges. Its 8 auto-applied outputs include 3 conflicts; its buildability rate is 62.5% (3/8 unsafe).
- **B (Yjs text convergence)** never labels a conflict, so recall is 0.000 and FNR is 100% on this corpus. It auto-applies every case; 5 of 12 converged outputs fail the buildability check (58.3% buildable).
- **C (OfflineMesh)** adds AST/symbol and cross-file checks on top of preserved base/local/remote snapshots, detects all 7 conflict cases, keeps all 5 clean cases clean, and auto-applies only those 5 clean cases, all buildable (100%).

## Important caveats

- This is a small, hand-authored validation corpus, not a random sample of real repositories; the reported 100% recall/precision is **not** a claim of general semantic correctness.
- Engine A is this package's line merger acting as a text-merge stand-in, not the Git CLI. Engine B applies a minimal prefix/suffix splice per branch to two Yjs replicas rather than deleting and retyping the whole document.
- The buildability check is a lightweight TypeScript parser + static symbol check, not a full `tsc` project build with `node_modules` types. Relative imports are only resolved when `projectContext` snapshots are supplied; isolated snippets are not penalized for unresolved relative imports. It can miss whole-program type errors and some same-file semantic breakage.
- Auto-merge buildability is not post-resolution buildability: conflict cases are excluded from that score because no engine auto-applies them. This avoids crediting engines for human-authored resolutions.
- Semantic analysis supports JavaScript/TypeScript only. Non-JS/TS languages fall back to line-level merge with `uncertain: true`.
- Non-overlapping same-symbol edits, differing concurrent imports, type-only signature changes, and heuristic rename findings are reported as **possible semantic risks** (`confirmed: false`, `uncertain: true`, `canAutoMerge: false`), not confirmed conflicts. They are not counted as `hasConflict: true` in this benchmark's recall/precision, though `canAutoMerge: false` keeps them out of auto-applied buildability scoring.
- Yjs CRDT convergence is not modified or replaced by this module; see `packages/conflict-engine/README.md` for required preserved revision inputs and limitations.
