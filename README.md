# OfflineMesh (`Colab-Offline`)

> **Code independently while disconnected. Synchronize when connected. Never silently discard a collaborator's acknowledged work.**

OfflineMesh is a browser-based, local-first collaborative code editor for disconnected software teams. Developers edit multi-file projects offline on their own devices; when connectivity returns, replicas exchange Yjs CRDT updates, reconcile project structure via stable file identities and tombstones, and expose potentially unsafe code conflicts for explicit human recovery.

## Core Principles

- **Local-first**: Previously opened, imported, or pinned projects remain editable offline via IndexedDB (`y-indexeddb`) and a Service Worker PWA shell.
- **No silent loss**: Clear distinction between *Saved on this device* (IndexedDB) and *Saved to team workspace* (durable server persistence).
- **Convergence is not correctness**: CRDT convergence is data replication; code semantics, syntax validation, and conflict recovery are handled as separate layers.
- **Stable file identities**: Every file has an immutable `fileId` independent of its mutable path, preventing rename-vs-edit data loss.

## Repository Structure

```text
offlinemesh/
  apps/
    web/                # React + TypeScript + Vite PWA, CodeMirror 6, file explorer, conflict UI
    api/                # Fastify REST API (workspaces, projects, auth, permissions, export)
    sync-server/        # Hocuspocus WebSocket sync service + binary persistence hooks
    analysis-worker/    # P1: Tree-sitter / TypeScript semantic analysis worker
    local-agent/        # P2: Optional sandboxed local execution/filesystem agent
  packages/
    shared-types/       # Canonical types, sync-state vocabulary, room naming, API DTOs
    project-manifest/   # Y.Doc project manifest, stable IDs, path normalization, tombstones
    sync-client/        # Document registry, y-indexeddb persistence, Hocuspocus provider + ack
    conflict-core/      # Conflict journal, base/local/remote snapshots, three-way diff & recovery
    language-analysis/  # P1: Tree-sitter & TypeScript Compiler API interfaces
    test-harness/       # Deterministic replica convergence & fault-injection test utilities
  infra/
    compose.yaml        # Docker Compose stack (PostgreSQL, API, Sync Server, Web)
    docker/             # Service Dockerfiles
    migrations/         # PostgreSQL schema migrations
    observability/      # Metrics & observability configuration
  tests/
    unit/               # Vitest unit tests
    integration/        # Service integration tests
    e2e/                # Playwright browser & offline reload tests
    concurrency/        # Multi-replica arbitrary-order convergence tests
    fault-injection/    # Duplicate delivery, dropped ack, server restart tests
  docs/
    PRD.md              # Product Requirements Document (OM-PRD-001)
    TRD.md              # Technical Requirements Document (OM-TRD-001)
    EXECUTION.md        # Execution & Implementation Plan (OM-EXEC-001)
    adr/                # Architecture Decision Records (ADR-001 .. ADR-008)
    architecture/       # System architecture notes
    api/                # REST & WebSocket protocol specification
    research/           # Research hypotheses & benchmark protocol
```

## Quick Start

```bash
# 1. Install dependencies
pnpm install

# 2. Run typecheck & unit tests
pnpm typecheck
pnpm test

# 3. Start local infrastructure (PostgreSQL)
docker compose -f infra/compose.yaml up -d postgres

# 4. Run development servers
pnpm dev
```

## Release Gates

See [`docs/EXECUTION.md`](./docs/EXECUTION.md) for the G0–G7 release gates and work package acceptance criteria.
