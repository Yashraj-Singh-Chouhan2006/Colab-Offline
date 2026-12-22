# `@offlinemesh/conflict-engine`

Deterministic, code-aware three-way merge, conflict detection, and non-destructive recovery engine for OfflineMesh.

## Architecture

1. **Three-Way Line Diff & Merge (`src/three-way-merge/`)**
   - `computeLineDiffHunks(base, candidate)`: Deterministic LCS/Myers line-level diff with common prefix/suffix trimming and hunk grouping (`insert`, `delete`, `replace`).
   - `performThreeWayMerge(base, local, remote)`: Merges non-overlapping hunks, identical concurrent edits, and non-conflicting concurrent import insertions; flags overlapping ranges without silently discarding changes.

2. **Code-Aware Conflict Detection (`src/conflict-detection/`)**
   - `analyzeThreeWayMerge(input: ThreeWayMergeInput): ConflictReport`:
     - Runs three-way text diff/merge.
     - Runs `@offlinemesh/semantic-analysis` (TypeScript Compiler API) on `base`, `local`, `remote`, and the candidate merged output.
     - Detects overlapping text edits, concurrent function/class signature edits, non-overlapping same-symbol edits, rename-vs-caller conflicts, signature-vs-caller arity mismatches, symbol delete-vs-modify, import/export inconsistencies, `delete_vs_edit` conflicts, agreed/one-sided deletions, syntax errors, and cross-file symbol/import breakages.
     - Distinguishes `confirmed_conflict` (deterministic parser/AST/arity/text conflicts) from `possible_semantic_risk` (heuristic advisory findings where `confirmed: false`, `uncertain: true`). Possible risks expose a draft `suggestedMergedContent` but set `canAutoMerge: false`.
     - Reports `affectedSymbols`, `riskClassification`, `suggestedDeletion`, and all original `baseContent` / `localContent` / `remoteContent` revisions verbatim.
     - Produces a deterministic `conflictId` (FNV-1a hash of inputs) and never mutates any `Y.Doc`.

3. **Non-Destructive Recovery & Journal (`src/recovery/`, `src/conflict-journal/`)**
   - Supports `keep_local`, `keep_remote`, `manual_merge`, and `keep_both` (producing a recoverable copy path such as `src/file.remote-copy.ts`).
   - `ConflictJournal` stores immutable snapshots (`snap:<id>:base`, `local`, `remote`, `merged`, `resolved`) and never deletes original candidate revisions on resolution.

## Integration Contract (Phase 5)

### Developer 2 (CRDT & Offline Engine)

> **Critical Technical Limitation**: Yjs merges concurrent `Y.Text` operations before conflict analysis runs. A final merged `Y.Text` alone **cannot** reconstruct two original offline branches.

To invoke `analyzeThreeWayMerge`, Developer 2's CRDT/checkpoint layer must supply preserved revision snapshots:
- `baseContent`: Text from the common ancestor checkpoint (`baseCheckpointId` / `baseStateVector`).
- `localContent`: Local offline snapshot before remote merge.
- `remoteContent`: Remote snapshot (or reconstructed pre-merge remote state).
- `revisionMetadata`:
  - `snapshotSource`: `'preserved_revisions' | 'checkpoint_pair' | 'merged_only'`
  - `baseCheckpointId`, `baseStateVector`, `localStateVector`, `remoteStateVector`, `localActorId`, `remoteActorId`

If `revisionMetadata.snapshotSource === 'merged_only'`, `analyzeThreeWayMerge` refuses to fabricate branch history and returns `uncertain: true`, `canAutoMerge: false`.

### Developer 1 (Frontend `ConflictPanel`)

- Use `toConflictRecord(report)` or `journal.recordFromReport(report)` to obtain a canonical `@offlinemesh/contracts` `ConflictRecord`.
- `ConflictReport.riskClassification` is `'clean' | 'possible_semantic_risk' | 'confirmed_conflict'`; `semanticFindings[*].confirmed` distinguishes confirmed conflicts from possible semantic risks. A possible risk has `hasConflict: false`, `resolutionStatus: 'under_review'`, `canAutoMerge: false`, and (when text merge succeeded) a draft `suggestedMergedContent`.
- `suggestedDeletion: true` means one branch deleted the file and the other left it unchanged; do not resurrect the file from `baseContent`.
- Note: `@offlinemesh/contracts` currently defines `ConflictRecord` (not `ThreeWayMergeInput` or `ConflictReport`), so `ThreeWayMergeInput` and `ConflictReport` are exported directly from `@offlinemesh/conflict-engine` and adapted to `ConflictRecord` via `toConflictRecord()`.

## Benchmark Results (`tests/conflict/benchmark-comparison.test.ts`)

Measured on the 12-case JS/TS validation corpus (`pnpm vitest run tests/conflict/benchmark-comparison.test.ts`):

| Engine | TP | FP | TN | FN | Precision | Recall | FPR | FNR | Avg Latency (ms) | Build Success Rate |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A. Git-style 3-way merge | 4 | 0 | 5 | 3 | 1.000 | 0.571 | 0.000 | 0.429 | 0.29 | 83.3% |
| B. Text-only CRDT (Yjs) | 0 | 0 | 5 | 7 | 1.000 | 0.000 | 0.000 | 1.000 | 1.55 | 91.7% |
| C. OfflineMesh Conflict Engine | 7 | 0 | 5 | 0 | 1.000 | 1.000 | 0.000 | 0.000 | 1.99 | 100.0% |

See [`BENCHMARK.md`](./BENCHMARK.md) for methodology, corpus details, reproduction command, and caveats.

## Limitations

- Semantic analysis currently supports **JavaScript and TypeScript** only; other languages fall back to line-level three-way merge with `uncertain: true` and an explicit limitation entry.
- Dynamic constructs (`eval()`, dynamic `import()`, non-literal `require()`) are flagged as `uncertain_construct` because static guarantees do not hold.
- Rename detection is heuristic (matching removed/added declarations of the same kind and arity/position). Non-overlapping same-symbol edits are reported as possible semantic risks (`uncertain: true`), not proven breakages.
- Class analysis tracks top-level declarations and class members by name/kind; nested functions, local closures, dynamic property access, decorators, re-exports through external packages, and control-flow/data-flow conflicts are not modelled.
- Cross-file impact analysis uses the local snapshot for non-target files when present (otherwise the remote snapshot) and does not three-way merge other files; when no text merge candidate exists, cross-file impacts derived from the local fallback are marked `uncertain: true`.
- Does not claim complete whole-program type-checking soundness without a full project `tsconfig` and external `node_modules` types. Findings are static heuristics, not runtime correctness guarantees.
- Tree-sitter is intentionally not bundled; JS/TS parsing uses the TypeScript Compiler API directly (see `packages/semantic-analysis/README.md`).
