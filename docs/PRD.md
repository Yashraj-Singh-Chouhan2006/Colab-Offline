# OfflineMesh Product Requirements Summary (OM-PRD-001)

- **Document ID**: `OM-PRD-001` (v1.0 Working Baseline)
- **Product Definition**: A browser-based, local-first collaborative code editor. Developers edit project files on their own devices while disconnected; when connectivity returns, replicas exchange updates, reconcile project structure, and expose potentially unsafe code conflicts for explicit recovery.
- **Core Promise**: Code independently while disconnected. Synchronize when connected. Never silently discard a collaborator's acknowledged work.

## Release Scope
- **MVP (P0)**: Project workspace, file explorer with stable `fileId`s, CodeMirror 6 + Yjs v13 + `y-indexeddb`, PWA shell cache, Hocuspocus sync, tombstones & collision recovery, base/local/remote/merged conflict snapshots, manual recovery, and explicit sync status indicators.
- **Next Release (P1)**: Revision history checkpoints, Tree-sitter syntax diagnostics, TypeScript cross-file symbol/reference analysis, batch refactor transactions, Git import/export.
- **Research / Later (P2)**: AI-assisted suggestions (user approval mandatory), peer-to-peer local relay, optional sandboxed local execution agent.
