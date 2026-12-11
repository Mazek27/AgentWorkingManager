
CREATE TABLE IF NOT EXISTS pr_statuses (
  url TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT,
  state TEXT NOT NULL,
  checks TEXT NOT NULL DEFAULT 'none',
  head_sha TEXT,
  merged_at TEXT,
  etag TEXT,
  error TEXT,
  fetched_at TEXT NOT NULL,
  checked_at TEXT
);
ALTER TABLE projects ADD COLUMN pr_merge_action TEXT NOT NULL DEFAULT 'none';
