# OfflineMesh Web IDE (`@offlinemesh/web`)

Browser-based, local-first collaborative code editor UI for OfflineMesh (owned by **Developer 1**).

## Features

- **Dark Developer IDE Layout**: Top project & collaboration toolbar, vertical activity rail, collapsible sidebar, multi-tab code editor, collapsible bottom panel (`Output`, `Terminal` placeholder, `Problems`, `Sync Log`), and bottom status bar.
- **CodeMirror 6 Editor**: Bound to Yjs `Y.Text` and `awareness` via `y-codemirror.next` (`0.3.6`), with dynamic syntax highlighting for JavaScript, TypeScript, Python, JSON, HTML, and CSS.
- **Search & Replace**: Keyboard shortcuts (`Ctrl/Cmd+F`, `Ctrl/Cmd+H`), match case, whole word, regex (with inline validation), next/previous navigation, replace, and replace all.
- **File Explorer**: Hierarchical folder tree keyed by immutable `fileId`s (never mutable paths), inline create, rename, move, delete (soft-delete tombstone), filter, and collision badges.
- **Offline-First & Sync States**: Clear distinction between local persistence (*Saved locally*) and durable server persistence (*Cloud synced*), with online/offline/reconnecting indicators and `localStorage` metadata cache for previously opened projects.
- **Collaboration & Conflict Review**: Active collaborator presence/cursor panel and structured conflict review panel (`Base`, `Local`, `Remote`, `Proposed Merge`) with explicit human resolution controls (`Keep Local`, `Keep Remote`, `Manual Merge`, `Keep Both`).
- **Resilience**: Loading, empty, error, and reconnecting states plus a React `ErrorBoundary`.

## Commands

Run from repository root:

```bash
pnpm --filter @offlinemesh/web dev
pnpm --filter @offlinemesh/web build
pnpm --filter @offlinemesh/web typecheck
pnpm test
```

## Integration Boundaries & Dependencies

All shared types are imported from `@offlinemesh/contracts`. No fake backend or CRDT synchronization implementation is bundled.

| Owner | Package / Service | Frontend Adapter | Current Status |
| --- | --- | --- | --- |
| Developer 2 | `@offlinemesh/crdt-engine` | `src/adapters/crdtAdapter.ts` | Calls `openCollaborativeFile()` when exported; currently bridges through `DocumentRegistry` + `getFileText()` and `@offlinemesh/offline-storage`'s `attachIndexedDBPersistence()` until `openCollaborativeFile()` is added. |
| Developer 3 | `apps/api` | `src/adapters/apiClient.ts` | Typed REST client matching `/health`, `/api/v1/workspaces`, `/api/v1/projects`, `/api/v1/projects/:id/files` (plus rename/move/delete), `/api/v1/conflicts/:id`, `/api/v1/projects/:id/checkpoints`, and export. Returns structured `{ ok: false, offline: true }` when unreachable. |
| Developer 4 | `@offlinemesh/conflict-engine` | `src/adapters/conflictAdapter.ts` | Consumes `ConflictReport` objects mapped from `@offlinemesh/contracts` `ConflictRecord` snapshots. No conflict detection logic lives in `apps/web/`. |

### Environment Variables

- `VITE_API_URL` — Base URL for the Fastify API (default: `http://localhost:4000`).

### Optional Lockfile Additions (for Developer 3)

To keep `pnpm-lock.yaml` untouched inside `apps/web/` ownership, this package uses zero new external dependencies. When convenient, Developer 3 may add:
- `@codemirror/lang-python`, `@codemirror/lang-json`, `@codemirror/lang-html`, `@codemirror/lang-css` (to replace the lightweight `ViewPlugin` highlighters in `src/adapters/languageSupport.ts` with full Lezer grammars)
- `lucide-react` (to replace inline Lucide-style SVGs in `src/components/Icons.tsx`)
