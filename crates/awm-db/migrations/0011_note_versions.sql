
CREATE TABLE IF NOT EXISTS note_versions (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS note_versions_target_idx ON note_versions(task_id, subtask_id, created_at);
