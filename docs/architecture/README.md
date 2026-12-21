# Architecture Overview

See `OM-TRD-001` §1 and §3 for full component boundaries:
- Browser / PWA (`apps/web`, `packages/sync-client`, `packages/project-manifest`, `packages/conflict-core`)
- API Service (`apps/api`)
- Hocuspocus Sync Service (`apps/sync-server`)
- PostgreSQL durable binary storage (`infra/migrations/001_initial_schema.sql`)
