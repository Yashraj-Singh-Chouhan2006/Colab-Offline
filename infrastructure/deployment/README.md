# OfflineMesh Deployment, Migration & Backup Runbook

## Environment Variables
| Variable | Service | Description |
| --- | --- | --- |
| `DATABASE_URL` | `api`, `sync-server` | PostgreSQL connection string |
| `API_PORT` | `api` | Fastify HTTP port (default `4000`) |
| `SYNC_PORT` | `sync-server` | Hocuspocus WebSocket port (default `4001`) |
| `JWT_SECRET` | `api`, `sync-server` | Shared HS256 secret (required in production) |
| `CORS_ORIGIN` | `api`, `sync-server` | Comma-separated allowed browser origins |
| `VITE_SYNC_WS_URL` | `api`, `web` | Public WebSocket URL returned by `/session` |

## Starting the Stack
```bash
docker compose -f infrastructure/docker/compose.yaml up --build -d
```

## Running Migrations Manually
```bash
psql "$DATABASE_URL" -f infrastructure/database/migrations/001_initial_schema.sql
psql "$DATABASE_URL" -f infrastructure/database/migrations/002_auth_and_persistence.sql
```

## Backup & Restore
```bash
# Backup (includes binary Yjs state in yjs_document_state and snapshots)
pg_dump "$DATABASE_URL" --format=custom --file="offlinemesh-$(date +%Y%m%d).dump"

# Restore
pg_restore --dbname="$DATABASE_URL" --clean --if-exists offlinemesh-YYYYMMDD.dump
```
