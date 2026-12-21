# OfflineMesh Deployment Configuration

- Docker Compose stack: `infrastructure/docker/compose.yaml`
- Database migrations: `infrastructure/database/migrations/001_initial_schema.sql`
- Observability metrics: `infrastructure/observability/metrics.yaml`

Run locally:
```bash
docker compose -f infrastructure/docker/compose.yaml up -d postgres
```
