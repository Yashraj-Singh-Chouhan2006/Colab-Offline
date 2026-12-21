# OfflineMesh Contract Freeze (v1.1)

**Owner**: Developer 3 (Backend & Infrastructure Lead)  
**Package**: `@offlinemesh/contracts` (`packages/contracts/src/index.ts`)

## Preserved Existing Contracts
All existing types and utilities remain unchanged and backward-compatible:
- `SyncState` (with `SyncStatus` alias)
- `FileRecord`, `FolderRecord`, `ManifestOperation`
- `ConflictRecord`, `ConflictClass`, `ConflictStatus`, `ResolutionStrategy`
- `WorkspaceRole`, `ProjectSummary`, `WORKSPACE_SCHEMA_VERSION`
- `getManifestRoomName(tenantId, projectId)`
- `getFileRoomName(tenantId, projectId, fileId)`
- `canEdit(role)`, `canManageMembers(role)`

## Backward-Compatible Additions (v1.1)
Added typed request/response DTOs for REST APIs, Hocuspocus room sessions, and durable persistence acknowledgements:
1. **Authentication**: `AuthenticatedUser`, `AuthRegisterRequest`, `AuthLoginRequest`, `AuthRefreshRequest`, `AuthTokensResponse`
2. **Workspaces & Projects**: `WorkspaceRecord`, `WorkspaceMemberRecord`, `CreateWorkspaceRequest`, `CreateProjectRequest`
3. **Idempotent File Operations**: `CreateFileRequest`, `UpdateFileRequest`, `DeleteFileRequest` (all require `operationId`)
4. **WebSocket Session**: `FileSessionResponse` (`{ projectId, fileId, documentName, wsUrl, token }`)
5. **Checkpoints & Durable Ack**: `CheckpointRecord`, `CreateCheckpointRequest`, `DurablePersistAck`

## Coordination Notes
- **Developer 1 (Frontend)**: Consume `AuthTokensResponse`, `FileSessionResponse`, and `CreateFileRequest` from `@offlinemesh/contracts`.
- **Developer 2 (CRDT & Offline)**: Use `DurablePersistAck` when upgrading `sync-client` to handle server persistence watermarks.
- **Developer 4 (Conflict & Research)**: `ConflictRecord` and `ResolutionStrategy` are unchanged.
