
CREATE TABLE IF NOT EXISTS project_leases (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  holder_agent_id TEXT NOT NULL,
  task_id TEXT,
  note TEXT,
  ttl_seconds INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  renewed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (project_id, name)
);
CREATE TABLE IF NOT EXISTS project_lease_waiters (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_id TEXT,
  note TEXT,
  ttl_seconds INTEGER NOT NULL,
  enqueued_at TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  UNIQUE (project_id, name, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_project_lease_waiters_queue ON project_lease_waiters(project_id, name, enqueued_at);
