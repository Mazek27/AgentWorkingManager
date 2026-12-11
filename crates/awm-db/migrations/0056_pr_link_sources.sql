
CREATE TABLE IF NOT EXISTS task_pr_sources (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  source TEXT NOT NULL,
  matched_key TEXT,
  matched_in TEXT,
  linked_at TEXT NOT NULL,
  removed_at TEXT,
  PRIMARY KEY (task_id, url)
);
ALTER TABLE projects ADD COLUMN pr_key_match INTEGER NOT NULL DEFAULT 1;
ALTER TABLE projects ADD COLUMN pr_sync_etag TEXT;
