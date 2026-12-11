
CREATE TABLE IF NOT EXISTS task_criteria (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS task_criteria_task_idx ON task_criteria(task_id, position);
ALTER TABLE projects ADD COLUMN require_criteria INTEGER NOT NULL DEFAULT 0;
