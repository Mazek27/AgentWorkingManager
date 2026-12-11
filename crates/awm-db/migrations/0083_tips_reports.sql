
CREATE TABLE IF NOT EXISTS tips_reports (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  json TEXT NOT NULL,
  markdown TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tips_reports_project_day_uq ON tips_reports(COALESCE(project_id, ''), day);
CREATE INDEX IF NOT EXISTS idx_tips_reports_project_day ON tips_reports(project_id, day DESC);
