-- OfflineMesh Migration 003: File provenance/language metadata and update-log compaction index

ALTER TABLE files
  ADD COLUMN IF NOT EXISTS language_id TEXT NOT NULL DEFAULT 'plaintext',
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(user_id),
  ADD COLUMN IF NOT EXISTS updated_by UUID REFERENCES users(user_id),
  ADD COLUMN IF NOT EXISTS tombstoned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS tombstoned_by UUID REFERENCES users(user_id);

CREATE INDEX IF NOT EXISTS idx_yjs_update_log_received_at ON yjs_update_log(received_at);
