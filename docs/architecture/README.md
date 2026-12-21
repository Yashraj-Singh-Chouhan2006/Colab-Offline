# Architecture Overview

See `OM-TRD-001` §1 and §3 for full component boundaries:
- Browser / PWA (`apps/web`, `packages/crdt-engine`, `packages/offline-storage`, `packages/conflict-engine`)
- API Service (`apps/api`)
- Hocuspocus Sync Service (`apps/sync-server`)
- PostgreSQL durable binary storage (`infrastructure/database/migrations/001_initial_schema.sql`)
