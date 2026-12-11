
CREATE TABLE IF NOT EXISTS project_digests (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  last_run_at TEXT NOT NULL,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_digests_due_idx ON project_digests(next_run_at);
