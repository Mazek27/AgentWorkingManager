
CREATE TABLE IF NOT EXISTS project_digest_notices (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  webhook_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
