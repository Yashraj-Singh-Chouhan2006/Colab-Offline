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
     - Detects overlapping text edits, concurrent function/class signature edits, rename-vs-caller conflicts, signature-vs-caller arity mismatches, import/export inconsistencies, `delete_vs_edit` conflicts, syntax errors, and cross-file symbol/import breakages.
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
- Note: `@offlinemesh/contracts` currently defines `ConflictRecord` (not `ThreeWayMergeInput` or `ConflictReport`), so `ThreeWayMergeInput` and `ConflictReport` are exported directly from `@offlinemesh/conflict-engine` and adapted to `ConflictRecord` via `toConflictRecord()`.

## Benchmark Results (`tests/conflict/benchmark-comparison.test.ts`)

Measured on the 12-case JS/TS validation corpus (`pnpm test`):

| Engine | TP | FP | TN | FN | Precision | Recall | FPR | FNR | Avg Latency (ms) | Build Success Rate |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A. Git-style 3-way merge | 4 | 0 | 5 | 3 | 1.000 | 0.571 | 0.000 | 0.429 | 0.12 | 83.3% |
| B. Text-only CRDT (Yjs) | 0 | 0 | 5 | 7 | 1.000 | 0.000 | 0.000 | 1.000 | 1.36 | 91.7% |
| C. OfflineMesh Conflict Engine | 7 | 0 | 5 | 0 | 1.000 | 1.000 | 0.000 | 0.000 | 1.40 | 100.0% |

## Limitations

- Semantic analysis currently supports **JavaScript and TypeScript** only; other languages fall back to line-level three-way merge with `uncertain: true`.
- Dynamic constructs (`eval()`, dynamic `import()`, non-literal `require()`) are flagged as `uncertain_construct` because static guarantees do not hold.
- Rename detection is heuristic (matching removed/added declarations of the same kind and arity/position).
- Does not claim complete whole-program type-checking soundness without a full project `tsconfig` and external `node_modules` types.
