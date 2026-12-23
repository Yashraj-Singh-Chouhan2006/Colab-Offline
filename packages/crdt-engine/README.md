# `@offlinemesh/crdt-engine`

Distributed Yjs synchronization core for OfflineMesh (Developer 2).

## Document Identity

Every source file uses its own `Y.Doc` with a `Y.Text` named `'content'`:

```ts
offlinemesh:project:{projectId}:file:{fileId}
```

Constructed with `getCollaborativeFileDocName(projectId, fileId)`. File paths are never used as CRDT identity; renames update `WorkspaceManifest` while preserving `fileId`.

## Public API

### `openCollaborativeFile(options)`

```ts
import { openCollaborativeFile } from '@offlinemesh/crdt-engine';
import { attachIndexedDBPersistence } from '@offlinemesh/offline-storage';

const file = openCollaborativeFile({
  projectId: 'proj-1',
  fileId: 'file-42',
  // Optional authoritative name from FileSessionResponse (Contract Freeze v1.1).
  documentName: sessionResponse.documentName,
  wsUrl: sessionResponse.wsUrl,
  token: sessionResponse.token,
  persistenceFactory: attachIndexedDBPersistence, // optional
  onStatus: (status) => {
    console.log(status.connectionStatus, status.syncState);
  },
  onRevisionSnapshot: (snapshot) => {
    // Hook for Developer 4 (Conflict Engine & Recovery)
  },
});

file.text.insert(0, 'export const ready = true;\n');
file.getStatus();
await file.destroy();
```

Returns:
- `documentName`: `offlinemesh:project:{projectId}:file:{fileId}`
- `doc`: `Y.Doc`
- `text`: `Y.Text` (`doc.getText('content')`)
- `awareness`: `CollaborativeAwareness` (compatible with `y-codemirror.next`)
- `whenLocalLoaded`: `Promise<boolean>` (resolves after local restoration finishes or safely fails)
- `getStatus()`: returns `CollaborativeFileStatus`
- `captureSnapshot()`: returns `RevisionSnapshot`
- `markServerAcknowledged(ack)`: explicitly marks durable backend acknowledgement. Accepts `DurablePersistAck` (`{ documentName, stateHash, persistedAt }`) or legacy `Partial<ServerAcknowledgement>` (only way `syncState` transitions to `'fully_synced'`). `lastStateHash` is exposed in status.
- `updateToken(token)`: replaces the provider token, clears `authenticationError`, resets reconnect backoff, and triggers reconnection after an auth failure.
- `destroy()`: ref-counted teardown with flush, timer cancellation, listener cleanup

Calling `openCollaborativeFile()` again for the same file with `wsUrl`/`token` after an initial offline open upgrades the existing session (same `Y.Doc`) to remote sync without duplicating providers.

Provider Awareness is bridged two-way: local state changes are forwarded to `provider.awareness`, and remote peer states (additions, updates, removals) are mirrored into `file.awareness` with exact `{ added, updated, removed }` deltas for `y-codemirror.next`.

## Other Exports

- Document helpers: `COLLABORATIVE_TEXT_NAME`, `getCollaborativeFileDocName`, `createFileDoc`, `getFileText`, `encodeBinaryState`, `encodeStateVector`, `encodeDiffUpdate`, `applyBinaryUpdate`, `captureRevisionSnapshot`
- Project manifest: `WorkspaceManifest`, `normalizeProjectPath`, `inferLanguageId`
- Registry: `DocumentRegistry`
- Sync & reconnection: `computeReconnectDelayMs`, `ReconnectScheduler`, `deriveSyncState`, `LocalAwareness`, `getActiveCollaborativeSessionCount`

## Integration Notes

- **Developer 1 (`apps/web`)**: Pass `file.text` and `file.awareness` to `y-codemirror.next`. Note that the existing adapter draft in `apps/web/src/adapters/crdtAdapter.ts` expects `syncUrl`/`authToken`/`yText`; align those names to `wsUrl`/`token`/`text` when wiring.
- **Developer 3 (`apps/sync-server` & root deps)**: Add `@hocuspocus/provider` (`^2.15.3` matching `@hocuspocus/server@2.15.3`) to the workspace lockfile to enable the live WebSocket transport automatically. Without it, `openCollaborativeFile` honestly remains in `'disconnected'` / `'local_saved'` (never fakes sync).
- **Developer 4 (`packages/conflict-engine`)**: Subscribe to `onRevisionSnapshot` or call `captureSnapshot()` for immutable `stateVector` + `binaryState` snapshots.
