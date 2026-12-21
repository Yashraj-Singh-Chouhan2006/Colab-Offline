# Architecture Decision Records (OM-TRD-001 §13)

| ADR | Decision | Rationale / Trade-off |
| --- | --- | --- |
| **ADR-001** | CodeMirror 6 for MVP | Strong modular editor and documented CodeMirror 6 Yjs binding; Monaco remains a later alternative. |
| **ADR-002** | Yjs v13 baseline | Mature ecosystem and stable `y-codemirror.next` package; lock versions and test upgrades. |
| **ADR-003** | One metadata `Y.Doc` + one `Y.Doc` per file | Limits document size and supports lazy loading; requires project-level manifest reconciliation. |
| **ADR-004** | IndexedDB is local persistence, not backup | Browser storage is quota/eviction sensitive; add export and independent server backup. |
| **ADR-005** | CRDT plus semantic layer | CRDT solves replicated-state convergence; AST/dependency analysis detects some code-level risks. |
| **ADR-006** | P0 excludes terminal execution | Avoids arbitrary-code execution and browser capability creep; use a later sandboxed agent. |
| **ADR-007** | Redis is optional and not durable | Redis extension distributes changes across Hocuspocus instances; PostgreSQL remains durable source. |
| **ADR-008** | AI never auto-accepts a merge | Model outputs require explicit approval and validation evidence. |
