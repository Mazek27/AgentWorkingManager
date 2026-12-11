
CREATE TABLE IF NOT EXISTS task_watchers (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  project_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual','creator','answer','asked')),
  created_at TEXT NOT NULL,
  unwatched_at TEXT,
  PRIMARY KEY (task_id, user_id)
);
CREATE INDEX IF NOT EXISTS task_watchers_user_idx ON task_watchers(user_id);

CREATE TABLE IF NOT EXISTS user_notification_settings (
  user_id TEXT NOT NULL REFERENCES users(id),
  scope TEXT NOT NULL,
  settings TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, scope)
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  project_id TEXT NOT NULL,
  task_id TEXT,
  subtask_id TEXT,
  activity_id TEXT,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT NOT NULL,
  actor_name TEXT,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, created_at);
CREATE INDEX IF NOT EXISTS notifications_unread_idx ON notifications(user_id) WHERE read_at IS NULL;

ALTER TABLE webhooks ADD COLUMN user_id TEXT REFERENCES users(id);
