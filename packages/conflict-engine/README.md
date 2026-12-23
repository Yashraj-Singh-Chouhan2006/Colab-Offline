# `@offlinemesh/conflict-engine`

Deterministic, code-aware three-way merge, conflict detection, and non-destructive recovery engine for OfflineMesh.

## Architecture

1. **Three-Way Line Diff & Merge (`src/three-way-merge/`)**
   - `computeLineDiffHunks(base, candidate)`: Deterministic LCS/Myers line-level diff with common prefix/suffix trimming and hunk grouping (`insert`, `delete`, `replace`). Line-ending-only changes are surfaced as a `replace` hunk instead of being normalized away.
   - `performThreeWayMerge(base, local, remote)`: Merges non-overlapping hunks, identical concurrent edits, and composable concurrent module import/re-export insertions (including multi-line import brace blocks). An insertion strictly inside a replaced/deleted base range is ambiguous; an insertion at a hunk boundary is applied deterministically without conflict. Output preserves the preferred line ending (CRLF/LF). Raw-text fast paths avoid treating line-ending-only edits as identical.

2. **Code-Aware Conflict Detection (`src/conflict-detection/`)**
   - `analyzeThreeWayMerge(input: ThreeWayMergeInput): ConflictReport`:
     - Runs three-way text diff/merge.
     - Runs `@offlinemesh/semantic-analysis` (TypeScript Compiler API) on `base`, `local`, `remote`, and the candidate merged output.
     - Detects overlapping text edits, concurrent function/class signature edits, non-overlapping same-symbol edits, rename-vs-caller risks, signature-vs-caller arity mismatches (including same-branch consistency checks), symbol delete-vs-modify, duplicate declarations produced by both branches adding the same declaration at different positions, import/export inconsistencies, `delete_vs_edit` conflicts, agreed/one-sided deletions, syntax errors, and cross-file symbol/import breakages (including re-export chains, namespace imports, and default exports).
     - Distinguishes `confirmed_conflict` (deterministic parser/AST/arity/text/duplicate-declaration conflicts) from `possible_semantic_risk` (heuristic advisory findings where `confirmed: false`, `uncertain: true`). Possible risks expose a draft `suggestedMergedContent` when text merge succeeded but set `canAutoMerge: false`. Rename detection is heuristic, so rename-vs-caller and rename-collision findings are advisory possible risks even when the other branch edited the declaration body or callers.
     - Reports `affectedSymbols`, `riskClassification`, `suggestedDeletion`, and all original `baseContent` / `localContent` / `remoteContent` revisions verbatim.
     - Produces a deterministic `conflictId`: a 128-bit FNV-style fingerprint of all inputs and project-context snapshots, formatted as an RFC 4122 UUID (version/variant nibbles set) so identical inputs yield the same ID and the value fits the persistence schema's `UUID` column. It never mutates any `Y.Doc`.
     - `localDeleted` / `remoteDeleted`: explicit deletion flags. Text content alone cannot distinguish "deleted" from "edited to empty", so callers that delete a manifest entry must set the matching flag for `delete_vs_edit`, agreed deletion, dependent-import breakage, and `suggestedDeletion` to be classified correctly.
     - `projectContext`: cross-file analysis three-way merges other files when base/local/remote snapshots exist (falling back to local content if that other file's text merge conflicts). When `baseFiles` are supplied, pre-existing issues are suppressed by comparing against the base project; without `baseFiles`, only target-file issues are safely comparable to the target's base revision, so dependent-file issues are conservatively treated as new. If no text-merge candidate exists, cross-file impacts derived from the local fallback are marked `uncertain: true`.

3. **Non-Destructive Recovery & Journal (`src/recovery/`, `src/conflict-journal/`)**
   - Supports `keep_local`, `keep_remote`, `manual_merge`, and `keep_both` (producing a recoverable copy path such as `src/file.remote-copy.ts`). `keep_both` avoids colliding with existing paths or earlier recoverable copies by choosing `remote-copy-2`, `remote-copy-3`, ...; `manual_merge` requires `manualMergedContent` in `applyResolutionStrategy`, and invalid/unknown strategies throw at runtime.
   - `ConflictJournal` stores immutable snapshots (`snap:<id>:base`, `local`, `remote`, `merged`, `resolved`, and `recoverable-copy` for `keep_both`) and never deletes original candidate revisions on resolution.
   - `ConflictJournal.resolveConflict(id, strategy, actorId)` delegates to `recoverConflict`, so resolution actually stores a resolved snapshot and returns the resolved `ConflictRecord`. Because `ConflictPanel` submits `manual_merge` without editor content, `recoverConflict` uses the report's `suggestedMergedContent` draft when available, otherwise the preserved local snapshot, and records that fallback in `evidence`. Unknown conflict IDs throw.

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

If `revisionMetadata.snapshotSource === 'merged_only'`, `analyzeThreeWayMerge` refuses to fabricate branch history and returns `hasConflict: false`, `riskClassification: 'possible_semantic_risk'`, `conflictKind: 'none'`, `resolutionStatus: 'under_review'`, `uncertain: true`, `canAutoMerge: false`, and an explicit `uncertain_construct` finding.

### Developer 1 (Frontend `ConflictPanel`)

- Use `toConflictRecord(report)` or `journal.recordFromReport(report)` to obtain a `ConflictRecordView`: a valid `@offlinemesh/contracts` `ConflictRecord` plus additive runtime fields `riskClassification`, `hasConflict`, `uncertain`, and `suggestedDeletion`. Existing `ConflictPanel` code that reads the frozen contract fields continues to work.
- `ConflictReport.riskClassification` is `'clean' | 'possible_semantic_risk' | 'confirmed_conflict'`; `semanticFindings[*].confirmed` distinguishes confirmed conflicts from possible semantic risks. A possible risk has `hasConflict: false`, `resolutionStatus: 'under_review'`, `canAutoMerge: false`, and (when text merge succeeded) a draft `suggestedMergedContent`.
- The frozen `ConflictClass` has no `'none'` member. Reports with `conflictKind: 'none'` therefore map to `'non_overlap_same_file'` in the required `ConflictRecord.conflictKind` field; the true kind is preserved as `reportConflictKind=none` in `evidence`, and classification should be read from the additive fields/evidence. `affectedRangeStart`/`affectedRangeEnd` span the min/max of all affected ranges.
- `mergedContentRef` is set whenever `suggestedMergedContent !== undefined`, including an empty string `''` (for example an empty file).
- `suggestedDeletion: true` means one branch deleted the file and the other left it unchanged; do not resurrect the file from `baseContent`.
- Note: `@offlinemesh/contracts` currently defines `ConflictRecord` (not `ThreeWayMergeInput` or `ConflictReport`), so `ThreeWayMergeInput` and `ConflictReport` are exported directly from `@offlinemesh/conflict-engine` and adapted to `ConflictRecord` via `toConflictRecord()`.

## Benchmark Results (`tests/conflict/benchmark-comparison.test.ts`)

Illustrative results on the 12-case hand-authored JS/TS corpus (`pnpm vitest run tests/conflict/benchmark-comparison.test.ts`):

| Engine | TP | FP | TN | FN | Precision | Recall | FPR | FNR | Auto-applied | Buildable auto-merges | Unsafe auto-merges |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A. Text-only 3-way merge (local stand-in) | 4 | 0 | 5 | 3 | 1.000 | 0.571 | 0.000 | 0.429 | 8 | 62.5% | 3 |
| B. Text-only CRDT (Yjs) | 0 | 0 | 5 | 7 | — | 0.000 | 0.000 | 1.000 | 12 | 58.3% | 5 |
| C. OfflineMesh Conflict Engine | 7 | 0 | 5 | 0 | 1.000 | 1.000 | 0.000 | 0.000 | 5 | 100.0% | 0 |

Precision is undefined (`—`) for B because it never flags a conflict. "Buildable auto-merges" only measures outputs an engine would apply without human review (A when no text overlap; B always, since CRDT convergence has no review gate; C only when `!hasConflict && canAutoMerge`). Human resolutions are never substituted into this score. Latency is noisy micro-benchmark wall-clock time and is printed per run rather than treated as authoritative.

See [`BENCHMARK.md`](./BENCHMARK.md) for methodology, corpus details, reproduction command, and caveats.

## Limitations

- Semantic analysis currently supports **JavaScript and TypeScript** only (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`); non-JS/TS languages/extensions fall back to line-level three-way merge with `uncertain: true` and an explicit limitation entry.
- Dynamic constructs (`eval()`, dynamic `import()`, non-literal `require()`, `new Function()`) are flagged as `uncertain_construct` because static guarantees do not hold.
- Rename detection is heuristic (matching removed/added declarations of the same kind and shape/position). Rename-vs-caller, rename-collision, non-overlapping same-symbol edits, differing concurrent imports, and type-only signature changes are reported as possible semantic risks (`uncertain: true`), not proven breakages.
- Duplicate-declaration detection compares declaration fingerprints in the merged AST against both branches; it can conservatively flag legal TypeScript declaration-merging patterns when both branches independently add the same declaration at different positions.
- Class analysis tracks top-level declarations and class members by name/kind; nested functions, local closures, dynamic property access, decorators, re-exports through external packages, and control-flow/data-flow conflicts are not modelled.
- Cross-file impact analysis three-way merges non-target files only when base/local/remote snapshots exist, and falls back to local content if a non-target text merge conflicts (that other file's conflict is not itself reported here). Without `baseFiles`, pre-existing issues in dependent files cannot be suppressed and are treated conservatively as new; pass `baseFiles` for accurate base comparison. When no text-merge candidate exists, cross-file impacts derived from the local fallback are marked `uncertain: true`.
- `analyzeThreeWayMerge` does not claim complete whole-program type-checking soundness without a full project `tsconfig` and external `node_modules` types. Findings are static heuristics, not runtime correctness guarantees.
- Parsing uses the TypeScript Compiler API directly with a bounded (512-entry) immutable parse cache (`clearParseCache()`/`getParseCacheSize()` exported). Diagnostics use the parser's internal `parseDiagnostics` when available with a public `ts.transpileModule` fallback; a future TypeScript version could change diagnostic fidelity.
- The benchmark is a small hand-authored validation corpus; 100% recall/precision on it is not a claim of general correctness. Engine A is a local line-merger stand-in for Git-style text merging, not an actual `git merge-file` run; B applies minimal splices to Yjs replicas; and the buildability check is a lightweight syntax + static symbol check, not a full `tsc` build.
- Tree-sitter is intentionally not bundled; JS/TS parsing uses the TypeScript Compiler API directly (see `packages/semantic-analysis/README.md`).
