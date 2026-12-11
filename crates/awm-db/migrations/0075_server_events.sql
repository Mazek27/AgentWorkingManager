
CREATE TABLE IF NOT EXISTS server_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT,
  origin TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_server_events_created ON server_events(created_at);
