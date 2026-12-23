# `@offlinemesh/offline-storage`

Browser-local persistence, storage diagnostics, checkpoint recovery, and offline project metadata for OfflineMesh (Developer 2).

## Exports

- **IndexedDB (`y-indexeddb@9.0.12`)**
  - `attachIndexedDBPersistence(options)` — wraps `IndexeddbPersistence` with:
    - `whenSynced: Promise<boolean>`
    - `isSynced()`, `getLastError()`, `hasQuotaError()`
    - `flush()` (compacts via `storeState(persistence, true)`)
    - `destroy()` and `clearData()`
    - Load timeout protection and `.catch()` on internal `_db` promise to prevent unhandled rejections
    - Never discards in-memory `Y.Doc` updates when IndexedDB fails
  - `deletePersistedDocument(docName)` — wraps `clearDocument`
- **Diagnostics & Health**
  - `isIndexedDBAvailable()`
  - `isQuotaExceededError(error)`
  - `formatStorageError(error)`
  - `checkStorageAvailability()` – returns `{ available, indexedDBSupported, persisted, quotaBytes?, usageBytes?, usageRatio?, reason? }`
  - `isStorageNearQuota(diagnostics, thresholdRatio = 0.85)` – advisory warning check; never deletes data
  - `DEFAULT_STORAGE_WARNING_THRESHOLD` (`0.85`)
  - `requestDurableBrowserStorage()`
- **Project & File Metadata**
  - `OfflineWorkspaceStore` – persists pinned projects and file metadata keyed by immutable `fileId` (`renameFileMetadata` updates path without changing `fileId` or `docName`). Includes quota/eviction helpers: `listUnpinnedProjects()`, `evictUnpinnedProject(projectId)` (explicit, never evicts pinned projects or deletes IndexedDB docs), `removeFileMetadata()`, `removeProjectMetadata()`
- **Checkpoints**
  - `createLocalCheckpoint(docName, doc)`
  - `restoreLocalCheckpoint(doc, checkpoint)`
