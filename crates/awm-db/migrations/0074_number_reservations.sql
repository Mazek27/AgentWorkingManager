
CREATE TABLE IF NOT EXISTS project_counters (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  width INTEGER NOT NULL DEFAULT 0,
  floor TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, name)
);
CREATE TABLE IF NOT EXISTS number_reservations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  counter TEXT NOT NULL,
  value TEXT NOT NULL,
  task_id TEXT,
  agent_id TEXT,
  user_id TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  release_reason TEXT,
  created_at TEXT NOT NULL,
  released_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS number_reservations_active_uq ON number_reservations(project_id, counter, value) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_number_reservations_counter ON number_reservations(project_id, counter, status);
