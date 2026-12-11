
CREATE TABLE IF NOT EXISTS commit_meta (
  project_id TEXT NOT NULL,
  sha TEXT NOT NULL,
  subject TEXT,
  author TEXT,
  author_login TEXT,
  committed_at TEXT,
  source TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  error TEXT,
  PRIMARY KEY (project_id, sha)
);
