
CREATE TABLE IF NOT EXISTS task_path_reservations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  agent_id TEXT,
  pattern TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS task_path_reservations_task_pattern_uq ON task_path_reservations(task_id, pattern);
CREATE INDEX IF NOT EXISTS idx_task_path_reservations_project ON task_path_reservations(project_id);
