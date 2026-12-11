
CREATE TABLE IF NOT EXISTS project_reviews (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  stale_days INTEGER NOT NULL DEFAULT 3,
  question_days INTEGER NOT NULL DEFAULT 2,
  min_steps INTEGER NOT NULL DEFAULT 2,
  duplicate_threshold REAL NOT NULL DEFAULT 0.8,
  allow_proposals INTEGER NOT NULL DEFAULT 0,
  post_message INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  last_result TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_failed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_reviews_due_idx ON project_reviews(next_run_at);
