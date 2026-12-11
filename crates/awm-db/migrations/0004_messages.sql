
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  from_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  from_name TEXT,
  to_agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  to_name TEXT,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_project_seq_idx ON messages(project_id, seq);
CREATE INDEX IF NOT EXISTS messages_project_created_idx ON messages(project_id, created_at);

CREATE TABLE IF NOT EXISTS message_cursors (
  agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  last_read_seq INTEGER NOT NULL DEFAULT 0
);
