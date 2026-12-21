# API & WebSocket Protocol Specification

- REST endpoints: `/api/v1/workspaces`, `/api/v1/projects`, `/api/v1/projects/:id/files`, `/api/v1/projects/:id/export`, `/api/v1/conflicts/:id`, `/api/v1/projects/:id/checkpoints`
- WebSocket rooms:
  - `tenant/{tenantId}/projects/{projectId}/manifest`
  - `tenant/{tenantId}/projects/{projectId}/files/{fileId}`
