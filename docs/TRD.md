# OfflineMesh Technical Requirements Summary (OM-TRD-001)

- **Document ID**: `OM-TRD-001` (v1.0 Working Baseline)
- **Key Correctness Distinction**: CRDT convergence is a data-replication property. It does not prove program correctness, buildability, or preservation of developer intent. OfflineMesh treats synchronization, semantic analysis, and human conflict recovery as separate layers.

## Stack
- **Frontend**: React + TypeScript + Vite PWA, CodeMirror 6, `yjs` v13, `y-codemirror.next`, `y-indexeddb`
- **Sync Server**: Hocuspocus WebSocket server (`onAuthenticate`, binary `onLoadDocument`/`onStoreDocument`)
- **API**: Node.js + Fastify
- **Database**: PostgreSQL (`yjs_document_state` BYTEA, `conflict_records`, `files`, `projects`, `workspaces`)
- **Testing**: Vitest + Playwright + custom replica convergence & fault-injection harness
