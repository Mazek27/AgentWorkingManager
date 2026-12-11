
CREATE TABLE IF NOT EXISTS task_checks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id TEXT,
  agent_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('test', 'lint', 'typecheck', 'check')),
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed')),
  command TEXT NOT NULL,
  duration_ms INTEGER,
  total INTEGER,
  failures TEXT NOT NULL DEFAULT '[]',
  retried_pass TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_checks_task ON task_checks(task_id, created_at);
CREATE TABLE IF NOT EXISTS flaky_tests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file TEXT NOT NULL,
  name TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  task_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX IF NOT EXISTS flaky_tests_uq ON flaky_tests(project_id, file, name);
