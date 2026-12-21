# Research Hypotheses & Benchmark Protocol (OM-PRD-001 §8.1 & OM-TRD-001 §11.3)

## Hypotheses
- **H1**: Project-aware manifest and reconciliation maintain stable workspace identity across arbitrary reconnection orders.
- **H2**: Syntax-tree and dependency analysis detect a subset of cross-file semantic conflicts missed by text-only overlap.
- **H3**: Validation-guided recovery improves buildability versus CRDT-only merge on a defined benchmark corpus.
- **H4**: Dependency-aware scheduling reduces reconnect time or bytes transferred for selected project workloads.

## Baselines
- `(B1)` Git three-way merge
- `(B2)` Yjs-only file synchronization
- `(B3)` Yjs + syntax analysis
- `(B4)` Complete OfflineMesh with dependency-aware recovery
