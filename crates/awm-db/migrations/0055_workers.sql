
CREATE TABLE IF NOT EXISTS workers (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  slot INTEGER NOT NULL,
  pid INTEGER,
  version TEXT NOT NULL,
  label_id TEXT,
  config TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  stopped_at TEXT
);
CREATE TABLE IF NOT EXISTS worker_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  phase TEXT NOT NULL,
  phase_at TEXT NOT NULL,
  last_output_at TEXT,
  branch TEXT,
  worktree TEXT,
  session_id TEXT,
  pr_url TEXT,
  outcome TEXT,
  error TEXT,
  escalated INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_worker_runs_task ON worker_runs(task_id, started_at);
CREATE INDEX IF NOT EXISTS idx_worker_runs_open ON worker_runs(agent_id) WHERE outcome IS NULL;
