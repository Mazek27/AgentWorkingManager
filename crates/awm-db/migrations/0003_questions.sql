
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE SET NULL,
  asked_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  question TEXT NOT NULL,
  options TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'cancelled')),
  answer TEXT,
  answered_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  answered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS questions_task_idx ON questions(task_id);
CREATE INDEX IF NOT EXISTS questions_project_status_idx ON questions(project_id, status);
