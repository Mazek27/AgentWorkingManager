
CREATE TABLE IF NOT EXISTS project_notes (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_by_agent_id TEXT,
  updated_by_name TEXT,
  updated_at TEXT NOT NULL
);
