
CREATE TABLE IF NOT EXISTS mail_deliveries (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id),
  to_email TEXT NOT NULL,
  kind TEXT NOT NULL,
  project_id TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','sent','failed')),
  send_after TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  lease_until TEXT,
  last_attempt_at TEXT,
  error TEXT,
  message_id TEXT,
  batch_id TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS mail_deliveries_due_idx ON mail_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS mail_deliveries_user_idx ON mail_deliveries(user_id, created_at);
