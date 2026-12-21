# Developer Ownership

All developers may read other modules, but must not directly modify another developer's owned implementation without agreement.

## DEVELOPER 1 – FRONTEND

- **Owns**:
  - `apps/web/`
- **Responsibilities**:
  - IDE UI, CodeMirror, file explorer, tabs, collaboration UI, conflict panel, and frontend integration.

## DEVELOPER 2 – CRDT AND OFFLINE ENGINE

- **Owns**:
  - `packages/crdt-engine/`
  - `packages/offline-storage/`
  - `tests/concurrency/`
  - `tests/fault-injection/`
- **Responsibilities**:
  - Yjs, project manifest, file documents, IndexedDB, offline editing, reconnection, and convergence.

## DEVELOPER 3 – BACKEND AND INFRASTRUCTURE

- **Owns**:
  - `apps/api/`
  - `apps/sync-server/`
  - `packages/contracts/`
  - `infrastructure/`
  - Root configuration and dependency lockfile (`package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.base.json`)
  - `tests/integration/` (shared integration ownership with team)
- **Responsibilities**:
  - Fastify, Hocuspocus server, PostgreSQL, authentication, persistence, API, and deployment.

## DEVELOPER 4 – CONFLICT ENGINE AND RESEARCH

- **Owns**:
  - `packages/conflict-engine/`
  - `packages/semantic-analysis/`
  - `packages/test-harness/`
  - `tests/conflict/`
- **Responsibilities**:
  - Three-way merge, conflict detection, AST analysis, symbol dependencies, recovery, and benchmarks.
