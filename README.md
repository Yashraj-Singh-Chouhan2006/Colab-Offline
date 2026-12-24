# Colab Offline

> **Code independently while disconnected. Synchronize when connected. Never silently discard a collaborator's acknowledged work.**

Colab Offline is a browser-based, local-first collaborative code editor for disconnected software teams. Developers edit multi-file projects offline on their own devices; when connectivity returns, replicas exchange Yjs CRDT updates, reconcile project structure via stable file identities and tombstones, and expose potentially unsafe code conflicts for explicit human recovery.

## Core Principles

- **Local-first**: Previously opened, imported, or pinned projects remain editable offline via IndexedDB (`@offlinemesh/offline-storage`) and a Service Worker PWA shell.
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
    contracts/          # Canonical types, sync-state vocabulary, room naming, API DTOs
    crdt-engine/        # Y.Doc manifest, per-file docs, document registry, sync & backoff
    offline-storage/    # IndexedDB adapter, local persistence health, checkpoints, workspace store
    conflict-engine/    # Three-way merge, conflict detection, conflict journal, recovery
    semantic-analysis/  # Parsers, AST, symbols, dependency graph
    test-harness/       # Deterministic replica convergence & fault-injection test utilities
  infrastructure/
    docker/             # Dockerfiles & Docker Compose stack (PostgreSQL, API, Sync Server, Web)
    database/migrations/# PostgreSQL schema migrations
    observability/      # Metrics & observability configuration
    deployment/         # Deployment configuration
  tests/
    unit/               # Vitest unit tests
    integration/        # Service integration tests
    e2e/                # Playwright browser & offline reload tests
    concurrency/        # Multi-replica arbitrary-order convergence tests
    fault-injection/    # Duplicate delivery, dropped ack, server restart tests
    conflict/           # Conflict engine & recovery tests
  docs/
    PRD.md              # Product Requirements Document (OM-PRD-001)
    TRD.md              # Technical Requirements Document (OM-TRD-001)
    EXECUTION.md        # Execution & Implementation Plan (OM-EXEC-001)
    developer-ownership.md # Four-developer module ownership boundaries
    adr/                # Architecture Decision Records (ADR-001 .. ADR-008)
```

## Quick Start

```bash
# 1. Install dependencies
pnpm install

# 2. Build, typecheck & run tests
pnpm build
pnpm typecheck
pnpm test

# 3. Start local PostgreSQL
docker compose -f infrastructure/docker/compose.yaml up -d postgres

# 4. Run development servers
pnpm dev
```

### Windows desktop app (`.exe` via Inno Setup 6)

```powershell
pnpm desktop:build
```

This builds the web IDE, the lightweight WebView2 desktop shell, a portable ZIP
and the installer in `apps/desktop/release/`. The desktop app includes
VS Code-style IntelliSense (functions, methods, snippets, dot members and local
symbols for all 11 languages including Go), a real streaming terminal that can `cd` anywhere
on the machine, and compile & run for C, C++, Python, JavaScript, JSX,
TypeScript, TSX, Java, Kotlin, Ruby, Go and Dart (using the bundled esbuild for
offline TypeScript/TSX/JSX). New File / New Folder / Open Folder open the native
Windows File Explorer dialogs; an empty workspace is used by default (no demo
files). Explorer rename / `.env` / delete and editor autosave are mirrored to
real files under `%USERPROFILE%\OfflineMesh`, so the terminal, compilers and
external tools all see the same workspace. The Extensions activity tab includes a live **Open VSX
marketplace** with Discover feeds (Featured top-rated, Popular, Recently
updated, Recommended), live search with category/sort/compatibility filters,
real extension details (publisher, downloads, ratings, license, changelog,
README screenshots, repository/dependencies), VSIX download/validation,
recursive dependency checks, an Installed manager (enable/disable, update
check + update, uninstall), snippet unpacking into IntelliSense, imported color
themes, VSIX IndexedDB cache for offline reinstall, local `.vsix` file install,
and the Prettier formatter with format-on-save, plus an offline snippet pack
fallback. Registry access, search, download/install, compatibility checks,
installed-state management and the extension host are split into separate
modules under `apps/web/src/extensions/marketplace/`. Every extension shows
compatibility badges and honest engine/dependency warnings. A built-in
**browser extension host** (CommonJS + ESM loader + VS Code API shim) runs
real extension JS for commands, completion providers, document formatters,
configuration, `workspace.fs`, a virtual workspace `fs` and `child_process`
shell-outs to local CLIs; Node-only/native language servers fail gracefully with
a runtime status/error. The Explorer is a collapsible VS Code-style **project
tree** with nested folders, colored file-type icons and clickable files (and
node_modules/dist/venv folders shown as placeholders). Installed extensions
appear with their real logos in the sidebar and rail. The app uses the
**Colab Offline** logo for the header mark, favicon, PWA icons and Windows
`.ico`. **17 built-in themes** (13 dark + 4
light) are available from the theme picker. Source Control provides
Git status/stage/commit/branch/diff/log/push/pull. Cross-city collaboration can
use the built-in internet tunnel (pinned cloudflared 2026.12.2 with SHA-256
verification) or any shared OfflineMesh relay server; invites support QR codes,
revoke and per-IP rate limiting. Sensitive localhost endpoints require a
per-instance API token (exposed only to trusted origins), and backend identity
is verified via `/health`. Desktop binaries/installer are code-signed with a
dev certificate by default (or a real certificate via `OFFLINEMESH_SIGN_PFX`).
See [`apps/desktop/README.md`](./apps/desktop/README.md) for details and
toolchain install commands.

## Release Gates

See [`docs/EXECUTION.md`](./docs/EXECUTION.md) for the G0–G7 release gates and work package acceptance criteria.
