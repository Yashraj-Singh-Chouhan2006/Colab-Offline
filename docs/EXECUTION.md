# OfflineMesh Execution & Implementation Plan (OM-EXEC-001)

- **Document ID**: `OM-EXEC-001` (v1.0 Working Baseline)
- **Execution Rule**: Do not proceed to advanced AI, peer-to-peer networking, or terminal features until local persistence, arbitrary-order synchronization, project-tree operations, and conflict recovery pass automated tests.

## Release Gates
- **G0 — Architecture baseline**: Stable document IDs, project/file model, sync-state vocabulary, repo contracts.
- **G1 — Local editor**: CodeMirror edits persist locally in IndexedDB and survive reload offline.
- **G2 — Online collaboration**: Two clients edit one file; presence and update propagation work.
- **G3 — Offline convergence**: Three clients edit independently offline and reconnect in arbitrary orders (`C -> A -> B`).
- **G4 — Project operations**: Create/rename/move/delete and delete-vs-edit recovery work.
- **G5 — Conflict recovery**: Base/local/remote snapshots preserved; manual merge and restore tested.
- **G6 — Research evaluation**: Baselines (Git, Yjs-only, Yjs+syntax, OfflineMesh) run reproducibly on fixed fixtures.
- **G7 — Demo release**: Docker deployment, seeded scenario, logs, and recovery instructions ready.
