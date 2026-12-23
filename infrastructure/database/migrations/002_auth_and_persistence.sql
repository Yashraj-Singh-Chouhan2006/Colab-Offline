-- OfflineMesh Migration 002: Auth, Refresh Tokens, Idempotent Operations, and Checkpoints
-- Extends 001_initial_schema.sql without breaking existing tables.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS password_hash TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS operation_records (
  operation_id TEXT NOT NULL,
  project_id UUID NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES users(user_id),
  operation_type TEXT NOT NULL,
  file_id UUID,
  response_payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, operation_id)
);

ALTER TABLE snapshots
  ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(project_id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS binary_state BYTEA,
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(user_id);

CREATE INDEX IF NOT EXISTS idx_files_project_id ON files(project_id);
CREATE INDEX IF NOT EXISTS idx_yjs_update_log_doc_name ON yjs_update_log(doc_name);
CREATE INDEX IF NOT EXISTS idx_snapshots_project_id ON snapshots(project_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_resource_id ON audit_events(resource_id);
