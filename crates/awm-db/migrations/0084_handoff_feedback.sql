
CREATE TABLE IF NOT EXISTS handoff_feedback (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  handoff_created_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT,
  comment TEXT,
  user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS handoff_feedback_uq ON handoff_feedback(task_id, handoff_created_at, COALESCE(user_id, ''));
CREATE INDEX IF NOT EXISTS idx_handoff_feedback_project ON handoff_feedback(project_id, updated_at);
